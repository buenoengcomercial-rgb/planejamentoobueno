import { ATTACHMENT_OPTIMIZATION_VERSION } from './attachmentOptimizationVersion';
import { fiscalReadingCheck } from './fiscalMultipage';
import type {
  Project,
  Task,
  WarehouseState,
  WarehouseMovement,
  WarehouseMovementType,
  WarehouseRequisition,
  WarehouseRequisitionItem,
  WarehouseRequisitionSupplement,
  CustodyTerm,
  CustodyTermEquipmentItem,
  WarehouseEquipmentGroup,
  CustodyEquipmentStatus,
  CustodyTermStatus,
  Equipment,
  WarehouseLocation,
  WarehouseReceiver,
  WarehouseItemConfig,
  WarehouseAttachment,
  WarehouseAuditActor,
  WarehouseFiscalNote,
  WarehouseFiscalNoteItem,
  WarehouseFiscalStockConversionStatus,
  WarehouseFiscalDocumentType,
  FiscalItemLinkStatus,
  FiscalInvoiceEntry,
  DailyReport,
  WarehouseProjectMaterialLink,
  WarehouseSupplierPresentation,
  WarehouseInventorySession,
  WarehouseInventoryLine,
} from '@/types/project';
import { linkKeyOf, suggestMaterialsFromProject } from '@/lib/materialComparisons';
import { trunc2 } from '@/lib/financialEngine';
import { getChapterNumbering } from '@/lib/chapters';
import { logToProject } from '@/lib/audit';
import { supabase } from '@/integrations/supabase/client';

const uid = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const nowISO = () => new Date().toISOString();

/**
 * Data operacional usa o calendário do dispositivo. Instantes de auditoria
 * continuam em UTC via `nowISO`, mas não devem mudar de dia no fim da tarde
 * para quem trabalha a oeste de Greenwich.
 */
export function warehouseOperationalDate(date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

const todayISO = () => warehouseOperationalDate();

export type WarehouseActorInput = WarehouseAuditActor | string | null | undefined;

export function normalizeWarehouseActor(actor: WarehouseActorInput): WarehouseAuditActor | undefined {
  if (!actor) return undefined;
  if (typeof actor === 'string') {
    const value = actor.trim();
    if (!value) return undefined;
    return value.includes('@') ? { userEmail: value } : { userName: value };
  }
  const normalized = {
    userId: actor.userId?.trim() || undefined,
    userName: actor.userName?.trim() || undefined,
    userEmail: actor.userEmail?.trim() || undefined,
  };
  return normalized.userId || normalized.userName || normalized.userEmail ? normalized : undefined;
}

export function warehouseActorName(actor?: WarehouseAuditActor, legacyName?: string): string {
  return actor?.userName?.trim() || actor?.userEmail?.trim() || legacyName?.trim() || 'Não registrado';
}

function warehouseActorLegacyValue(actor: WarehouseActorInput): string | undefined {
  const normalized = normalizeWarehouseActor(actor);
  return normalized?.userName || normalized?.userEmail;
}

function normalizeLookup(value?: string) {
  return (value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9]+/g, ' ')
    .trim()
    .toLowerCase();
}

function receiverKey(value?: string) {
  return (value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLocaleUpperCase('pt-BR');
}

export function normalizeWarehouseReceiverName(value?: string) {
  const normalized = (value ?? '').replace(/\s+/g, ' ').trim().toLocaleUpperCase('pt-BR');
  const aliases: Record<string, string> = {
    FELIPE: 'FELIPE',
    FEILPE: 'FELIPE',
    RAFAEL: 'RAFAEL PEREIRA',
    'RAFAEL PEREIRA': 'RAFAEL PEREIRA',
  };
  return aliases[receiverKey(normalized)] ?? normalized;
}

function fiscalItemLookup(item: Pick<WarehouseFiscalNoteItem, 'description' | 'unit' | 'stockUnit'>) {
  return `${normalizeFiscalMaterialText(item.description)}|${normalizeFiscalMaterialText(item.stockUnit || item.unit || 'UN')}`;
}

/** Identidade física: o código da NF não identifica um material da obra. */
function normalizeFiscalMaterialText(value?: string) {
  return (value ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ').trim().toLocaleLowerCase('pt-BR');
}

function normalizeProductCode(value?: string) {
  return (value ?? '').replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
}

export type FiscalNoteViewGroup = 'review' | 'posted' | 'archived';

export function fiscalNoteViewGroup(note: Pick<WarehouseFiscalNote, 'status'>): FiscalNoteViewGroup {
  if (note.status === 'aprovada') return 'posted';
  if (note.status === 'rejeitada' || note.status === 'cancelada') return 'archived';
  return 'review';
}

export function isStockFiscalDocument(type?: WarehouseFiscalDocumentType): boolean {
  return type === 'nfe' || type === 'nfce' || type === 'cupom_fiscal';
}

/** Classificação determinística usada antes e como fallback da leitura por IA. */
export function classifyFiscalDocumentText(text?: string): WarehouseFiscalDocumentType {
  const normalized = normalizeLookup(text);
  if (!normalized) return 'outro';
  if (/pedido (de )?venda|itens do pedido|numero do pedido/.test(normalized)) return 'pedido_venda';
  if (/orcamento|proposta comercial/.test(normalized)) return 'orcamento';
  if (/recibo/.test(normalized) && !/danfe|nf e|nota fiscal/.test(normalized)) return 'recibo';
  if (/nfce|nf c e|cupom fiscal|extrato no/.test(normalized)) return 'nfce';
  if (/danfe|nf e|nota fiscal eletronica|chave de acesso/.test(normalized)) return 'nfe';
  if (/cupom/.test(normalized)) return 'cupom_fiscal';
  return 'outro';
}

type FiscalGlobalCostNote = Pick<WarehouseFiscalNote, 'items' | 'freightAmount' | 'icmsAmount'> & { totalAmount?: number };

function moneyCents(value?: number): number {
  return Math.round((Number(value) || 0) * 100);
}

export interface FiscalStockConversionSuggestion {
  packaging: 'balde' | 'caixa' | 'saco';
  contentPerPackage: number;
  stockUnit: 'PC';
}

/**
 * Identifica somente uma contagem explícita após uma embalagem. Aceita a
 * grafia comercial "500pcs", além de "500 PC", mas não interpreta medidas
 * (ex.: saco 50 KG) nem códigos/dimensões (ex.: 6X110, SC30), para que a
 * sugestão nunca substitua a conferência humana.
 */
export function suggestFiscalItemStockConversion(description?: string): FiscalStockConversionSuggestion | undefined {
  const tokens = normalizeLookup(description).split(' ').filter(Boolean);
  // Alguns fornecedores registram a embalagem apenas como "EMB C/1000PCS".
  // A unidade de peças está explícita, então é uma indicação segura de caixa.
  const embeddedPackagingIndex = tokens.findIndex((token, index) => token === 'emb' && tokens[index + 1] === 'c');
  if (embeddedPackagingIndex >= 0) {
    for (let index = embeddedPackagingIndex + 2; index < tokens.length; index += 1) {
      const token = tokens[index];
      const compactPieceCount = token.match(/^(\d{2,5})(?:pc|pcs|peca|pecas)$/);
      const countToken = compactPieceCount?.[1] ?? (/^\d{2,5}$/.test(token) && ['pc', 'pcs', 'peca', 'pecas'].includes(tokens[index + 1] || '') ? token : undefined);
      if (countToken) return { packaging: 'caixa', contentPerPackage: Number(countToken), stockUnit: 'PC' };
    }
  }
  const packagingIndex = tokens.findIndex(token => token === 'balde' || token === 'caixa' || token === 'saco');
  if (packagingIndex < 0) return undefined;
  const packaging = tokens[packagingIndex] as FiscalStockConversionSuggestion['packaging'];
  for (let index = packagingIndex + 1; index < tokens.length; index += 1) {
    const token = tokens[index];
    const compactPieceCount = token.match(/^(\d{2,5})(?:pc|pcs|peca|pecas|un|und|unid|unids)$/);
    const countToken = compactPieceCount?.[1] ?? (/^\d{2,5}$/.test(token) ? token : undefined);
    if (!countToken) continue;
    // Peso, medida e tensão são grandezas, não conteúdo em peças.
    if (['kg', 'g', 'mg', 'l', 'ml', 'm', 'cm', 'mm', 'v', 'w'].includes(tokens[index + 1] || '')) return undefined;
    const contentPerPackage = Number(countToken);
    if (contentPerPackage > 0) return { packaging, contentPerPackage, stockUnit: 'PC' };
  }
  return undefined;
}

export function fiscalItemStockConversionStatus(item: Pick<WarehouseFiscalNoteItem, 'stockConversionStatus'>): WarehouseFiscalStockConversionStatus {
  return item.stockConversionStatus ?? 'not_required';
}

/** Aplica uma sugestão somente enquanto ela não tiver sido confirmada manualmente. */
export function applyFiscalItemStockConversionSuggestion(item: WarehouseFiscalNoteItem): WarehouseFiscalNoteItem {
  if (fiscalItemStockConversionStatus(item) === 'confirmed') return item;
  const suggestion = suggestFiscalItemStockConversion(item.description);
  if (!suggestion) {
    if (fiscalItemStockConversionStatus(item) !== 'suggested') return item;
    return {
      ...item,
      stockQuantity: Number(item.quantity || 0),
      stockUnit: item.unit?.trim() || 'UN',
      conversionFactor: 1,
      stockConversionStatus: 'not_required',
      stockConversionPackaging: undefined,
    };
  }
  const quantity = Number(item.quantity || 0);
  return {
    ...item,
    stockQuantity: quantity > 0 ? quantity * suggestion.contentPerPackage : 0,
    stockUnit: suggestion.stockUnit,
    conversionFactor: suggestion.contentPerPackage,
    stockConversionStatus: 'suggested',
    stockConversionPackaging: suggestion.packaging,
    stockConversionConfirmedAt: undefined,
    stockConversionConfirmedBy: undefined,
  };
}

function supplierPresentationCode(value?: string) {
  return normalizeProductCode(value) || '';
}

/** Localiza a apresentação ativa apenas pelo CNPJ e código comercial exatos. */
export function findWarehouseSupplierPresentation(project: Project, supplierCnpj?: string, supplierProductCode?: string) {
  const cnpj = (supplierCnpj ?? '').replace(/\D/g, '');
  const code = supplierPresentationCode(supplierProductCode);
  if (!cnpj || !code) return undefined;
  return ensureWarehouse(project).warehouse!.supplierPresentations?.find(rule => rule.active
    && rule.supplierCnpj.replace(/\D/g, '') === cnpj
    && supplierPresentationCode(rule.supplierProductCode) === code);
}

/**
 * Aplica uma apresentação cadastrada ao rascunho. A confirmação continua
 * obrigatória e uma escolha manual já iniciada pelo usuário nunca é sobrescrita.
 */
export function applyWarehouseSupplierPresentation(project: Project, supplierCnpj: string | undefined, item: WarehouseFiscalNoteItem): WarehouseFiscalNoteItem {
  if (item.stockConversionStatus === 'confirmed' || item.stockConversionSource === 'manual') return item;
  const rule = findWarehouseSupplierPresentation(project, supplierCnpj, item.productCode);
  if (!rule) return applyFiscalItemStockConversionSuggestion(item);
  const quantity = Number(item.quantity || 0);
  return {
    ...item,
    itemKey: rule.warehouseItemKey,
    stockQuantity: quantity > 0 ? quantity * rule.contentPerFiscalUnit : 0,
    stockUnit: rule.stockUnit,
    conversionFactor: rule.contentPerFiscalUnit,
    stockConversionStatus: 'manual',
    stockConversionSource: 'supplier_presentation',
    stockConversionPresentationId: rule.id,
    stockConversionPackaging: 'fornecedor',
    stockConversionConfirmedAt: undefined,
    stockConversionConfirmedBy: undefined,
  };
}

export function applyWarehouseSupplierPresentations(project: Project, note: Pick<WarehouseFiscalNote, 'supplierCnpj' | 'items'>): WarehouseFiscalNoteItem[] {
  return note.items.map(item => applyWarehouseSupplierPresentation(project, note.supplierCnpj, item));
}

export function upsertWarehouseSupplierPresentation(
  project: Project,
  input: Omit<WarehouseSupplierPresentation, 'id' | 'createdAt' | 'updatedAt' | 'createdBy' | 'updatedBy'> & Partial<Pick<WarehouseSupplierPresentation, 'id'>>,
  actor?: WarehouseActorInput,
): Project {
  const p = ensureWarehouse(project);
  const cnpj = input.supplierCnpj.replace(/\D/g, '');
  const code = input.supplierProductCode.trim();
  if (!cnpj || !supplierPresentationCode(code)) throw new Error('Informe o CNPJ e o código do produto do fornecedor.');
  if (!input.warehouseItemKey) throw new Error('Selecione o material físico vinculado.');
  if (!(Number(input.contentPerFiscalUnit) > 0)) throw new Error('Informe um conteúdo por unidade maior que zero.');
  if (!input.stockUnit.trim()) throw new Error('Informe a unidade de estoque.');
  const existing = p.warehouse!.supplierPresentations ?? [];
  const duplicate = existing.find(rule => rule.id !== input.id && rule.active
    && rule.supplierCnpj.replace(/\D/g, '') === cnpj
    && supplierPresentationCode(rule.supplierProductCode) === supplierPresentationCode(code));
  if (duplicate) throw new Error('Já existe uma apresentação ativa para este CNPJ e código do fornecedor.');
  const now = nowISO();
  const audit = normalizeWarehouseActor(actor);
  const current = existing.find(rule => rule.id === input.id);
  const rule: WarehouseSupplierPresentation = {
    id: current?.id ?? uid(),
    supplierName: input.supplierName?.trim() || undefined,
    supplierCnpj: cnpj,
    supplierProductCode: code,
    warehouseItemKey: input.warehouseItemKey,
    contentPerFiscalUnit: Number(input.contentPerFiscalUnit),
    stockUnit: input.stockUnit.trim().toUpperCase(),
    active: input.active !== false,
    createdAt: current?.createdAt ?? now,
    createdBy: current?.createdBy ?? audit,
    updatedAt: current ? now : undefined,
    updatedBy: current ? audit : undefined,
  };
  return { ...p, warehouse: { ...p.warehouse!, supplierPresentations: current ? existing.map(value => value.id === rule.id ? rule : value) : [...existing, rule] } };
}

export function archiveWarehouseSupplierPresentation(project: Project, id: string, actor?: WarehouseActorInput): Project {
  const p = ensureWarehouse(project);
  const now = nowISO();
  return { ...p, warehouse: { ...p.warehouse!, supplierPresentations: (p.warehouse!.supplierPresentations ?? []).map(rule => rule.id === id ? { ...rule, active: false, updatedAt: now, updatedBy: normalizeWarehouseActor(actor) } : rule) } };
}

export function fiscalItemStockQuantity(item: Pick<WarehouseFiscalNoteItem, 'quantity' | 'stockQuantity' | 'conversionFactor'>): number {
  const explicit = Number(item.stockQuantity);
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  const fiscalQuantity = Number(item.quantity || 0);
  const factor = Number(item.conversionFactor);
  if (fiscalQuantity > 0 && Number.isFinite(factor) && factor > 0) return fiscalQuantity * factor;
  return fiscalQuantity;
}

export function fiscalItemStockUnit(item: Pick<WarehouseFiscalNoteItem, 'unit' | 'stockUnit'>): string {
  return item.stockUnit?.trim() || item.unit?.trim() || 'UN';
}

export function fiscalItemConversionFactor(item: Pick<WarehouseFiscalNoteItem, 'quantity' | 'stockQuantity' | 'conversionFactor'>): number {
  const quantity = Number(item.quantity || 0);
  const stockQuantity = fiscalItemStockQuantity(item);
  if (quantity > 0 && stockQuantity > 0) return stockQuantity / quantity;
  const factor = Number(item.conversionFactor);
  return Number.isFinite(factor) && factor > 0 ? factor : 1;
}

/**
 * Reconcilia o subtotal dos itens com o valor informado na NF e rateia frete e
 * ICMS/DIFAL em centavos. O resultado faz a soma dos itens fechar exatamente
 * em valor da NF + adicionais, inclusive quando a leitura dos itens divergir.
 */
export function fiscalNoteAllocatedExtras(note: FiscalGlobalCostNote): number[] {
  const weights = note.items.map(item => Math.max(0, moneyCents(item.totalPrice)));
  const baseCents = weights.reduce((sum, value) => sum + value, 0);
  const informedCents = moneyCents(note.totalAmount);
  const fiscalBaseCents = informedCents > 0 ? informedCents : baseCents;
  const targetCents = fiscalBaseCents + Math.max(0, moneyCents(note.freightAmount)) + Math.max(0, moneyCents(note.icmsAmount));
  const adjustmentCents = targetCents - baseCents;
  if (baseCents <= 0 || adjustmentCents === 0) return note.items.map(() => 0);
  const raw = weights.map(weight => adjustmentCents * weight / baseCents);
  const allocated = raw.map(value => adjustmentCents > 0 ? Math.floor(value) : Math.ceil(value));
  let remainder = adjustmentCents - allocated.reduce((sum, value) => sum + value, 0);
  const order = raw.map((value, index) => ({
    index,
    fraction: adjustmentCents > 0 ? value - Math.floor(value) : Math.ceil(value) - value,
  })).sort((a, b) => b.fraction - a.fraction || a.index - b.index);
  for (let cursor = 0; remainder !== 0 && order.length; cursor += 1) {
    allocated[order[cursor % order.length].index] += remainder > 0 ? 1 : -1;
    remainder += remainder > 0 ? -1 : 1;
  }
  return allocated.map(value => value / 100);
}

export function fiscalItemAllocatedExtra(item: Pick<WarehouseFiscalNoteItem, 'totalPrice' | 'freightAmount' | 'icmsAmount'>, note?: FiscalGlobalCostNote): number {
  if (!note) return trunc2(Number(item.freightAmount || 0) + Number(item.icmsAmount || 0));
  const index = note.items.findIndex(candidate => candidate === item || ('id' in candidate && 'id' in item && candidate.id === item.id));
  return index >= 0 ? fiscalNoteAllocatedExtras(note)[index] : 0;
}

export function fiscalItemGlobalTotal(item: Pick<WarehouseFiscalNoteItem, 'totalPrice' | 'freightAmount' | 'icmsAmount'>, note?: FiscalGlobalCostNote): number {
  return trunc2(Number(item.totalPrice || 0) + fiscalItemAllocatedExtra(item, note));
}

export function fiscalItemGlobalUnitPrice(item: Pick<WarehouseFiscalNoteItem, 'quantity' | 'stockQuantity' | 'conversionFactor' | 'totalPrice' | 'freightAmount' | 'icmsAmount' | 'unitPrice'>, note?: FiscalGlobalCostNote): number {
  const quantity = fiscalItemStockQuantity(item);
  if (quantity > 0) return trunc2(fiscalItemGlobalTotal(item, note) / quantity);
  return trunc2(Number(item.unitPrice || 0));
}

export function fiscalNoteCostReviewStatus(note: Pick<WarehouseFiscalNote, 'supplierState' | 'destinationState' | 'costReviewStatus' | 'costReviewedAt' | 'freightAmount' | 'icmsAmount'>) {
  const supplierState = note.supplierState?.trim().toUpperCase();
  // A operação do ObraPlanner atende obras em Rondônia. O fallback mantém notas
  // antigas compatíveis mesmo antes de a fotografia da UF passar a ser gravada.
  const destinationState = note.destinationState?.trim().toUpperCase() || 'RO';
  if (!supplierState || !destinationState) return 'unknown_origin' as const;
  if (supplierState === destinationState) return 'not_required' as const;
  if (note.costReviewStatus === 'confirmed' && note.costReviewedAt) return 'confirmed' as const;
  return 'pending' as const;
}

// ============== STATE / MIGRATION ==============

export function emptyWarehouse(): WarehouseState {
  return {
    locations: [],
    receivers: [],
    items: [],
    movements: [],
    requisitions: [],
    equipments: [],
    equipmentGroups: [],
    custodyTerms: [],
    fiscalNotes: [],
    fiscalDuplicateReconciliationVersion: undefined,
    materialLinks: [],
    supplierPresentations: [],
    inventorySessions: [],
    valuationMethod: 'weighted_average',
  };
}

function normalizeFiscalNotes(notes: WarehouseFiscalNote[] = []): WarehouseFiscalNote[] {
  const needsNormalization = notes.some(note =>
    note.status === 'em_processamento' ||
    note.extractionStatus == null ||
    (!note.attachments?.length && !!note.attachment),
  );
  if (!needsNormalization) return notes;
  return notes.map(note => {
    const interrupted = note.status === 'em_processamento';
    return {
      ...note,
      status: interrupted ? 'a_conferir' as const : note.status,
      extractionStatus: interrupted ? 'failed' as const : (note.extractionStatus ?? 'ready' as const),
      processingError: interrupted
        ? (note.processingError || 'A leitura anterior foi interrompida. Tente novamente ou preencha os dados manualmente.')
        : note.processingError,
      attachments: note.attachments?.length ? note.attachments : (note.attachment ? [note.attachment] : []),
    };
  });
}

function normalizeReceivers(receivers: WarehouseReceiver[] = [], requisitions: WarehouseRequisition[] = []) {
  const byKey = new Map<string, WarehouseReceiver>();
  for (const receiver of receivers) {
    const name = normalizeWarehouseReceiverName(receiver.name);
    if (name) byKey.set(receiverKey(name), { name });
  }
  for (const requisition of requisitions) {
    const name = normalizeWarehouseReceiverName(requisition.receiverName || requisition.requesterName);
    if (name) byKey.set(receiverKey(name), { name });
  }
  const normalized = Array.from(byKey.values()).sort((left, right) => left.name.localeCompare(right.name, 'pt-BR'));
  return normalized.length === receivers.length && normalized.every((receiver, index) => receiver.name === receivers[index]?.name) ? receivers : normalized;
}

function normalizeRequisitionReceivers(requisitions: WarehouseRequisition[]) {
  let changed = false;
  const normalized = requisitions.map(requisition => {
    const name = normalizeWarehouseReceiverName(requisition.receiverName || requisition.requesterName);
    if (!name || (requisition.receiverName === name && requisition.requesterName === name)) return requisition;
    changed = true;
    return { ...requisition, receiverName: name, requesterName: name };
  });
  return changed ? normalized : requisitions;
}

function normalizeWithdrawalWorkers(movements: WarehouseMovement[], requisitions: WarehouseRequisition[]) {
  const receiverByRequisition = new Map(requisitions.map(requisition => [requisition.id, requisition.receiverName || requisition.requesterName] as const));
  let changed = false;
  const normalized = movements.map(movement => {
    if (movement.type !== 'retirada' || !movement.requisitionId) return movement;
    const receiverName = receiverByRequisition.get(movement.requisitionId);
    if (!receiverName || movement.workerName === receiverName) return movement;
    changed = true;
    return { ...movement, workerName: receiverName };
  });
  return changed ? normalized : movements;
}

function normalizeWarehouse(state?: Partial<WarehouseState>): WarehouseState {
  const requisitions = normalizeRequisitionReceivers(state?.requisitions ?? []);
  return {
    locations: state?.locations ?? [],
    receivers: normalizeReceivers(state?.receivers ?? [], requisitions),
    items: state?.items ?? [],
    movements: normalizeWithdrawalWorkers(state?.movements ?? [], requisitions),
    requisitions,
    equipments: state?.equipments ?? [],
    equipmentGroups: normalizeEquipmentGroups(state?.equipmentGroups ?? [], state?.equipments ?? []),
    custodyTerms: state?.custodyTerms ?? [],
    fiscalNotes: normalizeFiscalNotes(state?.fiscalNotes ?? []),
    fiscalDuplicateReconciliationVersion: state?.fiscalDuplicateReconciliationVersion,
    materialLinks: state?.materialLinks ?? [],
    supplierPresentations: state?.supplierPresentations ?? [],
    inventorySessions: state?.inventorySessions ?? [],
    valuationMethod: 'weighted_average',
  };
}

/**
 * Garante project.warehouse e migra movimentos antigos de project.stockMovements
 * para WarehouseMovement. Idempotente: retorna o mesmo project se nada mudar.
 */
export function ensureWarehouse(project: Project): Project {
  const cur = project.warehouse;
  const hasLegacy = (project.stockMovements ?? []).length > 0;
  const wh = normalizeWarehouse(cur);
  const isPartial = cur
    ? wh.locations !== cur.locations ||
      wh.receivers !== cur.receivers ||
      wh.items !== cur.items ||
      wh.movements !== cur.movements ||
      wh.requisitions !== cur.requisitions ||
      wh.equipments !== cur.equipments ||
      wh.equipmentGroups !== cur.equipmentGroups ||
      wh.custodyTerms !== cur.custodyTerms ||
      wh.fiscalNotes !== cur.fiscalNotes ||
      wh.fiscalDuplicateReconciliationVersion !== cur.fiscalDuplicateReconciliationVersion ||
      wh.materialLinks !== cur.materialLinks ||
      wh.supplierPresentations !== cur.supplierPresentations ||
      wh.inventorySessions !== cur.inventorySessions ||
      wh.valuationMethod !== cur.valuationMethod
    : false;
  let changed = !cur || isPartial;

  if (hasLegacy) {
    const existingLegacyIds = new Set(
      wh.movements.filter(m => m.id.startsWith('legacy-')).map(m => m.id),
    );
    let movements = wh.movements;
    let cloned = false;
    for (const s of project.stockMovements ?? []) {
      const id = `legacy-${s.id}`;
      if (existingLegacyIds.has(id)) continue;
      if (!cloned) {
        movements = [...movements];
        cloned = true;
      }
      const type: WarehouseMovementType =
        s.type === 'entrada' ? 'entrada' :
        s.type === 'saida' ? 'retirada' :
        s.quantity >= 0 ? 'ajuste_positivo' : 'ajuste_negativo';
      movements.push({
        id,
        type,
        date: s.date.slice(0, 10),
        createdAt: s.createdAt,
        itemKey: s.itemKey,
        itemCode: s.itemCode,
        itemDescription: s.itemDescription,
        itemUnit: s.itemUnit,
        quantity: Math.abs(s.quantity),
        supplierId: s.supplierId,
        taskId: s.taskId,
        notes: s.notes,
        user: s.user,
      });
    }
    if (cloned) {
      wh.movements = movements;
      changed = true;
    }
  }

  if (!changed) return project;
  return { ...project, warehouse: wh };
}

function setWh(project: Project, patch: Partial<WarehouseState>): Project {
  const wh = project.warehouse ?? emptyWarehouse();
  return { ...project, warehouse: { ...wh, ...patch } };
}

// ============== MOVIMENTOS — SINAIS ==============

const POSITIVE: WarehouseMovementType[] = ['entrada', 'devolucao', 'transferencia_entrada', 'ajuste_positivo'];
const NEGATIVE: WarehouseMovementType[] = ['retirada', 'perda', 'transferencia_saida', 'ajuste_negativo'];

export const MOVEMENT_LABEL: Record<WarehouseMovementType, string> = {
  entrada: 'Entrada',
  devolucao: 'Devolução',
  retirada: 'Retirada',
  perda: 'Perda',
  transferencia_saida: 'Transferência (saída)',
  transferencia_entrada: 'Transferência (entrada)',
  ajuste_positivo: 'Ajuste +',
  ajuste_negativo: 'Ajuste −',
  estorno: 'Estorno',
};

export function movementSign(m: WarehouseMovement): 1 | -1 | 0 {
  if (m.reversedById) return 0; // já estornado; ignora
  if (m.type === 'estorno') {
    // estorno inverte o original
    return 0;
  }
  if (POSITIVE.includes(m.type)) return 1;
  if (NEGATIVE.includes(m.type)) return -1;
  return 0;
}

export function balanceFor(state: WarehouseState, itemKey: string): number {
  let bal = 0;
  for (const m of state.movements) {
    if (m.itemKey !== itemKey) continue;
    bal += movementSign(m) * m.quantity;
  }
  return trunc2(bal);
}

export interface WarehouseValuationPosition {
  quantity: number;
  inventoryValue: number;
  averageUnitCost?: number;
  consumedCost: number;
  incomplete: boolean;
}

/**
 * Reconstrói a posição pelo histórico imutável. Entradas alteram a média;
 * saídas preservam o custo vigente no momento da operação.
 */
export function warehouseValuationForItem(
  state: WarehouseState,
  itemKey: string,
  beforeCreatedAt?: string,
): WarehouseValuationPosition {
  return valueWarehouseMovements(state.movements
    .filter(m => m.itemKey === itemKey && !m.reversedById && m.type !== 'estorno')
    .filter(m => !beforeCreatedAt || m.createdAt < beforeCreatedAt));
}

/** The same valuation rules for a material's own slice; never mutates the ledger. */
function valueWarehouseMovements(input: readonly WarehouseMovement[]): WarehouseValuationPosition {
  let quantity = 0;
  let inventoryValue = 0;
  let consumedCost = 0;
  let incomplete = false;
  const movements = [...input]
    // Stable sort preserves the ledger's append order for events in the same
    // millisecond. UUID order can otherwise move a withdrawal before its entry.
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));

  for (const movement of movements) {
    const sign = movementSign(movement);
    if (!sign) continue;
    const qty = Math.max(0, Number(movement.quantity || 0));
    const currentAverage = quantity > 0 ? inventoryValue / quantity : undefined;
    if (sign > 0) {
      const price = movement.costSnapshot ?? movement.unitPrice ?? currentAverage;
      if (price == null || !Number.isFinite(price)) incomplete = true;
      inventoryValue += Math.max(0, qty + Math.min(0, quantity)) * (Number.isFinite(price) ? price! : 0);
      quantity += qty;
    } else {
      const price = movement.costSnapshot ?? currentAverage ?? movement.unitPrice;
      if (price == null || !Number.isFinite(price)) incomplete = true;
      const appliedQty = Math.min(Math.max(0, quantity), qty);
      inventoryValue -= appliedQty * (Number.isFinite(price) ? price! : 0);
      quantity -= qty;
      if (movement.type === 'retirada') consumedCost += qty * (Number.isFinite(price) ? price! : 0);
      if (quantity <= 0) {
        inventoryValue = 0;
      }
    }
  }

  return {
    quantity: trunc2(quantity),
    inventoryValue: trunc2(inventoryValue),
    averageUnitCost: quantity > 0 && !incomplete ? trunc2(inventoryValue / quantity) : undefined,
    consumedCost: trunc2(consumedCost),
    incomplete,
  };
}

// ============== CRUD MOVIMENTOS ==============

export function addMovement(
  project: Project,
  input: Omit<WarehouseMovement, 'id' | 'createdAt'>,
  actor?: WarehouseActorInput,
): Project {
  const p = ensureWarehouse(project);
  const wh = p.warehouse!;
  const createdAt = nowISO();
  const mv: WarehouseMovement = {
    id: uid(),
    createdAt,
    ...input,
    createdBy: input.createdBy ?? normalizeWarehouseActor(actor),
  };
  return setWh(p, { movements: [...wh.movements, mv] });
}

/** Cria um movimento de estorno que reverte um movimento original. */
export function reverseMovement(project: Project, movementId: string, actor?: WarehouseActorInput, notes?: string): Project {
  const p = ensureWarehouse(project);
  const wh = p.warehouse!;
  const original = wh.movements.find(m => m.id === movementId);
  if (!original || original.reversedById) return p;
  const updatedAt = nowISO();
  const auditActor = normalizeWarehouseActor(actor);
  const actorLabel = warehouseActorLegacyValue(actor);
  const reversal: WarehouseMovement = {
    id: uid(),
    createdAt: updatedAt,
    createdBy: auditActor,
    type: 'estorno',
    date: todayISO(),
    itemKey: original.itemKey,
    itemCode: original.itemCode,
    itemDescription: original.itemDescription,
    itemUnit: original.itemUnit,
    quantity: original.quantity,
    user: actorLabel,
    notes: notes ?? `Estorno de ${MOVEMENT_LABEL[original.type]} de ${original.date}`,
    reversesId: original.id,
  };
  const movements = wh.movements.map(m =>
    m.id === original.id ? { ...m, reversedById: reversal.id, updatedAt, updatedBy: auditActor } : m,
  );
  return setWh(p, { movements: [...movements, reversal] });
}

// ============== REQUISIÇÕES ==============

export function nextRequisitionNumber(state: WarehouseState): string {
  const year = new Date().getFullYear();
  const count = state.requisitions.filter(r => r.number.startsWith(`REQ-${year}`)).length + 1;
  return `REQ-${year}-${String(count).padStart(4, '0')}`;
}

/** Item de uma retirada que ainda pode retornar ao almoxarifado. */
export interface WarehouseReturnableRequisitionItem {
  itemKey: string;
  code?: string;
  description: string;
  unit: string;
  withdrawnQuantity: number;
  returnedQuantity: number;
  availableQuantity: number;
  unitCostSnapshot?: number;
}

export interface WarehouseRequisitionDeliveryContribution {
  id: string;
  sourceType: 'original' | 'supplement';
  sourceId: string;
  date: string;
  receiverName?: string;
  itemKey: string;
  code?: string;
  description: string;
  unit: string;
  quantity: number;
  movementId?: string;
  unitCostSnapshot?: number;
}

export interface WarehouseRequisitionMaterialSummary extends WarehouseReturnableRequisitionItem {
  deliveries: WarehouseRequisitionDeliveryContribution[];
}

function requisitionDeliveryContributions(
  wh: WarehouseState,
  requisition: WarehouseRequisition,
): WarehouseRequisitionDeliveryContribution[] {
  const activeMovements = wh.movements.filter(movement => (
    movement.type === 'retirada'
    && movement.requisitionId === requisition.id
    && !movement.reversedById
  ));
  const activeById = new Map(activeMovements.map(movement => [movement.id, movement] as const));
  const usedMovementIds = new Set<string>();
  const supplementById = new Map((requisition.supplements ?? []).map(supplement => [supplement.id, supplement] as const));
  const cancelledSupplementIds = new Set((requisition.supplements ?? [])
    .filter(supplement => supplement.status === 'cancelled')
    .map(supplement => supplement.id));
  const contributions: WarehouseRequisitionDeliveryContribution[] = [];

  const appendSnapshot = (
    item: WarehouseRequisitionItem,
    sourceType: 'original' | 'supplement',
    sourceId: string,
    date: string,
    receiverName?: string,
  ) => {
    const expectedOrigin = sourceType === 'original' ? requisition.id : sourceId;
    const movement = (item.movementId ? activeById.get(item.movementId) : undefined)
      ?? activeMovements.find(candidate => (
        !usedMovementIds.has(candidate.id)
        && candidate.itemKey === item.itemKey
        && (candidate.originId === expectedOrigin || (sourceType === 'original' && !candidate.originId))
      ));
    if (item.movementId && !movement && wh.movements.some(candidate => candidate.id === item.movementId && candidate.reversedById)) return;
    if (movement) usedMovementIds.add(movement.id);
    contributions.push({
      id: movement?.id ?? `${sourceType}:${sourceId}:${item.itemKey}`,
      sourceType,
      sourceId,
      date,
      receiverName,
      itemKey: movement?.itemKey ?? item.itemKey,
      code: movement?.itemCode ?? item.code,
      description: movement?.itemDescription ?? item.description,
      unit: movement?.itemUnit ?? item.unit,
      quantity: Number(movement?.quantity ?? item.quantity ?? 0),
      movementId: movement?.id ?? item.movementId,
      unitCostSnapshot: movement?.costSnapshot ?? item.unitCostSnapshot,
    });
  };

  for (const item of requisition.items) {
    appendSnapshot(
      item,
      'original',
      requisition.id,
      requisition.date,
      requisition.receiverName || requisition.requesterName,
    );
  }
  for (const supplement of requisition.supplements ?? []) {
    if (supplement.status === 'cancelled') continue;
    for (const item of supplement.items) {
      appendSnapshot(item, 'supplement', supplement.id, supplement.date, supplement.receiverName);
    }
  }

  for (const movement of activeMovements) {
    if (usedMovementIds.has(movement.id) || (movement.originId && cancelledSupplementIds.has(movement.originId))) continue;
    const supplement = movement.originId ? supplementById.get(movement.originId) : undefined;
    contributions.push({
      id: movement.id,
      sourceType: supplement ? 'supplement' : 'original',
      sourceId: supplement?.id ?? requisition.id,
      date: supplement?.date ?? movement.date ?? requisition.date,
      receiverName: supplement?.receiverName || movement.workerName || requisition.receiverName || requisition.requesterName,
      itemKey: movement.itemKey,
      code: movement.itemCode,
      description: movement.itemDescription,
      unit: movement.itemUnit,
      quantity: Number(movement.quantity || 0),
      movementId: movement.id,
      unitCostSnapshot: movement.costSnapshot,
    });
  }
  return contributions.filter(contribution => contribution.itemKey && contribution.quantity > 0);
}

/** Projeção operacional única: retirada original e complementos ativos, consolidados por material. */
export function getRequisitionMaterialSummaries(project: Project, requisitionId: string): WarehouseRequisitionMaterialSummary[] {
  const p = ensureWarehouse(project);
  const wh = p.warehouse!;
  const requisition = wh.requisitions.find(entry => entry.id === requisitionId);
  if (!requisition) throw new Error('Retirada não encontrada.');

  const returnedByItem = new Map<string, number>();
  for (const movement of wh.movements) {
    if (movement.reversedById || movement.type !== 'devolucao' || !['return', 'cancellation'].includes(movement.originType ?? '') || movement.requisitionId !== requisitionId) continue;
    returnedByItem.set(movement.itemKey, trunc2((returnedByItem.get(movement.itemKey) ?? 0) + movement.quantity));
  }

  const summaries = new Map<string, WarehouseRequisitionMaterialSummary>();
  for (const delivery of requisitionDeliveryContributions(wh, requisition)) {
    const existing = summaries.get(delivery.itemKey);
    summaries.set(delivery.itemKey, {
      itemKey: delivery.itemKey,
      code: delivery.code ?? existing?.code,
      description: delivery.description || existing?.description || 'Material sem descrição',
      unit: delivery.unit || existing?.unit || 'UN',
      withdrawnQuantity: trunc2((existing?.withdrawnQuantity ?? 0) + delivery.quantity),
      returnedQuantity: 0,
      availableQuantity: 0,
      unitCostSnapshot: delivery.unitCostSnapshot ?? existing?.unitCostSnapshot,
      deliveries: [...(existing?.deliveries ?? []), delivery],
    });
  }

  return Array.from(summaries.values()).map(summary => {
    const returnedQuantity = returnedByItem.get(summary.itemKey) ?? 0;
    return {
      ...summary,
      returnedQuantity,
      availableQuantity: trunc2(Math.max(0, summary.withdrawnQuantity - returnedQuantity)),
    };
  });
}

export interface RegisterMaterialReturnInput {
  requisitionId: string;
  date: string;
  returnerName: string;
  returnSignature?: string;
  notes?: string;
  /** Confirmação operacional: material íntegro e apto a retornar ao saldo. */
  conditionConfirmed: boolean;
  /** Chave por tentativa de envio para impedir toque duplo/reenvio. */
  idempotencyKey: string;
  items: Array<{ itemKey: string; quantity: number }>;
}

export interface RegisterMaterialReturnResult {
  project: Project;
  returnNumber: string;
  movementIds: string[];
}

export function nextMaterialReturnNumber(state: WarehouseState): string {
  const year = new Date().getFullYear();
  const prefix = `DEV-${year}-`;
  const count = state.movements.filter(movement => movement.returnNumber?.startsWith(prefix)).length + 1;
  return `${prefix}${String(count).padStart(4, '0')}`;
}

/**
 * Consulta exclusivamente as sobras de uma retirada já entregue. A devolução é
 * limitada ao que foi retirado menos as devoluções ativas já registradas.
 */
export function getReturnableRequisitionItems(project: Project, requisitionId: string): WarehouseReturnableRequisitionItem[] {
  const p = ensureWarehouse(project);
  const requisition = p.warehouse!.requisitions.find(entry => entry.id === requisitionId);
  if (!requisition) throw new Error('Retirada não encontrada.');
  if (requisition.status !== 'entregue') throw new Error('A devolução só pode ser registrada em uma retirada entregue.');
  return getRequisitionMaterialSummaries(p, requisitionId).map(({ deliveries: _deliveries, ...item }) => item);
}

/** Registra a devolução de sobra como movimento separado e positivo, sem alterar a retirada original. */
export function registerMaterialReturn(
  project: Project,
  input: RegisterMaterialReturnInput,
  actor?: WarehouseActorInput,
): RegisterMaterialReturnResult {
  const p = ensureWarehouse(project);
  const wh = p.warehouse!;
  const requisition = wh.requisitions.find(entry => entry.id === input.requisitionId);
  if (!requisition) throw new Error('Retirada não encontrada.');
  if (requisition.status !== 'entregue') throw new Error('A devolução só pode ser registrada em uma retirada entregue.');
  if (!input.date?.trim()) throw new Error('Informe a data da devolução.');
  const returnerName = input.returnerName?.trim();
  if (!returnerName) throw new Error('Informe quem devolveu os materiais.');
  if (!input.conditionConfirmed) throw new Error('Confirme que os materiais estão aptos para retornar ao almoxarifado.');
  const idempotencyKey = input.idempotencyKey?.trim();
  if (!idempotencyKey) throw new Error('Não foi possível identificar esta tentativa de devolução. Tente novamente.');

  const existing = wh.movements.filter(movement => movement.type === 'devolucao' && movement.originType === 'return' && movement.originId === idempotencyKey);
  if (existing.length) {
    return {
      project: p,
      returnNumber: existing[0].returnNumber ?? 'DEV-registrada',
      movementIds: existing.map(movement => movement.id),
    };
  }

  if (!Array.isArray(input.items) || !input.items.length) throw new Error('Informe ao menos uma quantidade para devolver.');
  const requested = new Map<string, number>();
  for (const item of input.items) {
    const quantity = Number(item.quantity);
    if (!item.itemKey || !Number.isFinite(quantity) || quantity <= 0) throw new Error('Todas as quantidades devolvidas devem ser positivas.');
    if (requested.has(item.itemKey)) throw new Error('Cada material deve ser informado somente uma vez na devolução.');
    requested.set(item.itemKey, quantity);
  }

  const returnable = new Map(getReturnableRequisitionItems(p, requisition.id).map(item => [item.itemKey, item] as const));
  for (const [itemKey, quantity] of requested) {
    const source = returnable.get(itemKey);
    if (!source) throw new Error('Um dos materiais informados não pertence à retirada original.');
    if (quantity > source.availableQuantity) {
      throw new Error(`${source.description}: a quantidade devolvida (${quantity}) é maior que o saldo devolvível (${source.availableQuantity}).`);
    }
  }

  const returnNumber = nextMaterialReturnNumber(wh);
  const createdAt = nowISO();
  const auditActor = normalizeWarehouseActor(actor);
  const movementIds: string[] = [];
  const movements = [...wh.movements];
  for (const [itemKey, quantity] of requested) {
    const source = returnable.get(itemKey)!;
    const movement: WarehouseMovement = {
      id: uid(),
      type: 'devolucao',
      date: input.date,
      createdAt,
      createdBy: auditActor,
      itemKey,
      itemCode: source.code,
      itemDescription: source.description,
      itemUnit: source.unit,
      quantity,
      unitPrice: source.unitCostSnapshot,
      costSnapshot: source.unitCostSnapshot,
      requisitionId: requisition.id,
      originType: 'return',
      originId: idempotencyKey,
      chapterId: requisition.chapterId,
      taskId: requisition.taskId,
      teamId: requisition.teamId,
      workerName: requisition.receiverName || requisition.requesterName,
      workFront: requisition.workFront,
      responsible: warehouseActorLegacyValue(actor),
      user: warehouseActorLegacyValue(actor),
      returnNumber,
      returnerName,
      returnSignature: input.returnSignature?.trim() || undefined,
      returnCondition: 'apto_estoque',
      notes: input.notes?.trim() || `Sobra devolvida da retirada ${requisition.number}.`,
    };
    movements.push(movement);
    movementIds.push(movement.id);
  }
  const next = setWh(p, { movements });
  return {
    project: logToProject(next, {
      entityType: 'warehouse_requisition',
      entityId: requisition.id,
      action: 'updated',
      title: `Devolução ${returnNumber} registrada`,
      description: `${movementIds.length} material(is) retornaram ao saldo do almoxarifado.`,
      before: { requisition },
      after: { returnNumber, movements: movements.filter(movement => movement.originId === idempotencyKey) },
      userId: auditActor?.userId,
      userName: auditActor?.userName,
      userEmail: auditActor?.userEmail,
      metadata: {
        operation: 'requisition_return',
        requisitionNumber: requisition.number,
        returnNumber,
        idempotencyKey,
        affectedMovementIds: movementIds,
      },
    }),
    returnNumber,
    movementIds,
  };
}

export function createRequisition(
  project: Project,
  input: Omit<WarehouseRequisition, 'id' | 'number' | 'createdAt' | 'status'> & { status?: WarehouseRequisition['status'] },
  actor?: WarehouseActorInput,
): { project: Project; requisition: WarehouseRequisition } {
  const p = ensureWarehouse(project);
  const wh = p.warehouse!;
  const createdAt = nowISO();
  const receiverName = normalizeWarehouseReceiverName(input.receiverName || input.requesterName);
  const projectWithReceiver = receiverName
    ? setWh(p, { receivers: normalizeReceivers([...(wh.receivers ?? []), { name: receiverName }], wh.requisitions) })
    : p;
  const warehouse = projectWithReceiver.warehouse!;
  const req: WarehouseRequisition = {
    id: uid(),
    number: nextRequisitionNumber(warehouse),
    createdAt,
    status: input.status ?? 'rascunho',
    ...input,
    receiverName: receiverName || undefined,
    requesterName: receiverName || undefined,
    createdBy: input.createdBy ?? normalizeWarehouseActor(actor),
  };
  return { project: setWh(projectWithReceiver, { requisitions: [...warehouse.requisitions, req] }), requisition: req };
}

export function updateRequisition(project: Project, id: string, patch: Partial<WarehouseRequisition>, actor?: WarehouseActorInput): Project {
  const p = ensureWarehouse(project);
  const wh = p.warehouse!;
  const auditActor = normalizeWarehouseActor(actor);
  const updatedAt = nowISO();
  return setWh(p, { requisitions: wh.requisitions.map(r => (r.id === id ? { ...r, ...patch, updatedAt, updatedBy: auditActor ?? r.updatedBy } : r)) });
}

export interface CorrectWarehouseRequisitionInput {
  items: Array<Pick<WarehouseRequisitionItem, 'itemKey' | 'code' | 'description' | 'unit' | 'quantity'>>;
  chapterId?: string;
  chapterName?: string;
  reason?: string;
  idempotencyKey?: string;
}

/** Corrige uma retirada entregue sem devoluções, sempre por estorno auditado. */
export function correctDeliveredRequisition(
  project: Project,
  requisitionId: string,
  input: CorrectWarehouseRequisitionInput,
  actor?: WarehouseActorInput,
): Project {
  const p = ensureWarehouse(project);
  const wh = p.warehouse!;
  const requisition = wh.requisitions.find(entry => entry.id === requisitionId);
  if (!requisition) throw new Error('Retirada não encontrada.');
  if (requisition.status !== 'entregue') throw new Error('Somente retiradas entregues podem ser corrigidas.');
  const idempotencyKey = input.idempotencyKey?.trim();
  if (idempotencyKey && requisition.correctionIdempotencyKeys?.includes(idempotencyKey)) return p;
  const returns = wh.movements.filter(movement => movement.type === 'devolucao' && movement.originType === 'return' && movement.requisitionId === requisitionId && !movement.reversedById);
  if (returns.length) throw new Error('Esta retirada possui devolução registrada e não pode ser corrigida.');
  if (!input.items.length) throw new Error('Informe ao menos um material para a retirada.');

  const correctedChapterId = input.chapterId ?? requisition.chapterId;
  const correctedChapter = correctedChapterId ? p.phases.find(phase => phase.id === correctedChapterId) : undefined;
  if (!correctedChapter) throw new Error('Selecione um destino válido para a retirada.');
  const correctedChapterName = input.chapterName?.trim() || correctedChapter.name;
  const destinationChanged = correctedChapterId !== requisition.chapterId;

  const requested = new Map<string, CorrectWarehouseRequisitionInput['items'][number]>();
  for (const item of input.items) {
    const quantity = Number(item.quantity);
    if (!item.itemKey || !item.description?.trim() || !item.unit?.trim() || !Number.isFinite(quantity) || quantity <= 0) throw new Error('Todos os materiais da correção devem ter quantidade positiva.');
    if (requested.has(item.itemKey)) throw new Error('Cada material deve aparecer uma única vez na correção.');
    requested.set(item.itemKey, { ...item, quantity });
  }

  const timestamp = nowISO();
  const auditActor = normalizeWarehouseActor(actor);
  const originalMovements = wh.movements.filter(movement => movement.type === 'retirada'
    && movement.requisitionId === requisitionId
    && (!movement.originId || movement.originId === requisitionId)
    && !movement.reversedById);
  const correctedItems: WarehouseRequisitionItem[] = [];
  const correctedMovementIds = new Set<string>();
  const reversalMovementIds: string[] = [];
  const correctedMovements = wh.movements.map(movement => ({ ...movement }));

  // Uma correção não reescreve nem apaga a baixa original. Os movimentos
  // anteriores são estornados e um novo conjunto é lançado, mantendo o livro
  // de estoque reconstruível e auditável.
  for (const original of originalMovements) {
    const reversalId = uid();
    const originalIndex = correctedMovements.findIndex(movement => movement.id === original.id);
    correctedMovements[originalIndex] = {
      ...original,
      reversedById: reversalId,
      updatedAt: timestamp,
      updatedBy: auditActor ?? original.updatedBy,
    };
    correctedMovements.push({
      id: reversalId,
      createdAt: timestamp,
      createdBy: auditActor,
      type: 'estorno',
      date: requisition.date,
      itemKey: original.itemKey,
      itemCode: original.itemCode,
      itemDescription: original.itemDescription,
      itemUnit: original.itemUnit,
      quantity: original.quantity,
      unitPrice: original.unitPrice,
      costSnapshot: original.costSnapshot,
      requisitionId,
      originType: 'withdrawal',
      originId: requisitionId,
      chapterId: original.chapterId,
      taskId: original.taskId,
      teamId: original.teamId,
      workerName: original.workerName,
      workFront: original.workFront,
      responsible: warehouseActorLegacyValue(actor),
      user: warehouseActorLegacyValue(actor),
      notes: `Estorno para correção da retirada ${requisition.number}.`,
      reversesId: original.id,
    });
    reversalMovementIds.push(reversalId);
  }

  for (const item of requested.values()) {
    const valuation = warehouseValuationForItem({ ...wh, movements: correctedMovements }, item.itemKey);
    const movementId = uid();
    // A correction preserves a confirmed price for the same material. Newly
    // selected materials use the ledger after reversing the original delivery.
    const unitCostSnapshot = requisition.items.find(original => original.itemKey === item.itemKey)?.unitCostSnapshot
      ?? valuation.averageUnitCost;
    const movement: WarehouseMovement = {
      id: movementId,
      createdAt: timestamp,
      createdBy: auditActor,
      updatedAt: timestamp,
      updatedBy: auditActor,
      type: 'retirada', date: requisition.date, itemKey: item.itemKey, itemCode: item.code, itemDescription: item.description, itemUnit: item.unit,
      quantity: item.quantity, unitPrice: unitCostSnapshot, costSnapshot: unitCostSnapshot,
      requisitionId, originType: 'withdrawal', originId: requisitionId, chapterId: correctedChapterId, taskId: destinationChanged ? undefined : requisition.taskId,
      teamId: requisition.teamId, workerName: requisition.receiverName || requisition.requesterName, workFront: requisition.workFront,
      responsible: warehouseActorLegacyValue(actor), user: warehouseActorLegacyValue(actor), notes: requisition.notes, attachments: requisition.deliveryAttachments,
    };
    correctedMovements.push(movement);
    correctedMovementIds.add(movementId);
    correctedItems.push({ ...item, quantity: item.quantity, movementId, unitCostSnapshot });
  }

  const movements = correctedMovements;
  const correctedRequisition: WarehouseRequisition = {
    ...requisition,
    chapterId: correctedChapterId,
    chapterName: correctedChapterName,
    taskId: destinationChanged ? undefined : requisition.taskId,
    taskName: destinationChanged ? undefined : requisition.taskName,
    items: correctedItems,
    correctionIdempotencyKeys: idempotencyKey ? [...(requisition.correctionIdempotencyKeys ?? []), idempotencyKey] : requisition.correctionIdempotencyKeys,
    updatedAt: timestamp,
    updatedBy: auditActor ?? requisition.updatedBy,
  };
  const requisitions = wh.requisitions.map(entry => entry.id === requisitionId ? correctedRequisition : entry);
  let next = setWh(p, { requisitions, movements });
  if (requisition.publishedToDailyReportId) {
    const oldBlock = requisitionDailyReportBlock(requisition);
    const newBlock = requisitionDailyReportBlock(correctedRequisition);
    next = {
      ...next,
      dailyReports: (next.dailyReports ?? []).map(report => report.id !== requisition.publishedToDailyReportId ? report : {
        ...report,
        observations: (report.observations ?? '').includes(oldBlock)
          ? (report.observations ?? '').replace(oldBlock, newBlock)
          : `${report.observations ? `${report.observations}\n` : ''}${newBlock}`,
        updatedAt: timestamp,
      }),
    };
  }
  return logToProject(next, {
    entityType: 'warehouse_requisition', entityId: requisitionId, action: 'updated',
    title: `Retirada ${requisition.number} corrigida`, description: input.reason?.trim() ? `Materiais, quantidades e destino corrigidos. Motivo: ${input.reason.trim()}` : 'Materiais, quantidades e destino corrigidos.',
    before: { requisition, movements: originalMovements }, after: { requisition: correctedRequisition, movements: movements.filter(movement => movement.requisitionId === requisitionId && movement.type === 'retirada') },
    userId: auditActor?.userId, userName: auditActor?.userName, userEmail: auditActor?.userEmail,
    metadata: {
      operation: 'requisition_correction',
      requisitionNumber: requisition.number,
      reason: input.reason?.trim() || undefined,
      affectedMovementIds: [...originalMovements.map(movement => movement.id), ...reversalMovementIds, ...correctedMovementIds],
    },
  });
}

export interface CancelDeliveredRequisitionInput {
  reason: string;
  /** Confirma que nenhuma unidade ainda em campo foi aplicada ou consumida. */
  materialsConfirmedInWarehouse: boolean;
  /** Chave estável para não duplicar a recomposição em uma repetição incerta. */
  idempotencyKey: string;
}

/**
 * Cancela uma retirada entregue sem apagar documento, assinatura ou movimentos.
 * As quantidades ainda em campo retornam ao livro como devolução de cancelamento;
 * devoluções já registradas permanecem intactas.
 */
export function cancelDeliveredRequisition(
  project: Project,
  requisitionId: string,
  input: CancelDeliveredRequisitionInput,
  actor?: WarehouseActorInput,
): Project {
  const p = ensureWarehouse(project);
  const wh = p.warehouse!;
  const requisition = wh.requisitions.find(entry => entry.id === requisitionId);
  if (!requisition) throw new Error('Retirada não encontrada.');
  const idempotencyKey = input.idempotencyKey.trim();
  // Uma resposta perdida não pode criar outra devolução técnica: repetir a
  // mesma chave devolve o snapshot já cancelado, mesmo após mudar o status.
  if (idempotencyKey && requisition.cancellationIdempotencyKeys?.includes(idempotencyKey)) return p;
  if (requisition.status !== 'entregue') throw new Error('Somente retiradas entregues podem ser canceladas.');
  const reason = input.reason.trim();
  if (!reason) throw new Error('Informe o motivo do cancelamento.');
  if (!input.materialsConfirmedInWarehouse) throw new Error('Confirme que o material não foi aplicado e está disponível no Almoxarifado.');
  if (!idempotencyKey) throw new Error('Não foi possível identificar esta tentativa de cancelamento. Tente novamente.');

  const timestamp = nowISO();
  const auditActor = normalizeWarehouseActor(actor);
  const actorLabel = warehouseActorLegacyValue(actor);
  const returnable = getRequisitionMaterialSummaries(p, requisitionId)
    .filter(item => item.availableQuantity > 0);
  const cancellationMovements: WarehouseMovement[] = returnable.map(item => ({
    id: uid(),
    type: 'devolucao',
    date: warehouseOperationalDate(),
    createdAt: timestamp,
    createdBy: auditActor,
    itemKey: item.itemKey,
    itemCode: item.code,
    itemDescription: item.description,
    itemUnit: item.unit,
    quantity: item.availableQuantity,
    unitPrice: item.unitCostSnapshot,
    costSnapshot: item.unitCostSnapshot,
    requisitionId,
    originType: 'cancellation',
    originId: idempotencyKey,
    chapterId: requisition.chapterId,
    taskId: requisition.taskId,
    teamId: requisition.teamId,
    workerName: requisition.receiverName || requisition.requesterName,
    workFront: requisition.workFront,
    responsible: actorLabel,
    user: actorLabel,
    returnCondition: 'apto_estoque',
    notes: `Cancelamento da retirada ${requisition.number}: ${reason}`,
  }));
  const cancelledRequisition: WarehouseRequisition = {
    ...requisition,
    status: 'cancelada',
    cancelledAt: timestamp,
    cancelledBy: auditActor,
    cancellationReason: reason,
    cancellationIdempotencyKeys: [...(requisition.cancellationIdempotencyKeys ?? []), idempotencyKey],
    updatedAt: timestamp,
    updatedBy: auditActor ?? requisition.updatedBy,
  };
  const next = setWh(p, {
    requisitions: wh.requisitions.map(entry => entry.id === requisitionId ? cancelledRequisition : entry),
    movements: [...wh.movements, ...cancellationMovements],
  });
  return logToProject(next, {
    entityType: 'warehouse_requisition',
    entityId: requisitionId,
    action: 'updated',
    title: `Retirada ${requisition.number} cancelada`,
    description: cancellationMovements.length
      ? `Cancelamento auditado. ${cancellationMovements.length} material(is) retornaram ao saldo. Motivo: ${reason}`
      : `Cancelamento auditado sem saldo pendente em campo. Motivo: ${reason}`,
    before: { requisition },
    after: { requisition: cancelledRequisition, movements: cancellationMovements },
    userId: auditActor?.userId,
    userName: auditActor?.userName,
    userEmail: auditActor?.userEmail,
    metadata: {
      operation: 'requisition_cancellation',
      requisitionNumber: requisition.number,
      idempotencyKey,
      affectedMovementIds: cancellationMovements.map(movement => movement.id),
    },
  });
}

/**
 * Entrega a requisição: cria um movimento de retirada para cada item e marca status=entregue.
 * Opcionalmente publica no diário do dia.
 */
export function deliverRequisition(
  project: Project,
  requisitionId: string,
  opts?: { warehouseOperator?: string; publishToDailyReport?: boolean; actor?: WarehouseActorInput },
): Project {
  let p = ensureWarehouse(project);
  const wh = p.warehouse!;
  const req = wh.requisitions.find(r => r.id === requisitionId);
  if (!req || req.status === 'entregue') return p;
  if (req.status === 'cancelada') throw new Error('Uma retirada cancelada não pode ser entregue.');
  if (!req.chapterId) throw new Error('Selecione o prédio/capítulo do orçamento.');
  if (!(req.receiverName || req.requesterName)?.trim()) throw new Error('Informe quem recebeu os materiais.');
  if (!req.signatureReceiver) throw new Error('A assinatura de quem recebeu é obrigatória.');
  if (!req.items.length) throw new Error('Adicione ao menos um material à retirada.');
  for (const item of req.items) {
    if (!item.itemKey || !Number.isFinite(Number(item.quantity)) || !(Number(item.quantity) > 0)) throw new Error('Todos os materiais devem ter quantidade positiva.');
  }
  const newItems: WarehouseRequisitionItem[] = [];
  for (const it of req.items) {
    const valuation = warehouseValuationForItem(p.warehouse!, it.itemKey);
    const unitCostSnapshot = valuation.averageUnitCost;
    const mv: WarehouseMovement = {
      id: uid(),
      createdAt: nowISO(),
      type: 'retirada',
      date: req.date,
      itemKey: it.itemKey,
      itemCode: it.code,
      itemDescription: it.description,
      itemUnit: it.unit,
      quantity: it.quantity,
      unitPrice: unitCostSnapshot,
      costSnapshot: unitCostSnapshot,
      requisitionId: req.id,
      originType: 'withdrawal',
      originId: req.id,
      chapterId: req.chapterId,
      taskId: req.taskId,
      teamId: req.teamId,
      workerName: req.receiverName || req.requesterName,
      workFront: req.workFront,
      responsible: warehouseActorLegacyValue(opts?.actor) ?? opts?.warehouseOperator,
      user: warehouseActorLegacyValue(opts?.actor),
      createdBy: normalizeWarehouseActor(opts?.actor),
      notes: req.notes,
      attachments: req.deliveryAttachments,
    };
    p = addMovement(p, mv, opts?.actor);
    newItems.push({ ...it, movementId: mv.id, unitCostSnapshot });
  }
  p = updateRequisition(p, req.id, {
    status: 'entregue',
    items: newItems,
    warehouseOperator: warehouseActorLegacyValue(opts?.actor) ?? opts?.warehouseOperator,
  }, opts?.actor);
  if (opts?.publishToDailyReport) {
    p = publishRequisitionToDailyReport(p, req.id);
  }
  return p;
}

/** Cria e entrega em uma única operação; o identificador impede clique duplo. */
export function createAndDeliverRequisition(
  project: Project,
  input: Omit<WarehouseRequisition, 'id' | 'number' | 'createdAt' | 'status'>,
  opts?: { publishToDailyReport?: boolean; actor?: WarehouseActorInput },
): { project: Project; requisitionId: string } {
  const idempotencyKey = input.deliveryIdempotencyKey?.trim();
  const normalized = ensureWarehouse(project);
  const existing = idempotencyKey
    ? normalized.warehouse!.requisitions.find(r => r.deliveryIdempotencyKey === idempotencyKey)
    : undefined;
  if (existing) return { project: normalized, requisitionId: existing.id };
  const receiverName = normalizeWarehouseReceiverName(input.receiverName || input.requesterName);
  if (!receiverName) throw new Error('Informe quem recebeu os materiais.');
  const created = createRequisition(normalized, { ...input, receiverName, requesterName: receiverName, status: 'rascunho' }, opts?.actor);
  const delivered = deliverRequisition(created.project, created.requisition.id, {
      publishToDailyReport: opts?.publishToDailyReport,
      actor: opts?.actor,
    });
  const requisition = delivered.warehouse!.requisitions.find(entry => entry.id === created.requisition.id)!;
  const auditActor = normalizeWarehouseActor(opts?.actor);
  return {
    project: logToProject(delivered, {
      entityType: 'warehouse_requisition',
      entityId: requisition.id,
      action: 'created',
      title: `Retirada ${requisition.number} confirmada`,
      description: `${requisition.items.length} material(is) entregues para ${requisition.receiverName || requisition.requesterName || 'recebedor não informado'}.`,
      after: { requisition, movementIds: requisition.items.map(item => item.movementId).filter(Boolean) },
      userId: auditActor?.userId,
      userName: auditActor?.userName,
      userEmail: auditActor?.userEmail,
      metadata: {
        operation: 'requisition_delivery',
        requisitionNumber: requisition.number,
        idempotencyKey,
        affectedMovementIds: requisition.items.map(item => item.movementId).filter(Boolean),
      },
    }),
    requisitionId: requisition.id,
  };
}

export interface AddRequisitionSupplementInput {
  requisitionId: string;
  date: string;
  receiverName: string;
  signatureReceiver: string;
  notes?: string;
  attachments?: WarehouseAttachment[];
  /** Chave por tentativa de envio para impedir toque duplo/reenvio. */
  idempotencyKey: string;
  items: Array<Pick<WarehouseRequisitionItem, 'itemKey' | 'code' | 'description' | 'unit' | 'quantity'>>;
}

export interface AddRequisitionSupplementResult {
  project: Project;
  supplementId: string;
  movementIds: string[];
}

/** Entrega materiais adicionais sem reescrever a retirada original. */
export function addRequisitionSupplement(
  project: Project,
  input: AddRequisitionSupplementInput,
  actor?: WarehouseActorInput,
  opts: { publishToDailyReport?: boolean } = { publishToDailyReport: true },
): AddRequisitionSupplementResult {
  const p = ensureWarehouse(project);
  const wh = p.warehouse!;
  const requisition = wh.requisitions.find(entry => entry.id === input.requisitionId);
  if (!requisition) throw new Error('Retirada não encontrada.');
  if (requisition.status !== 'entregue') throw new Error('O complemento só pode ser registrado em uma retirada entregue.');
  if (!input.date?.trim()) throw new Error('Informe a data do complemento.');
  const receiverName = normalizeWarehouseReceiverName(input.receiverName);
  if (!receiverName) throw new Error('Informe quem recebeu os materiais.');
  if (!input.signatureReceiver?.trim()) throw new Error('Colete a assinatura de quem recebeu o complemento.');
  const idempotencyKey = input.idempotencyKey?.trim();
  if (!idempotencyKey) throw new Error('Não foi possível identificar esta tentativa de complemento. Tente novamente.');
  const existing = requisition.supplements?.find(supplement => supplement.idempotencyKey === idempotencyKey);
  if (existing) return { project: p, supplementId: existing.id, movementIds: existing.items.map(item => item.movementId).filter((id): id is string => !!id) };
  if (!input.items.length) throw new Error('Adicione ao menos um material ao complemento.');

  const requested = new Map<string, AddRequisitionSupplementInput['items'][number]>();
  for (const item of input.items) {
    const quantity = Number(item.quantity);
    if (!item.itemKey || !item.description?.trim() || !item.unit?.trim() || !Number.isFinite(quantity) || quantity <= 0) throw new Error('Todos os materiais do complemento devem ter quantidade positiva.');
    if (requested.has(item.itemKey)) throw new Error('Cada material deve aparecer uma única vez no complemento.');
    requested.set(item.itemKey, { ...item, quantity });
  }
  const supplementId = uid();
  const createdAt = nowISO();
  const auditActor = normalizeWarehouseActor(actor);
  const movementIds: string[] = [];
  const items: WarehouseRequisitionItem[] = [];
  const movements = [...wh.movements];
  for (const item of requested.values()) {
    const unitCostSnapshot = warehouseValuationForItem(wh, item.itemKey).averageUnitCost;
    const movementId = uid();
    movements.push({
      id: movementId, type: 'retirada', date: input.date, createdAt, createdBy: auditActor,
      itemKey: item.itemKey, itemCode: item.code, itemDescription: item.description, itemUnit: item.unit,
      quantity: item.quantity, unitPrice: unitCostSnapshot, costSnapshot: unitCostSnapshot,
      requisitionId: requisition.id, originType: 'withdrawal', originId: supplementId,
      chapterId: requisition.chapterId, taskId: requisition.taskId, teamId: requisition.teamId,
      workerName: receiverName, workFront: requisition.workFront,
      responsible: warehouseActorLegacyValue(actor), user: warehouseActorLegacyValue(actor),
      notes: input.notes?.trim() || `Complemento da retirada ${requisition.number}.`, attachments: input.attachments,
    });
    movementIds.push(movementId);
    items.push({ ...item, quantity: item.quantity, movementId, unitCostSnapshot });
  }
  const supplement: WarehouseRequisitionSupplement = {
    id: supplementId, date: input.date, receiverName, signatureReceiver: input.signatureReceiver.trim(),
    notes: input.notes?.trim() || undefined, attachments: input.attachments, idempotencyKey, items, createdAt, createdBy: auditActor, status: 'active',
  };
  const updatedRequisition: WarehouseRequisition = {
    ...requisition, supplements: [...(requisition.supplements ?? []), supplement], updatedAt: createdAt, updatedBy: auditActor ?? requisition.updatedBy,
  };
  const next = setWh(p, { movements, requisitions: wh.requisitions.map(entry => entry.id === requisition.id ? updatedRequisition : entry) });
  const published = opts.publishToDailyReport === false
    ? next
    : publishRequisitionSupplementToDailyReport(next, requisition.id, supplement.id);
  return {
    project: logToProject(published, {
      entityType: 'warehouse_requisition', entityId: requisition.id, action: 'updated',
      title: `Complemento registrado na retirada ${requisition.number}`,
      description: `${items.length} material(is) entregue(s) adicionalmente sem alterar a retirada original.`,
      before: { requisition }, after: { supplement, movements: movements.filter(movement => movement.originId === supplementId) },
      userId: auditActor?.userId, userName: auditActor?.userName, userEmail: auditActor?.userEmail,
      metadata: { operation: 'requisition_supplement', requisitionNumber: requisition.number, supplementId, affectedMovementIds: movementIds },
    }), supplementId, movementIds,
  };
}

export interface CorrectRequisitionSupplementInput {
  requisitionId: string;
  supplementId: string;
  items: Array<Pick<WarehouseRequisitionItem, 'itemKey' | 'code' | 'description' | 'unit' | 'quantity'>>;
  reason: string;
  idempotencyKey: string;
}

export interface CorrectRequisitionSupplementResult {
  project: Project;
  supplementId: string;
  movementIds: string[];
}

/** Corrige ou estorna um complemento sem reescrever a retirada original. */
export function correctRequisitionSupplement(
  project: Project,
  input: CorrectRequisitionSupplementInput,
  actor?: WarehouseActorInput,
): CorrectRequisitionSupplementResult {
  const p = ensureWarehouse(project);
  const wh = p.warehouse!;
  const requisition = wh.requisitions.find(entry => entry.id === input.requisitionId);
  if (!requisition) throw new Error('Retirada não encontrada.');
  if (requisition.status !== 'entregue') throw new Error('Somente retiradas entregues podem ter complementos corrigidos.');
  const supplement = requisition.supplements?.find(entry => entry.id === input.supplementId);
  if (!supplement) throw new Error('Complemento não encontrado.');
  if (supplement.status === 'cancelled') throw new Error('Este complemento já foi estornado.');
  const reason = input.reason?.trim();
  if (!reason) throw new Error('Informe o motivo da correção ou do estorno.');
  const idempotencyKey = input.idempotencyKey?.trim();
  if (!idempotencyKey) throw new Error('Não foi possível identificar esta tentativa de correção. Tente novamente.');
  if (supplement.correctionIdempotencyKeys?.includes(idempotencyKey)) {
    return {
      project: p,
      supplementId: supplement.id,
      movementIds: supplement.items.map(item => item.movementId).filter((id): id is string => !!id),
    };
  }
  const hasReturns = wh.movements.some(movement => (
    movement.type === 'devolucao'
    && movement.originType === 'return'
    && movement.requisitionId === requisition.id
    && !movement.reversedById
  ));
  if (hasReturns) throw new Error('Esta retirada possui devolução registrada e seus complementos não podem ser corrigidos.');

  const requested = new Map<string, CorrectRequisitionSupplementInput['items'][number]>();
  for (const item of input.items) {
    const quantity = Number(item.quantity);
    if (!item.itemKey || !item.description?.trim() || !item.unit?.trim() || !Number.isFinite(quantity) || quantity <= 0) {
      throw new Error('Todos os materiais mantidos no complemento devem ter quantidade positiva.');
    }
    if (requested.has(item.itemKey)) throw new Error('Cada material deve aparecer uma única vez no complemento.');
    requested.set(item.itemKey, { ...item, quantity });
  }

  const supplementMovementIds = new Set(supplement.items.map(item => item.movementId).filter((id): id is string => !!id));
  const activeMovements = wh.movements.filter(movement => (
    movement.type === 'retirada'
    && movement.requisitionId === requisition.id
    && !movement.reversedById
    && (movement.originId === supplement.id || supplementMovementIds.has(movement.id))
  ));
  if (supplement.items.length && !activeMovements.length) {
    throw new Error('Os movimentos deste complemento não foram localizados. Atualize o Almoxarifado antes de corrigir.');
  }

  const timestamp = nowISO();
  const auditActor = normalizeWarehouseActor(actor);
  const changedMovementIds: string[] = [];
  const movements = wh.movements.map(movement => ({ ...movement }));
  for (const original of activeMovements) {
    const reversalId = uid();
    const movementIndex = movements.findIndex(movement => movement.id === original.id);
    movements[movementIndex] = {
      ...original,
      reversedById: reversalId,
      updatedAt: timestamp,
      updatedBy: auditActor ?? original.updatedBy,
    };
    movements.push({
      id: reversalId,
      createdAt: timestamp,
      createdBy: auditActor,
      type: 'estorno',
      date: supplement.date,
      itemKey: original.itemKey,
      itemCode: original.itemCode,
      itemDescription: original.itemDescription,
      itemUnit: original.itemUnit,
      quantity: original.quantity,
      unitPrice: original.unitPrice,
      costSnapshot: original.costSnapshot,
      requisitionId: requisition.id,
      originType: 'withdrawal',
      originId: supplement.id,
      chapterId: original.chapterId,
      taskId: original.taskId,
      teamId: original.teamId,
      workerName: original.workerName,
      workFront: original.workFront,
      responsible: warehouseActorLegacyValue(actor),
      user: warehouseActorLegacyValue(actor),
      notes: `Estorno para correção do complemento da retirada ${requisition.number}. Motivo: ${reason}`,
      reversesId: original.id,
    });
    changedMovementIds.push(original.id, reversalId);
  }

  const correctedItems: WarehouseRequisitionItem[] = [];
  for (const item of requested.values()) {
    const unitCostSnapshot = supplement.items.find(original => original.itemKey === item.itemKey)?.unitCostSnapshot
      ?? warehouseValuationForItem({ ...wh, movements }, item.itemKey).averageUnitCost;
    const movementId = uid();
    movements.push({
      id: movementId,
      createdAt: timestamp,
      createdBy: auditActor,
      type: 'retirada',
      date: supplement.date,
      itemKey: item.itemKey,
      itemCode: item.code,
      itemDescription: item.description,
      itemUnit: item.unit,
      quantity: item.quantity,
      unitPrice: unitCostSnapshot,
      costSnapshot: unitCostSnapshot,
      requisitionId: requisition.id,
      originType: 'withdrawal',
      originId: supplement.id,
      chapterId: requisition.chapterId,
      taskId: requisition.taskId,
      teamId: requisition.teamId,
      workerName: supplement.receiverName,
      workFront: requisition.workFront,
      responsible: warehouseActorLegacyValue(actor),
      user: warehouseActorLegacyValue(actor),
      notes: supplement.notes || `Complemento corrigido da retirada ${requisition.number}.`,
      attachments: supplement.attachments,
    });
    correctedItems.push({ ...item, quantity: item.quantity, movementId, unitCostSnapshot });
    changedMovementIds.push(movementId);
  }

  const cancelled = correctedItems.length === 0;
  const correctedSupplement: WarehouseRequisitionSupplement = {
    ...supplement,
    items: correctedItems,
    status: cancelled ? 'cancelled' : 'active',
    cancelledItems: cancelled ? supplement.items.map(item => ({ ...item })) : undefined,
    updatedAt: timestamp,
    updatedBy: auditActor ?? supplement.updatedBy,
    correctionIdempotencyKeys: [...(supplement.correctionIdempotencyKeys ?? []), idempotencyKey],
    cancelledAt: cancelled ? timestamp : undefined,
    cancelledBy: cancelled ? auditActor : undefined,
    cancellationReason: cancelled ? reason : undefined,
  };
  const updatedRequisition: WarehouseRequisition = {
    ...requisition,
    supplements: requisition.supplements?.map(entry => entry.id === supplement.id ? correctedSupplement : entry),
    updatedAt: timestamp,
    updatedBy: auditActor ?? requisition.updatedBy,
  };
  let next = setWh(p, {
    requisitions: wh.requisitions.map(entry => entry.id === requisition.id ? updatedRequisition : entry),
    movements,
  });
  if (supplement.publishedToDailyReportId) {
    const oldBlock = requisitionSupplementDailyReportBlock(requisition, supplement);
    const newBlock = cancelled ? '' : requisitionSupplementDailyReportBlock(updatedRequisition, correctedSupplement);
    next = {
      ...next,
      dailyReports: (next.dailyReports ?? []).map(report => report.id !== supplement.publishedToDailyReportId ? report : {
        ...report,
        observations: (report.observations ?? '').replace(oldBlock, newBlock).replace(/^\n+|\n+$/g, '').replace(/\n{3,}/g, '\n\n'),
        updatedAt: timestamp,
      }),
    };
  }

  return {
    project: logToProject(next, {
      entityType: 'warehouse_requisition',
      entityId: requisition.id,
      action: 'updated',
      title: cancelled
        ? `Complemento da retirada ${requisition.number} estornado`
        : `Complemento da retirada ${requisition.number} corrigido`,
      description: cancelled
        ? `Todos os materiais do complemento foram estornados. Motivo: ${reason}`
        : `Materiais e quantidades do complemento foram corrigidos. Motivo: ${reason}`,
      before: { supplement, movements: activeMovements },
      after: { supplement: correctedSupplement, movements: movements.filter(movement => changedMovementIds.includes(movement.id)) },
      userId: auditActor?.userId,
      userName: auditActor?.userName,
      userEmail: auditActor?.userEmail,
      metadata: {
        operation: 'requisition_supplement_correction',
        requisitionNumber: requisition.number,
        supplementId: supplement.id,
        reason,
        cancelled,
        affectedMovementIds: changedMovementIds,
      },
    }),
    supplementId: supplement.id,
    movementIds: changedMovementIds,
  };
}

export function publishRequisitionToDailyReport(project: Project, requisitionId: string): Project {
  const p = ensureWarehouse(project);
  const wh = p.warehouse!;
  const req = wh.requisitions.find(r => r.id === requisitionId);
  if (!req) return p;
  const date = req.date.slice(0, 10);
  const dailyReports = [...(p.dailyReports ?? [])];
  let dr = dailyReports.find(d => d.date === date);
  const block = requisitionDailyReportBlock(req);
  if (dr) {
    const observations = dr.observations ? `${dr.observations}\n${block}` : block;
    dr = { ...dr, observations, updatedAt: nowISO() };
    const idx = dailyReports.findIndex(d => d.id === dr!.id);
    dailyReports[idx] = dr;
  } else {
    const newDr: DailyReport = {
      id: uid(),
      date,
      observations: block,
      createdAt: nowISO(),
      updatedAt: nowISO(),
    };
    dailyReports.push(newDr);
    dr = newDr;
  }
  return updateRequisition({ ...p, dailyReports }, req.id, { publishedToDailyReportId: dr.id });
}

function requisitionDailyReportBlock(req: WarehouseRequisition): string {
  const summary = req.items.map(it => `  • ${it.description} — ${it.quantity} ${it.unit}`).join('\n');
  const context = [req.chapterName, req.receiverName || req.requesterName].filter(Boolean).join(' — ');
  return `[Almoxarifado ${req.number}${context ? ` — ${context}` : ''}]\n${summary}`;
}

function requisitionSupplementDailyReportBlock(req: WarehouseRequisition, supplement: WarehouseRequisitionSupplement): string {
  const summary = supplement.items.map(item => `  • ${item.description} — ${item.quantity} ${item.unit}`).join('\n');
  const context = [req.chapterName, supplement.receiverName].filter(Boolean).join(' — ');
  return `[Almoxarifado ${req.number} — Complemento${context ? ` — ${context}` : ''}]\n${summary}`;
}

function publishRequisitionSupplementToDailyReport(project: Project, requisitionId: string, supplementId: string): Project {
  const p = ensureWarehouse(project);
  const req = p.warehouse!.requisitions.find(entry => entry.id === requisitionId);
  const supplement = req?.supplements?.find(entry => entry.id === supplementId);
  if (!req || !supplement) return p;
  const dailyReports = [...(p.dailyReports ?? [])];
  const block = requisitionSupplementDailyReportBlock(req, supplement);
  let report = dailyReports.find(entry => entry.date === supplement.date);
  if (report) {
    report = { ...report, observations: report.observations ? `${report.observations}\n${block}` : block, updatedAt: nowISO() };
    dailyReports[dailyReports.findIndex(entry => entry.id === report!.id)] = report;
  } else {
    report = { id: uid(), date: supplement.date, observations: block, createdAt: nowISO(), updatedAt: nowISO() };
    dailyReports.push(report);
  }
  return updateRequisition({ ...p, dailyReports }, requisitionId, {
    supplements: req.supplements?.map(entry => entry.id === supplementId ? { ...entry, publishedToDailyReportId: report!.id } : entry),
  });
}

// ============== INVENTÁRIO MENSAL ==============

function nextInventoryNumber(state: WarehouseState, month: string): string {
  const prefix = `INV-${month.replace('-', '')}`;
  const count = (state.inventorySessions ?? []).filter(session => session.number.startsWith(prefix)).length + 1;
  return `${prefix}-${String(count).padStart(2, '0')}`;
}

export function createInventorySession(
  project: Project,
  month = todayISO().slice(0, 7),
  actor?: WarehouseActorInput,
  justification?: string,
): { project: Project; session: WarehouseInventorySession } {
  const p = ensureWarehouse(project);
  const wh = p.warehouse!;
  const active = (wh.inventorySessions ?? []).find(session =>
    session.month === month && session.kind !== 'spot' && (session.status === 'em_contagem' || session.status === 'em_revisao'),
  );
  if (active) return { project: p, session: active };
  const priorApplied = (wh.inventorySessions ?? []).some(session => session.month === month && session.kind !== 'spot' && session.status === 'aplicado');
  if (priorApplied && !justification?.trim()) {
    throw new Error('Informe a justificativa para abrir uma recontagem do mesmo mês.');
  }
  const rows = computeWarehouseRows(p, { includeManual: true }).filter(row => !row.archived);
  const session: WarehouseInventorySession = {
    id: uid(),
    number: nextInventoryNumber(wh, month),
    month,
    status: 'em_contagem',
    startedAt: nowISO(),
    justification: justification?.trim() || undefined,
    createdBy: normalizeWarehouseActor(actor),
    lines: rows.map(row => ({
      itemKey: row.key,
      itemCode: row.code,
      itemDescription: row.description,
      itemUnit: row.unit,
    })),
  };
  return { project: setWh(p, { inventorySessions: [...(wh.inventorySessions ?? []), session] }), session };
}

/** Conferência restrita aos itens informados, seguindo a mesma aprovação do inventário mensal. */
export function createSpotInventorySession(
  project: Project,
  itemKeys: string[],
  reason: string,
  actor?: WarehouseActorInput,
): { project: Project; session: WarehouseInventorySession } {
  if (!reason.trim()) throw new Error('Informe o motivo da conferência pontual.');
  const responsible = normalizeWarehouseActor(actor);
  if (!responsible) throw new Error('Identifique o responsável antes de abrir a conferência pontual.');
  const p = ensureWarehouse(project);
  const wh = p.warehouse!;
  const keys = new Set(itemKeys);
  const rows = computeWarehouseRows(p, { includeManual: true }).filter(row => keys.has(row.key) && !row.archived);
  if (!keys.size || rows.length !== keys.size) throw new Error('Selecione materiais válidos para a conferência pontual.');
  const month = todayISO().slice(0, 7);
  const prefix = `INV-P-${month.replace('-', '')}`;
  const count = Math.max(0, ...(wh.inventorySessions ?? [])
    .filter(entry => entry.number.startsWith(`${prefix}-`))
    .map(entry => Number(entry.number.slice(prefix.length + 1)) || 0)) + 1;
  const session: WarehouseInventorySession = {
    id: uid(), number: `${prefix}-${String(count).padStart(2, '0')}`, month,
    kind: 'spot', status: 'em_contagem', startedAt: nowISO(),
    justification: reason.trim(), createdBy: responsible,
    lines: rows.map(row => ({ itemKey: row.key, itemCode: row.code, itemDescription: row.description, itemUnit: row.unit })),
  };
  return { project: setWh(p, { inventorySessions: [...(wh.inventorySessions ?? []), session] }), session };
}

export function setInventoryCount(
  project: Project,
  sessionId: string,
  itemKey: string,
  countedQuantity: number | undefined,
  actor?: WarehouseActorInput,
): Project {
  const p = ensureWarehouse(project);
  const wh = p.warehouse!;
  const count = countedQuantity == null ? undefined : Number(countedQuantity);
  if (count != null && (!Number.isFinite(count) || count < 0)) throw new Error('A contagem deve ser um número maior ou igual a zero.');
  const sessions = (wh.inventorySessions ?? []).map(session => {
    if (session.id !== sessionId) return session;
    if (session.status !== 'em_contagem') throw new Error('Somente inventários em contagem podem ser alterados.');
    return {
      ...session,
      updatedBy: normalizeWarehouseActor(actor) ?? session.updatedBy,
      lines: session.lines.map(line => line.itemKey === itemKey ? { ...line, countedQuantity: count } : line),
    };
  });
  return setWh(p, { inventorySessions: sessions });
}

export function closeInventorySession(project: Project, sessionId: string, actor?: WarehouseActorInput): Project {
  const p = ensureWarehouse(project);
  const wh = p.warehouse!;
  const current = (wh.inventorySessions ?? []).find(session => session.id === sessionId);
  if (!current || current.status !== 'em_contagem') return p;
  const missing = current.lines.filter(line => line.countedQuantity == null);
  if (missing.length) throw new Error(`Conte todos os materiais antes de encerrar. Faltam ${missing.length} item(ns).`);
  const rows = new Map(computeWarehouseRows(p, { includeManual: true, includeArchived: true }).map(row => [row.key, row] as const));
  const timestamp = nowISO();
  const sessions = (wh.inventorySessions ?? []).map(session => session.id === sessionId
    ? {
        ...session,
        status: 'em_revisao' as const,
        closedAt: timestamp,
        updatedBy: normalizeWarehouseActor(actor) ?? session.updatedBy,
        lines: session.lines.map(line => {
          const row = rows.get(line.itemKey);
          const expectedQuantity = Number(row?.balance ?? 0);
          const countedQuantity = Number(line.countedQuantity ?? 0);
          return {
            ...line,
            expectedQuantity,
            difference: trunc2(countedQuantity - expectedQuantity),
            unitCostSnapshot: row?.averageUnitCost,
          };
        }),
      }
    : session);
  return setWh(p, { inventorySessions: sessions });
}

export function applyInventorySession(project: Project, sessionId: string, actor?: WarehouseActorInput): Project {
  let p = ensureWarehouse(project);
  const current = p.warehouse!.inventorySessions?.find(session => session.id === sessionId);
  if (!current || current.status === 'aplicado') return p;
  if (current.status !== 'em_revisao') throw new Error('Encerre a contagem antes de aplicar os ajustes.');
  const timestamp = nowISO();
  const movements = [...p.warehouse!.movements];
  const appliedLines: WarehouseInventoryLine[] = [];
  for (const line of current.lines) {
    const difference = Number(line.difference ?? 0);
    if (Math.abs(difference) < 0.001) {
      appliedLines.push(line);
      continue;
    }
    const movementId = uid();
    const movement: WarehouseMovement = {
      id: movementId,
      createdAt: timestamp,
      createdBy: normalizeWarehouseActor(actor),
      type: difference > 0 ? 'ajuste_positivo' : 'ajuste_negativo',
      date: todayISO(),
      itemKey: line.itemKey,
      itemCode: line.itemCode,
      itemDescription: line.itemDescription,
      itemUnit: line.itemUnit,
      quantity: Math.abs(difference),
      unitPrice: line.unitCostSnapshot,
      costSnapshot: line.unitCostSnapshot,
      originType: 'inventory',
      originId: current.id,
      inventorySessionId: current.id,
      notes: `Ajuste do inventário ${current.number}: esperado ${line.expectedQuantity}, contado ${line.countedQuantity}`,
      user: warehouseActorLegacyValue(actor),
    };
    movements.push(movement);
    appliedLines.push({ ...line, movementId });
  }
  const sessions = (p.warehouse!.inventorySessions ?? []).map(session => session.id === sessionId
    ? { ...session, status: 'aplicado' as const, appliedAt: timestamp, updatedBy: normalizeWarehouseActor(actor), lines: appliedLines }
    : session);
  p = setWh(p, { movements, inventorySessions: sessions });
  return p;
}

export function cancelInventorySession(project: Project, sessionId: string, actor?: WarehouseActorInput): Project {
  const p = ensureWarehouse(project);
  const wh = p.warehouse!;
  const sessions = (wh.inventorySessions ?? []).map(session => {
    if (session.id !== sessionId || session.status === 'aplicado') return session;
    return { ...session, status: 'cancelado' as const, canceledAt: nowISO(), updatedBy: normalizeWarehouseActor(actor) };
  });
  return setWh(p, { inventorySessions: sessions });
}

/**
 * Remove a sessão, mas preserva o livro: ajustes já aplicados são anulados por
 * estornos vinculados, nunca apagados fisicamente.
 */
export function hardDeleteInventorySession(
  project: Project,
  sessionId: string,
  actor?: WarehouseActorInput,
): Project {
  const p = ensureWarehouse(project);
  const wh = p.warehouse!;
  if (!(wh.inventorySessions ?? []).some(session => session.id === sessionId)) return p;
  const timestamp = nowISO();
  const auditActor = normalizeWarehouseActor(actor);
  const actorLabel = warehouseActorLegacyValue(actor);
  const reversals: WarehouseMovement[] = [];
  const movements = wh.movements.map(movement => {
    const fromSession = movement.inventorySessionId === sessionId
      || (movement.originType === 'inventory' && movement.originId === sessionId);
    if (!fromSession || movement.reversedById || movement.type === 'estorno') return movement;
    const reversalId = uid();
    reversals.push({
      id: reversalId,
      createdAt: timestamp,
      createdBy: auditActor,
      type: 'estorno',
      date: todayISO(),
      itemKey: movement.itemKey,
      itemCode: movement.itemCode,
      itemDescription: movement.itemDescription,
      itemUnit: movement.itemUnit,
      quantity: movement.quantity,
      unitPrice: movement.unitPrice,
      costSnapshot: movement.costSnapshot,
      originType: 'inventory',
      originId: sessionId,
      inventorySessionId: sessionId,
      user: actorLabel,
      notes: `Estorno pela exclusão auditada do inventário ${sessionId}.`,
      reversesId: movement.id,
    });
    return { ...movement, reversedById: reversalId, updatedAt: timestamp, updatedBy: auditActor ?? movement.updatedBy };
  });
  return setWh(p, {
    inventorySessions: (wh.inventorySessions ?? []).filter(session => session.id !== sessionId),
    movements: [...movements, ...reversals],
  });
}

// ============== EQUIPAMENTOS & TERMOS DE CAUTELA ==============

export function nextEquipmentCode(state: WarehouseState): string {
  const year = new Date().getFullYear();
  const prefix = `EQ-${year}-`;
  const numbers = state.equipments
    .map(equipment => equipment.internalCode)
    .filter((code): code is string => !!code?.startsWith(prefix))
    .map(code => Number(code.slice(prefix.length)))
    .filter(Number.isFinite);
  return `${prefix}${String((numbers.length ? Math.max(...numbers) : 0) + 1).padStart(4, '0')}`;
}

export function addEquipment(
  project: Project,
  input: Omit<Equipment, 'id' | 'createdAt'>,
  actor?: WarehouseActorInput,
): Project {
  const p = ensureWarehouse(project);
  const wh = p.warehouse!;
  const serial = normalizeLookup(input.serial);
  if (serial && wh.equipments.some(equipment => !equipment.archivedAt && normalizeLookup(equipment.serial) === serial)) {
    throw new Error('Já existe um equipamento com este número de série nesta obra.');
  }
  const eq: Equipment = {
    id: uid(),
    createdAt: nowISO(),
    internalCode: input.internalCode || nextEquipmentCode(wh),
    status: input.status ?? 'disponivel',
    extractionStatus: input.extractionStatus ?? 'idle',
    createdBy: input.createdBy ?? normalizeWarehouseActor(actor),
    ...input,
  };
  return setWh(p, { equipments: [...wh.equipments, eq] });
}

export function updateEquipment(project: Project, id: string, patch: Partial<Equipment>, actor?: WarehouseActorInput): Project {
  const p = ensureWarehouse(project);
  const wh = p.warehouse!;
  const serial = normalizeLookup(patch.serial);
  if (serial && wh.equipments.some(equipment => equipment.id !== id && !equipment.archivedAt && normalizeLookup(equipment.serial) === serial)) {
    throw new Error('Já existe um equipamento com este número de série nesta obra.');
  }
  return setWh(p, {
    equipments: wh.equipments.map(e => e.id === id
      ? { ...e, ...patch, updatedAt: nowISO(), updatedBy: normalizeWarehouseActor(actor) ?? e.updatedBy }
      : e),
  });
}

/** Compatibilidade: a antiga remoção agora arquiva e preserva termos e fotos. */
export function removeEquipment(project: Project, id: string, actor?: WarehouseActorInput): Project {
  const p = ensureWarehouse(project);
  const wh = p.warehouse!;
  return setWh(p, {
    equipments: wh.equipments.map(e => e.id === id
      ? { ...e, status: 'arquivado' as const, archivedAt: nowISO(), updatedAt: nowISO(), updatedBy: normalizeWarehouseActor(actor) ?? e.updatedBy }
      : e),
  });
}

export function nextCustodyNumber(state: WarehouseState): string {
  const year = new Date().getFullYear();
  const count = state.custodyTerms.filter(t => t.number.startsWith(`TC-${year}`)).length + 1;
  return `TC-${year}-${String(count).padStart(4, '0')}`;
}

export interface CustodyTermIssueItemInput {
  equipmentId: string;
  accessories?: string;
  stateOnDelivery?: string;
}

export interface CustodyTermIssueInput {
  issuedAt: string;
  dueDate?: string;
  workerName: string;
  chapterId?: string;
  chapterName?: string;
  teamId?: string;
  teamName?: string;
  signatureWarehouse?: string;
  signatureReceiver?: string;
  attachments?: WarehouseAttachment[];
  equipments: CustodyTermIssueItemInput[];
}

/** Expõe termos novos e legados por uma única estrutura, sem regravar ao abrir. */
export function custodyTermEquipmentItems(term: CustodyTerm): CustodyTermEquipmentItem[] {
  if (term.equipments?.length) return term.equipments;
  const legacyStatus: CustodyEquipmentStatus = term.status === 'parcial' || term.status === 'encerrado_com_ocorrencia'
    ? (term.returnedAt ? 'devolvido' : 'em_uso')
    : term.status;
  return [{
    equipmentId: term.equipmentId,
    equipmentName: term.equipmentName,
    equipmentPatrimony: term.equipmentPatrimony,
    equipmentInternalCode: term.equipmentInternalCode,
    equipmentBrand: term.equipmentBrand,
    equipmentModel: term.equipmentModel,
    equipmentSerial: term.equipmentSerial,
    equipmentPhoto: term.equipmentPhoto,
    accessories: term.accessories,
    stateOnDelivery: term.stateOnDelivery,
    status: legacyStatus,
    returnedAt: term.returnedAt,
    stateOnReturn: term.stateOnReturn,
    divergenceNotes: term.divergenceNotes,
    returnAttachments: term.returnAttachments,
  }];
}

export interface ActiveCustodyItem {
  term: CustodyTerm;
  item: CustodyTermEquipmentItem;
}

export function activeCustodyItems(terms: CustodyTerm[]): ActiveCustodyItem[] {
  return terms.flatMap(term => custodyTermEquipmentItems(term)
    .filter(item => item.status === 'em_uso')
    .map(item => ({ term, item })));
}

export function custodyTermAggregateStatus(termOrItems: CustodyTerm | CustodyTermEquipmentItem[]): CustodyTermStatus {
  const items = Array.isArray(termOrItems) ? termOrItems : custodyTermEquipmentItems(termOrItems);
  if (!items.length || items.every(item => item.status === 'em_uso')) return 'em_uso';
  if (items.some(item => item.status === 'em_uso')) return 'parcial';
  if (items.every(item => item.status === 'devolvido')) return 'devolvido';
  return 'encerrado_com_ocorrencia';
}

export function isCustodyTermOpen(term: CustodyTerm): boolean {
  return custodyTermEquipmentItems(term).some(item => item.status === 'em_uso');
}

export function issueCustodyTerm(
  project: Project,
  input: CustodyTermIssueInput,
  actor?: WarehouseActorInput,
): Project {
  const p = ensureWarehouse(project);
  const wh = p.warehouse!;
  if (!input.workerName.trim()) throw new Error('Informe quem recebeu os equipamentos.');
  if (!input.chapterId) throw new Error('Selecione o prédio/capítulo do orçamento.');
  if (!input.signatureReceiver) throw new Error('A assinatura de quem recebeu é obrigatória.');
  if (!input.equipments.length) throw new Error('Adicione ao menos um equipamento à cautela.');
  const selectedIds = input.equipments.map(item => item.equipmentId);
  if (new Set(selectedIds).size !== selectedIds.length) throw new Error('Um equipamento não pode aparecer duas vezes na mesma cautela.');
  const equipmentItems = input.equipments.map(item => {
    const equipment = wh.equipments.find(candidate => candidate.id === item.equipmentId);
    if (!equipment || equipment.archivedAt) throw new Error('Um dos equipamentos selecionados não está mais disponível.');
    if ((equipment.status ?? 'disponivel') !== 'disponivel') {
      throw new Error(`${equipment.description || equipment.name}: equipamento indisponível para cautela.`);
    }
    return {
      equipmentId: equipment.id,
      equipmentName: equipment.description || equipment.name,
      equipmentPatrimony: equipment.patrimony,
      equipmentInternalCode: equipment.internalCode,
      equipmentBrand: equipment.brand,
      equipmentModel: equipment.model,
      equipmentSerial: equipment.serial,
      equipmentPhoto: equipment.photos?.[0],
      accessories: item.accessories?.trim() || undefined,
      stateOnDelivery: item.stateOnDelivery?.trim() || undefined,
      status: 'em_uso' as const,
    } satisfies CustodyTermEquipmentItem;
  });
  const first = equipmentItems[0];
  const createdAt = nowISO();
  const term: CustodyTerm = {
    id: uid(),
    number: nextCustodyNumber(wh),
    createdAt,
    status: 'em_uso',
    ...input,
    workerName: input.workerName.trim(),
    equipments: equipmentItems,
    equipmentId: first.equipmentId,
    equipmentName: first.equipmentName,
    equipmentPatrimony: first.equipmentPatrimony,
    equipmentInternalCode: first.equipmentInternalCode,
    equipmentBrand: first.equipmentBrand,
    equipmentModel: first.equipmentModel,
    equipmentSerial: first.equipmentSerial,
    equipmentPhoto: first.equipmentPhoto,
    accessories: first.accessories,
    stateOnDelivery: first.stateOnDelivery,
    createdBy: normalizeWarehouseActor(actor),
  };
  return setWh(p, {
    custodyTerms: [...wh.custodyTerms, term],
    equipments: wh.equipments.map(equipment => selectedIds.includes(equipment.id)
      ? { ...equipment, status: 'em_uso' as const, updatedAt: createdAt, updatedBy: normalizeWarehouseActor(actor) ?? equipment.updatedBy }
      : equipment),
  });
}

export interface CustodyEquipmentReturnInput {
  stateOnReturn?: string;
  status?: Exclude<CustodyEquipmentStatus, 'em_uso'>;
  divergenceNotes?: string;
  returnedAt?: string;
  returnAttachments?: WarehouseAttachment[];
}

export function returnCustodyEquipment(
  project: Project,
  termId: string,
  equipmentId: string,
  data: CustodyEquipmentReturnInput,
  actor?: WarehouseActorInput,
): Project {
  const p = ensureWarehouse(project);
  const wh = p.warehouse!;
  const term = wh.custodyTerms.find(current => current.id === termId);
  if (!term) throw new Error('Termo de cautela não encontrado.');
  const currentItems = custodyTermEquipmentItems(term);
  const currentItem = currentItems.find(item => item.equipmentId === equipmentId);
  if (!currentItem) throw new Error('Equipamento não encontrado nesta cautela.');
  if (currentItem.status !== 'em_uso') throw new Error('Este equipamento já teve a devolução registrada.');
  const returnStatus = data.status ?? 'devolvido';
  const isException = returnStatus !== 'devolvido';
  if (isException && !data.divergenceNotes?.trim()) throw new Error('Descreva a ocorrência da devolução.');
  if (isException && !data.returnAttachments?.length) throw new Error('Adicione ao menos uma foto da ocorrência.');
  const updatedAt = nowISO();
  const returnedAt = data.returnedAt ?? todayISO();
  const equipmentItems = currentItems.map(item => item.equipmentId === equipmentId
    ? {
        ...item,
        returnedAt,
        stateOnReturn: data.stateOnReturn?.trim() || undefined,
        divergenceNotes: data.divergenceNotes?.trim() || undefined,
        returnAttachments: data.returnAttachments,
        status: returnStatus,
      }
    : item);
  const aggregateStatus = custodyTermAggregateStatus(equipmentItems);
  const nextStatus = returnStatus === 'danificado' || returnStatus === 'divergencia'
    ? 'em_manutencao' as const
    : returnStatus === 'perdido'
      ? 'arquivado' as const
      : 'disponivel' as const;
  return setWh(p, {
    custodyTerms: wh.custodyTerms.map(t =>
      t.id === termId
        ? {
            ...t,
            equipments: equipmentItems,
            status: aggregateStatus,
            returnedAt: aggregateStatus === 'parcial' || aggregateStatus === 'em_uso' ? undefined : returnedAt,
            stateOnReturn: equipmentItems.length === 1 ? data.stateOnReturn?.trim() || undefined : t.stateOnReturn,
            divergenceNotes: equipmentItems.length === 1 ? data.divergenceNotes?.trim() || undefined : t.divergenceNotes,
            returnAttachments: equipmentItems.length === 1 ? data.returnAttachments : t.returnAttachments,
            updatedAt,
            updatedBy: normalizeWarehouseActor(actor) ?? t.updatedBy,
          }
        : t,
    ),
    equipments: wh.equipments.map(equipment => equipment.id === equipmentId
      ? {
          ...equipment,
          status: nextStatus,
          updatedAt,
          updatedBy: normalizeWarehouseActor(actor) ?? equipment.updatedBy,
          archivedAt: nextStatus === 'arquivado' ? updatedAt : equipment.archivedAt,
        }
      : equipment),
  });
}

/** Compatibilidade com chamadas antigas de devolução de termo unitário. */
export function returnCustodyTerm(
  project: Project,
  termId: string,
  data: CustodyEquipmentReturnInput,
  actor?: WarehouseActorInput,
): Project {
  const term = ensureWarehouse(project).warehouse!.custodyTerms.find(current => current.id === termId);
  if (!term) throw new Error('Termo de cautela não encontrado.');
  const [item] = custodyTermEquipmentItems(term);
  return returnCustodyEquipment(project, termId, item.equipmentId, data, actor);
}

export function updateCustodyTerm(project: Project, id: string, patch: Partial<CustodyTerm>): Project {
  const p = ensureWarehouse(project);
  const wh = p.warehouse!;
  return setWh(p, { custodyTerms: wh.custodyTerms.map(t => (t.id === id ? { ...t, ...patch } : t)) });
}

// ============== LOCAIS / CONFIG ITENS ==============

export function addLocation(project: Project, name: string, notes?: string): Project {
  const p = ensureWarehouse(project);
  const wh = p.warehouse!;
  const loc: WarehouseLocation = { id: uid(), name: name.trim(), notes };
  return setWh(p, { locations: [...wh.locations, loc] });
}

export function removeLocation(project: Project, id: string): Project {
  const p = ensureWarehouse(project);
  const wh = p.warehouse!;
  return setWh(p, { locations: wh.locations.filter(l => l.id !== id) });
}

export function upsertItemConfig(project: Project, cfg: WarehouseItemConfig): Project {
  const p = ensureWarehouse(project);
  const wh = p.warehouse!;
  const items = wh.items.some(i => i.key === cfg.key)
    ? wh.items.map(i => (i.key === cfg.key ? { ...i, ...cfg } : i))
    : [...wh.items, cfg];
  return setWh(p, { items });
}

/** Compatibilidade: a antiga exclusão agora apenas arquiva o material. */
export function removeWarehouseItem(project: Project, itemKey: string): Project {
  const p = ensureWarehouse(project);
  const wh = p.warehouse!;
  return setWh(p, {
    items: wh.items.map(item => item.key === itemKey
      ? { ...item, archivedAt: nowISO(), archivedReason: 'manual_archive' as const }
      : item),
  });
}

export function removeMovement(project: Project, movementId: string): Project {
  const p = ensureWarehouse(project);
  const wh = p.warehouse!;
  const movement = wh.movements.find(current => current.id === movementId);
  if (!movement) return p;

  const movements = wh.movements
    .filter(current => current.id !== movementId && current.reversesId !== movementId)
    .map(current => current.reversedById === movementId ? { ...current, reversedById: undefined } : current);

  const items = wh.items.map(item => {
    if (item.key !== movement.itemKey || movement.type !== 'entrada') return item;
    return {
      ...item,
      purchasedQuantity: trunc2(Math.max(0, (item.purchasedQuantity ?? 0) - movement.quantity)),
    };
  });

  return setWh(p, { movements, items });
}

function normalizeEquipmentGroups(groups: WarehouseEquipmentGroup[], equipments: Equipment[]): WarehouseEquipmentGroup[] {
  const validIds = new Set(equipments.map(equipment => equipment.id));
  const usedEquipmentIds = new Set<string>();
  let changed = false;
  const normalized = groups.flatMap(group => {
    const equipmentIds = [...new Set(group.equipmentIds.filter(id => validIds.has(id) && !usedEquipmentIds.has(id)))];
    equipmentIds.forEach(id => usedEquipmentIds.add(id));
    if (!group.id || !group.name.trim() || !equipmentIds.length) {
      changed = true;
      return [];
    }
    const sameIds = equipmentIds.length === group.equipmentIds.length
      && equipmentIds.every((id, index) => id === group.equipmentIds[index]);
    if (sameIds && group.name === group.name.trim()) return [group];
    changed = true;
    return [{ ...group, name: group.name.trim(), equipmentIds }];
  });
  // Preserva a identidade do array quando nada muda: `ensureWarehouse` depende
  // disso para ser idempotente e não disparar atualizações de estado em laço.
  return changed ? normalized : groups;
}


function validateEquipmentGroupMembers(wh: WarehouseState, equipmentIds: string[], ignoredGroupId?: string) {
  const uniqueIds = [...new Set(equipmentIds)];
  if (uniqueIds.length < 2) throw new Error('Selecione ao menos dois patrimônios para formar um grupo.');
  const knownIds = new Set(wh.equipments.map(equipment => equipment.id));
  if (uniqueIds.some(id => !knownIds.has(id))) throw new Error('Um dos patrimônios selecionados não existe mais nesta obra.');
  const assignedIds = new Set((wh.equipmentGroups ?? [])
    .filter(group => group.id !== ignoredGroupId)
    .flatMap(group => group.equipmentIds));
  if (uniqueIds.some(id => assignedIds.has(id))) throw new Error('Um dos patrimônios selecionados já pertence a outro grupo.');
  return uniqueIds;
}

export function createEquipmentGroup(project: Project, data: { name: string; equipmentIds: string[] }, actor?: WarehouseActorInput): Project {
  const p = ensureWarehouse(project);
  const wh = p.warehouse!;
  const name = data.name.trim();
  if (!name) throw new Error('Informe o nome do grupo.');
  const equipmentIds = validateEquipmentGroupMembers(wh, data.equipmentIds);
  const createdAt = nowISO();
  const group: WarehouseEquipmentGroup = { id: uid(), name, equipmentIds, createdAt, createdBy: normalizeWarehouseActor(actor) };
  return setWh(p, { equipmentGroups: [...wh.equipmentGroups, group] });
}

export function updateEquipmentGroup(project: Project, groupId: string, data: { name: string; equipmentIds: string[] }, actor?: WarehouseActorInput): Project {
  const p = ensureWarehouse(project);
  const wh = p.warehouse!;
  const group = wh.equipmentGroups.find(entry => entry.id === groupId);
  if (!group) throw new Error('Grupo de patrimônios não encontrado.');
  const name = data.name.trim();
  if (!name) throw new Error('Informe o nome do grupo.');
  const equipmentIds = validateEquipmentGroupMembers(wh, data.equipmentIds, groupId);
  return setWh(p, {
    equipmentGroups: wh.equipmentGroups.map(entry => entry.id === groupId
      ? { ...entry, name, equipmentIds, updatedAt: nowISO(), updatedBy: normalizeWarehouseActor(actor) ?? entry.updatedBy }
      : entry),
  });
}

export function deleteEquipmentGroup(project: Project, groupId: string): Project {
  const p = ensureWarehouse(project);
  const wh = p.warehouse!;
  return setWh(p, { equipmentGroups: wh.equipmentGroups.filter(group => group.id !== groupId) });
}

/** Exclui uma retirada inteira e os movimentos/espelho no Diário de Obra que ela gerou. */
export function hardDeleteRequisition(project: Project, requisitionId: string, actor?: WarehouseActorInput): Project {
  const p = ensureWarehouse(project);
  const wh = p.warehouse!;
  const requisition = wh.requisitions.find(entry => entry.id === requisitionId);
  if (!requisition) return p;
  const movementIds = new Set(requisition.items.map(item => item.movementId).filter((id): id is string => !!id));
  const movements = wh.movements.filter(movement => !movementIds.has(movement.id) && movement.requisitionId !== requisitionId);
  let dailyReports = p.dailyReports;
  if (requisition.publishedToDailyReportId) {
    const block = requisitionDailyReportBlock(requisition);
    dailyReports = (p.dailyReports ?? []).flatMap(report => {
      if (report.id !== requisition.publishedToDailyReportId) return [report];
      const observations = (report.observations ?? '').replace(block, '').replace(/^\n+|\n+$/g, '').replace(/\n{3,}/g, '\n\n');
      return observations ? [{ ...report, observations, updatedAt: nowISO() }] : [];
    });
  }
  const next = setWh({ ...p, dailyReports }, { requisitions: wh.requisitions.filter(entry => entry.id !== requisitionId), movements });
  const auditActor = normalizeWarehouseActor(actor);
  return logToProject(next, {
    entityType: 'warehouse_requisition',
    entityId: requisitionId,
    action: 'deleted',
    title: `Retirada ${requisition.number} excluída pelo Proprietário`,
    description: 'Exclusão administrativa explícita da retirada e dos movimentos vinculados.',
    before: { requisition, movements: wh.movements.filter(movement => movement.requisitionId === requisitionId) },
    userId: auditActor?.userId,
    userName: auditActor?.userName,
    userEmail: auditActor?.userEmail,
    metadata: {
      operation: 'requisition_hard_delete',
      requisitionNumber: requisition.number,
      affectedMovementIds: wh.movements.filter(movement => movement.requisitionId === requisitionId).map(movement => movement.id),
    },
  });
}

/** Exclui uma cautela e restaura o estado dos equipamentos ainda em uso por ela. */
export function hardDeleteCustodyTerm(project: Project, termId: string): Project {
  const p = ensureWarehouse(project);
  const wh = p.warehouse!;
  const term = wh.custodyTerms.find(entry => entry.id === termId);
  if (!term) return p;
  const openIds = new Set(custodyTermEquipmentItems(term).filter(item => item.status === 'em_uso').map(item => item.equipmentId));
  return setWh(p, {
    custodyTerms: wh.custodyTerms.filter(entry => entry.id !== termId),
    equipments: wh.equipments.map(equipment => openIds.has(equipment.id) && equipment.status === 'em_uso'
      ? { ...equipment, status: 'disponivel' as const, updatedAt: nowISO() }
      : equipment),
  });
}

/** Materiais com movimentos ou vínculos permanecem rastreáveis: corrija a origem antes de excluí-los. */
export function hardDeleteWarehouseItem(project: Project, itemKey: string): Project {
  const p = ensureWarehouse(project);
  const wh = p.warehouse!;
  const hasReferences = wh.movements.some(movement => movement.itemKey === itemKey)
    || wh.requisitions.some(requisition => requisition.items.some(item => item.itemKey === itemKey))
    || (wh.fiscalNotes ?? []).some(note => note.items?.some(item => item.itemKey === itemKey))
    || (wh.inventorySessions ?? []).some(session => session.lines.some(line => line.itemKey === itemKey));
  if (hasReferences) throw new Error('Este material possui histórico. Corrija ou exclua o registro de origem antes de removê-lo.');
  return setWh(p, { items: wh.items.filter(item => item.key !== itemKey) });
}

// ============== CONSOLIDADO POR ITEM ==============

export interface WarehouseRow {
  key: string;
  code?: string;
  description: string;
  unit: string;
  manualItem?: boolean;
  supplierId?: string;
  supplierName?: string;
  unitPrice?: number;
  purchaseGroupId?: string;
  unplannedReason?: string;
  planned: number;
  purchased: number;
  received: number;
  returned: number;
  withdrawn: number;
  losses: number;
  adjustments: number;
  balance: number;
  minStock?: number;
  locationId?: string;
  lastMovementDate?: string;
  underMin: boolean;
  archived?: boolean;
  projectLinks: WarehouseProjectMaterialLink[];
  linkStatus: 'linked' | 'pending' | 'unplanned';
  averageUnitCost?: number;
  inventoryValue?: number;
  consumedCost: number;
  valuationIncomplete: boolean;
}

export interface WarehouseRowsOptions {
  materialOnly?: boolean;
  confirmedOnly?: boolean;
  includeManual?: boolean;
  includeArchived?: boolean;
  /** Operational indicators do not interpret unloaded planning as zero. */
  includePlanning?: boolean;
  /** Balances/minima do not need inventory valuation. Full consumers keep it. */
  includeValuation?: boolean;
}

export function createManualWarehouseItem(
  project: Project,
  input: { code?: string; description: string; unit: string; minStock?: number },
): Project {
  const description = input.description.trim();
  const unit = input.unit.trim();
  if (!description || !unit) return project;
  return upsertItemConfig(project, {
    key: `warehouse-manual|${uid()}`,
    code: input.code?.trim() || undefined,
    description,
    unit,
    manualItem: true,
    minStock: input.minStock,
  });
}

function mapWarehouseRows(project: Project) {
  const rows = computeWarehouseRows(project, { materialOnly: true, confirmedOnly: true, includeManual: true });
  const rowsByKey = new Map(rows.map(row => [row.key, row] as const));
  const itemKeyByLookup = new Map<string, string[]>();
  const pushCandidate = (map: Map<string, string[]>, key: string, itemKey: string) => {
    const list = map.get(key) ?? [];
    if (!list.includes(itemKey)) map.set(key, [...list, itemKey]);
  };
  for (const row of rows) {
    pushCandidate(itemKeyByLookup, fiscalItemLookup({ description: row.description, unit: row.unit }), row.key);
  }
  return { rows, rowsByKey, itemKeyByLookup };
}

export function linkFiscalNoteItemsToMaterials(
  project: Project,
  items: WarehouseFiscalNoteItem[],
): { project: Project; items: WarehouseFiscalNoteItem[] } {
  let p = ensureWarehouse(project);
  const wh = p.warehouse!;
  const { rowsByKey, itemKeyByLookup } = mapWarehouseRows(p);
  const itemsConfig = [...wh.items];
  let changed = false;

  const linkedItems = items.map(item => {
    const description = item.description.trim();
    const unit = fiscalItemStockUnit(item);
    const productCode = item.productCode?.trim() || undefined;
    const lookup = fiscalItemLookup({ description, unit });
    const candidates = itemKeyByLookup.get(lookup) ?? [];
    if (candidates.length > 1) throw new Error(`Há mais de um material com a descrição e unidade de ${description}. Confira o cadastro antes de lançar.`);
    const itemKey = candidates[0];

    if (!itemKey && description) {
      const newItemKey = `warehouse-nf|${uid()}`;
      itemsConfig.push({
        key: newItemKey,
        code: productCode,
        description,
        unit,
        manualItem: true,
        plannedQuantity: 0,
        purchasedQuantity: 0,
        unitPrice: Number(item.unitPrice || 0) || undefined,
        purchaseGroupId: item.purchaseGroupId,
      });
      rowsByKey.set(newItemKey, {
        key: newItemKey,
        code: productCode,
        description,
        unit,
        manualItem: true,
        unitPrice: Number(item.unitPrice || 0) || undefined,
        planned: 0,
        purchased: 0,
        received: 0,
        returned: 0,
        withdrawn: 0,
        losses: 0,
        adjustments: 0,
        balance: 0,
        underMin: false,
        projectLinks: [],
        linkStatus: 'pending',
        consumedCost: 0,
        valuationIncomplete: false,
      });
      itemKeyByLookup.set(lookup, [...(itemKeyByLookup.get(lookup) ?? []), newItemKey]);
      changed = true;
      return {
        ...item,
        productCode,
        itemKey: newItemKey,
        stockUnit: unit,
        linkStatus: 'vinculado' as FiscalItemLinkStatus,
      };
    }

    if (!itemKey) {
      return { ...item, productCode, stockUnit: unit, linkStatus: item.linkStatus ?? 'pendente' };
    }

    return {
      ...item,
      productCode,
      itemKey,
      stockUnit: unit,
      linkStatus: (item.linkStatus === 'vinculado' ? 'vinculado' : 'auto') as FiscalItemLinkStatus,
    };
  });

  if (changed) p = setWh(p, { items: itemsConfig });
  return { project: p, items: linkedItems };
}

export function computeWarehouseRows(project: Project, opts: WarehouseRowsOptions = {}): WarehouseRow[] {
  const p = ensureWarehouse(project);
  const wh = p.warehouse!;
  const map = new Map<string, WarehouseRow>();
  const archivedKeys = new Set(wh.items.filter(item => item.archivedAt).map(item => item.key));
  const projectMaterials = new Map((opts.includePlanning === false ? [] : suggestMaterialsFromProject(project))
    .map(item => [item.key, item] as const));
  // Call-local grouping preserves fresh values after every confirmed change.
  const valuationMovements = new Map<string, WarehouseMovement[]>();
  if (opts.includeValuation !== false) {
    for (const movement of wh.movements) {
      if (movement.reversedById || movement.type === 'estorno') continue;
      const group = valuationMovements.get(movement.itemKey) ?? [];
      group.push(movement);
      valuationMovements.set(movement.itemKey, group);
    }
  }
  const linksByWarehouseItem = new Map<string, WarehouseProjectMaterialLink[]>();
  for (const link of wh.materialLinks ?? []) {
    const list = linksByWarehouseItem.get(link.warehouseItemKey) ?? [];
    list.push(link);
    linksByWarehouseItem.set(link.warehouseItemKey, list);
  }
  // O Almoxarifado não nasce mais de pedidos confirmados na Lista de Material.
  // Itens entram aqui por cadastro avulso, nota fiscal aprovada ou movimentação física.
  // aplicar config por item
  const configByKey = new Map(wh.items.map(cfg => [cfg.key, cfg] as const));
  for (const cfg of wh.items) {
    if (cfg.archivedAt && !opts.includeArchived) continue;
    let r = map.get(cfg.key);
    let createdManualRow = false;
    if (!r && cfg.manualItem && opts.includeManual !== false) {
      r = {
        key: cfg.key,
        code: cfg.code,
        description: cfg.description,
        unit: cfg.unit,
        manualItem: true,
        supplierId: cfg.supplierId,
        unitPrice: cfg.unitPrice,
        planned: cfg.plannedQuantity ?? 0,
        purchased: cfg.purchasedQuantity ?? 0,
        received: 0,
        returned: 0,
        withdrawn: 0,
        losses: 0,
        adjustments: 0,
        balance: 0,
        underMin: false,
        projectLinks: [],
        linkStatus: cfg.unplannedReason ? 'unplanned' : 'pending',
        consumedCost: 0,
        valuationIncomplete: false,
      };
      map.set(cfg.key, r);
      createdManualRow = true;
    }
    if (r) {
      r.manualItem = cfg.manualItem;
      r.supplierId = cfg.supplierId ?? r.supplierId;
      r.unitPrice = cfg.unitPrice ?? r.unitPrice;
      r.purchaseGroupId = cfg.purchaseGroupId;
      r.unplannedReason = cfg.unplannedReason;
      r.minStock = cfg.minStock;
      r.locationId = cfg.defaultLocationId;
      if (!createdManualRow && cfg.purchasedQuantity) {
        r.purchased = trunc2(r.purchased + cfg.purchasedQuantity);
      }
    }
  }
  // aplicar movimentos
  for (const m of wh.movements) {
    if (archivedKeys.has(m.itemKey) && !opts.includeArchived) continue;
    let r = map.get(m.itemKey);
    if (!r) {
      const cfg = configByKey.get(m.itemKey);
      if (opts.confirmedOnly && !cfg?.manualItem) continue;
      r = {
        key: m.itemKey,
        code: m.itemCode,
        description: m.itemDescription,
        unit: m.itemUnit,
        manualItem: cfg?.manualItem,
        supplierId: m.supplierId ?? cfg?.supplierId,
        unitPrice: m.unitPrice ?? cfg?.unitPrice,
        planned: 0,
        purchased: 0,
        received: 0,
        returned: 0,
        withdrawn: 0,
        losses: 0,
        adjustments: 0,
        balance: 0,
        underMin: false,
        projectLinks: [],
        linkStatus: cfg?.unplannedReason ? 'unplanned' : 'pending',
        consumedCost: 0,
        valuationIncomplete: false,
      };
      map.set(m.itemKey, r);
    }
    if (m.supplierId) r.supplierId = m.supplierId;
    if (m.unitPrice != null) r.unitPrice = m.unitPrice;
    if (m.reversedById) continue;
    const sign = movementSign(m);
    const q = m.quantity * sign;
    if (m.type === 'entrada' || m.type === 'transferencia_entrada') r.received = trunc2(r.received + m.quantity);
    if (m.type === 'devolucao') r.returned = trunc2(r.returned + m.quantity);
    if (m.type === 'retirada') r.withdrawn = trunc2(r.withdrawn + m.quantity);
    if (m.type === 'perda' || m.type === 'transferencia_saida') r.losses = trunc2(r.losses + m.quantity);
    if (m.type === 'ajuste_positivo' || m.type === 'ajuste_negativo') r.adjustments = trunc2(r.adjustments + (m.type === 'ajuste_positivo' ? m.quantity : -m.quantity));
    r.balance = trunc2(r.balance + q);
    if (!r.lastMovementDate || m.date > r.lastMovementDate) r.lastMovementDate = m.date;
  }
  for (const r of map.values()) {
    const config = configByKey.get(r.key);
    const links = linksByWarehouseItem.get(r.key) ?? [];
    r.projectLinks = links;
    r.planned = trunc2(links.reduce((total, link) => {
      const projectMaterial = projectMaterials.get(link.projectMaterialKey);
      return total + Number(projectMaterial?.quantity ?? 0) * Number(link.conversionFactor || 1);
    }, config?.plannedQuantity ?? 0));
    r.linkStatus = links.length ? 'linked' : config?.unplannedReason ? 'unplanned' : 'pending';
    r.archived = !!config?.archivedAt;
    if (opts.includeValuation !== false) {
      const valuation = valueWarehouseMovements(valuationMovements.get(r.key) ?? []);
      r.averageUnitCost = valuation.averageUnitCost;
      r.inventoryValue = valuation.incomplete ? undefined : valuation.inventoryValue;
      r.consumedCost = valuation.consumedCost;
      r.valuationIncomplete = valuation.incomplete;
    }
    r.underMin = r.minStock != null && r.balance < r.minStock;
  }
  return Array.from(map.values()).sort((a, b) => a.description.localeCompare(b.description, 'pt-BR'));
}

// ============== PAINEL ==============

export interface WarehousePanelSummary {
  totalPlanned: number;
  totalPurchased: number;
  totalReceived: number;
  totalWithdrawn: number;
  totalLosses: number;
  totalBalance: number;
  totalToPurchase: number;
  underMinCount: number;
  openCustodyCount: number;
  overdueCustodyCount: number;
  divergenceCount: number;
  invoiceTotal: number;
  invoiceOpen: number;
  invoiceOverdue: number;
  invoicePaid: number;
  invoiceOpenCount: number;
  invoiceOverdueCount: number;
}

export interface WarehouseMonthlyCostRow {
  monthKey: string;
  monthLabel: string;
  total: number;
  paid: number;
  open: number;
  overdue: number;
  invoiceCount: number;
  noteCount: number;
  fallbackCount: number;
  entries: WarehouseMonthlyCostEntry[];
}

export interface WarehouseMonthlyCostEntry {
  noteId: string;
  invoiceId: string;
  monthKey: string;
  referenceDate?: string;
  supplierName?: string;
  supplierCnpj?: string;
  invoiceNumber?: string;
  fiscalNoteNumber?: string;
  amount: number;
  status: 'aberta' | 'paga';
  fallbackFromIssueDate: boolean;
}

export function panelSummary(project: Project, rows = computeWarehouseRows(project, { materialOnly: true, confirmedOnly: true, includeManual: true })): WarehousePanelSummary {
  const wh = (ensureWarehouse(project).warehouse)!;
  let totalPlanned = 0, totalPurchased = 0, totalReceived = 0, totalWithdrawn = 0, totalLosses = 0, totalBalance = 0, totalToPurchase = 0;
  let underMin = 0, divergence = 0;
  for (const r of rows) {
    totalPlanned += r.planned;
    totalPurchased += r.purchased;
    totalReceived += r.received;
    totalWithdrawn += r.withdrawn;
    totalLosses += r.losses;
    totalBalance += r.balance;
    const toBuy = Math.max(0, r.planned - r.purchased);
    totalToPurchase += toBuy;
    if (r.underMin) underMin += 1;
    if (r.planned > 0 && Math.abs(r.planned - r.withdrawn) / r.planned > 0.1) divergence += 1;
  }
  const today = todayISO();
  const open = wh.custodyTerms.filter(isCustodyTermOpen).length;
  const overdue = wh.custodyTerms.filter(t => isCustodyTermOpen(t) && t.dueDate && t.dueDate < today).length;
  let invoiceTotal = 0, invoiceOpen = 0, invoiceOverdue = 0, invoicePaid = 0, invoiceOpenCount = 0, invoiceOverdueCount = 0;
  for (const note of wh.fiscalNotes ?? []) {
    if (note.status !== 'aprovada') continue;
    const invoices = note.invoices?.length
      ? note.invoices
      : [{ id: note.id, amount: Number(note.totalAmount || 0), dueDate: note.issueDate, status: 'aberta' as const }];
    for (const invoice of invoices) {
      if (invoice.status === 'cancelada') continue;
      const amount = Number(invoice.amount || 0);
      invoiceTotal += amount;
      if (invoice.status === 'paga') {
        invoicePaid += amount;
        continue;
      }
      const isOverdue = invoice.status === 'vencida' || (!!invoice.dueDate && invoice.dueDate < today);
      invoiceOpen += amount;
      invoiceOpenCount += 1;
      if (isOverdue) {
        invoiceOverdue += amount;
        invoiceOverdueCount += 1;
      }
    }
  }
  return {
    totalPlanned: trunc2(totalPlanned),
    totalPurchased: trunc2(totalPurchased),
    totalReceived: trunc2(totalReceived),
    totalWithdrawn: trunc2(totalWithdrawn),
    totalLosses: trunc2(totalLosses),
    totalBalance: trunc2(totalBalance),
    totalToPurchase: trunc2(totalToPurchase),
    underMinCount: underMin,
    openCustodyCount: open,
    overdueCustodyCount: overdue,
    divergenceCount: divergence,
    invoiceTotal: trunc2(invoiceTotal),
    invoiceOpen: trunc2(invoiceOpen),
    invoiceOverdue: trunc2(invoiceOverdue),
    invoicePaid: trunc2(invoicePaid),
    invoiceOpenCount,
    invoiceOverdueCount,
  };
}

function monthLabelBR(monthKey: string): string {
  const [year, month] = monthKey.split('-');
  const date = new Date(Number(year), Number(month) - 1, 1);
  return date.toLocaleDateString('pt-BR', { month: 'short', year: '2-digit' }).replace('.', '');
}

function invoiceReferenceDate(note: WarehouseFiscalNote, invoice?: FiscalInvoiceEntry): string | undefined {
  return invoice?.dueDate || note.issueDate || note.createdAt?.slice(0, 10);
}

export function computeWarehouseMonthlyCosts(project: Project): WarehouseMonthlyCostRow[] {
  const wh = ensureWarehouse(project).warehouse!;
  const today = todayISO();
  const rows = new Map<string, WarehouseMonthlyCostRow>();

  const getRow = (date: string) => {
    const monthKey = date.slice(0, 7);
    let row = rows.get(monthKey);
    if (!row) {
      row = {
        monthKey,
        monthLabel: monthLabelBR(monthKey),
        total: 0,
        paid: 0,
        open: 0,
        overdue: 0,
        invoiceCount: 0,
        noteCount: 0,
        fallbackCount: 0,
        entries: [],
      };
      rows.set(monthKey, row);
    }
    return row;
  };

  for (const note of wh.fiscalNotes ?? []) {
    if (note.status !== 'aprovada') continue;
    const invoices = note.invoices?.filter(invoice => invoice.status !== 'cancelada') ?? [];
    if (invoices.length === 0) {
      const date = invoiceReferenceDate(note);
      if (!date) continue;
      const row = getRow(date);
      const amount = Number(note.totalAmount || 0);
      row.total += amount;
      row.open += amount;
      row.noteCount += 1;
      row.fallbackCount += 1;
      row.entries.push({
        noteId: note.id,
        invoiceId: note.id,
        monthKey: row.monthKey,
        referenceDate: date,
        supplierName: note.supplierName,
        supplierCnpj: note.supplierCnpj,
        invoiceNumber: note.invoiceNumber,
        fiscalNoteNumber: note.invoiceNumber,
        amount: trunc2(amount),
        status: 'aberta',
        fallbackFromIssueDate: true,
      });
      if (date < today) row.overdue += amount;
      continue;
    }

    const countedNoteMonths = new Set<string>();
    for (const invoice of invoices) {
      const date = invoiceReferenceDate(note, invoice);
      if (!date) continue;
      const row = getRow(date);
      const amount = Number(invoice.amount || 0);
      const isPaid = invoice.status === 'paga';
      const isOverdue = invoice.status === 'vencida' || (!isPaid && date < today);
      row.total += amount;
      row.invoiceCount += 1;
      countedNoteMonths.add(row.monthKey);
      if (isPaid) row.paid += amount;
      else row.open += amount;
      if (isOverdue) row.overdue += amount;
      row.entries.push({
        noteId: note.id,
        invoiceId: invoice.id,
        monthKey: row.monthKey,
        referenceDate: date,
        supplierName: note.supplierName,
        supplierCnpj: note.supplierCnpj,
        invoiceNumber: invoice.number || note.invoiceNumber,
        fiscalNoteNumber: note.invoiceNumber,
        amount: trunc2(amount),
        status: isPaid ? 'paga' : 'aberta',
        fallbackFromIssueDate: !invoice.dueDate,
      });
    }
    for (const monthKey of countedNoteMonths) {
      rows.get(monthKey)!.noteCount += 1;
    }
  }

  return Array.from(rows.values())
    .map(row => ({
      ...row,
      total: trunc2(row.total),
      paid: trunc2(row.paid),
      open: trunc2(row.open),
      overdue: trunc2(row.overdue),
      entries: row.entries.sort((a, b) =>
        (a.referenceDate ?? '').localeCompare(b.referenceDate ?? '') ||
        (a.supplierName ?? '').localeCompare(b.supplierName ?? '', 'pt-BR')
      ),
    }))
    .sort((a, b) => (a.monthKey < b.monthKey ? 1 : -1));
}

// ============== CONSUMO POR CAPITULO ==============

export interface WarehouseUsageItem {
  key: string;
  description: string;
  unit: string;
  quantity: number;
  consumedCost: number;
  costIncomplete: boolean;
}

export interface WarehouseUsageByChapterRow {
  phaseId: string;
  chapter: string;
  taskCount: number;
  movementCount: number;
  itemCount: number;
  consumedCost: number;
  costIncomplete: boolean;
  lastMovementDate?: string;
  items: WarehouseUsageItem[];
}

export interface WarehouseUsageByChapterResult {
  rows: WarehouseUsageByChapterRow[];
  unlinkedMovementCount: number;
  totalConsumedCost: number;
  incompleteMovementCount: number;
}

function buildTaskIndex(project: Project): Map<string, { task: Task; phaseId: string; phaseName: string }> {
  const map = new Map<string, { task: Task; phaseId: string; phaseName: string }>();
  for (const phase of project.phases ?? []) {
    for (const task of phase.tasks ?? []) {
      map.set(task.id, { task, phaseId: phase.id, phaseName: phase.name });
    }
  }
  return map;
}

function resolveRootPhaseId(project: Project, phaseId: string): string {
  const byId = new Map((project.phases ?? []).map(phase => [phase.id, phase]));
  let current = byId.get(phaseId);
  while (current?.parentId && byId.has(current.parentId)) {
    current = byId.get(current.parentId);
  }
  return current?.id ?? phaseId;
}

const CONSUMPTION_TYPES = new Set<WarehouseMovementType>(['retirada', 'perda', 'transferencia_saida']);

export function computeWarehouseUsageByChapter(project: Project): WarehouseUsageByChapterResult {
  const p = ensureWarehouse(project);
  const wh = p.warehouse!;
  const taskIndex = buildTaskIndex(p);
  const numbering = getChapterNumbering(p);
  const phaseById = new Map((p.phases ?? []).map(phase => [phase.id, phase]));
  const byChapter = new Map<string, WarehouseUsageByChapterRow & { taskIds: Set<string>; itemKeys: Set<string> }>();
  let unlinkedMovementCount = 0;
  let incompleteMovementCount = 0;

  for (const movement of wh.movements) {
    if (movement.reversedById || !CONSUMPTION_TYPES.has(movement.type)) continue;
    let phaseId = movement.chapterId;
    let phaseName: string | undefined;
    const taskId = movement.taskId;

    if (phaseId) {
      const phase = phaseById.get(phaseId);
      phaseName = phase?.name;
    } else if (movement.taskId) {
      const meta = taskIndex.get(movement.taskId);
      if (meta) {
        phaseId = resolveRootPhaseId(p, meta.phaseId);
        phaseName = phaseById.get(phaseId)?.name ?? meta.phaseName;
      }
    }

    if (!phaseId || !phaseName) {
      unlinkedMovementCount += 1;
      continue;
    }

    const chapterNumber = numbering.get(phaseId) || '';
    const chapter = `${chapterNumber ? `${chapterNumber} - ` : ''}${phaseName}`;
    let row = byChapter.get(phaseId);
    if (!row) {
      row = {
        phaseId,
        chapter,
        taskCount: 0,
        movementCount: 0,
        itemCount: 0,
        consumedCost: 0,
        costIncomplete: false,
        items: [],
        taskIds: new Set<string>(),
        itemKeys: new Set<string>(),
      };
      byChapter.set(phaseId, row);
    }

    row.movementCount += 1;
    const movementUnitCost = movement.costSnapshot ?? movement.unitPrice;
    const movementCostIncomplete = movementUnitCost == null || !Number.isFinite(movementUnitCost);
    const movementCost = movementCostIncomplete ? 0 : movement.quantity * movementUnitCost;
    row.consumedCost = trunc2(row.consumedCost + movementCost);
    row.costIncomplete ||= movementCostIncomplete;
    if (movementCostIncomplete) incompleteMovementCount += 1;
    if (taskId) row.taskIds.add(taskId);
    row.itemKeys.add(movement.itemKey);
    if (!row.lastMovementDate || movement.date > row.lastMovementDate) {
      row.lastMovementDate = movement.date;
    }

    const item = row.items.find(current => current.key === movement.itemKey);
    if (item) {
      item.quantity = trunc2(item.quantity + movement.quantity);
      item.consumedCost = trunc2(item.consumedCost + movementCost);
      item.costIncomplete ||= movementCostIncomplete;
    } else {
      row.items.push({
        key: movement.itemKey,
        description: movement.itemDescription,
        unit: movement.itemUnit,
        quantity: trunc2(movement.quantity),
        consumedCost: trunc2(movementCost),
        costIncomplete: movementCostIncomplete,
      });
    }
  }

  const rows = Array.from(byChapter.values()).map(row => ({
    phaseId: row.phaseId,
    chapter: row.chapter,
    taskCount: row.taskIds.size,
    movementCount: row.movementCount,
    itemCount: row.itemKeys.size,
    consumedCost: row.consumedCost,
    costIncomplete: row.costIncomplete,
    lastMovementDate: row.lastMovementDate,
    items: row.items.sort((a, b) => b.quantity - a.quantity).slice(0, 4),
  }));

  rows.sort((a, b) => a.chapter.localeCompare(b.chapter, 'pt-BR', { numeric: true }));
  return {
    rows,
    unlinkedMovementCount,
    totalConsumedCost: trunc2(rows.reduce((sum, row) => sum + row.consumedCost, 0)),
    incompleteMovementCount,
  };
}

// ============== HELPERS ==============

export { linkKeyOf };

export function readFileAsDataURL(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = reject;
    r.readAsDataURL(file);
  });
}

export function upsertFiscalNote(
  project: Project,
  note: WarehouseFiscalNote,
  actor?: WarehouseActorInput,
  markAsUpdate = false,
): Project {
  const p = ensureWarehouse(project);
  const wh = p.warehouse!;
  const fiscalNotes = wh.fiscalNotes ?? [];
  const exists = fiscalNotes.some(n => n.id === note.id);
  const auditActor = normalizeWarehouseActor(actor);
  const updatedAt = nowISO();
  const nextNotes = exists
    ? fiscalNotes.map(n => (n.id === note.id ? {
        ...note,
        createdBy: n.createdBy ?? note.createdBy,
        updatedAt,
        updatedBy: markAsUpdate ? (auditActor ?? n.updatedBy) : n.updatedBy,
      } : n))
    : [{ ...note, createdBy: note.createdBy ?? auditActor, updatedAt: note.updatedAt || updatedAt }, ...fiscalNotes];
  return setWh(p, { fiscalNotes: nextNotes });
}

export function deleteFiscalNote(project: Project, noteId: string): Project {
  const p = ensureWarehouse(project);
  const wh = p.warehouse!;
  const note = (wh.fiscalNotes ?? []).find(n => n.id === noteId);
  if (!note) return p;

  const removedQuantities = new Map<string, number>();
  const removedMovementIds = new Set<string>();
  const invoiceNumber = note.invoiceNumber?.trim();

  for (const movement of wh.movements) {
    const linkedById = movement.fiscalNoteId === noteId;
    const linkedLegacy =
      !movement.fiscalNoteId &&
      note.status === 'aprovada' &&
      movement.type === 'entrada' &&
      !!invoiceNumber &&
      movement.invoiceNumber?.trim() === invoiceNumber;

    if (!linkedById && !linkedLegacy) continue;
    removedMovementIds.add(movement.id);
    removedQuantities.set(
      movement.itemKey,
      trunc2((removedQuantities.get(movement.itemKey) ?? 0) + movement.quantity),
    );
  }

  if (note.status === 'aprovada') {
    for (const item of note.items ?? []) {
      if (!item.itemKey || removedQuantities.has(item.itemKey)) continue;
      removedQuantities.set(item.itemKey, trunc2(Number(item.quantity || 0)));
    }
  }

  const remainingNotes = (wh.fiscalNotes ?? []).filter(n => n.id !== noteId);
  const remainingMovements = wh.movements.filter(m => !removedMovementIds.has(m.id));
  const referencedItemKeys = new Set<string>();
  for (const movement of remainingMovements) referencedItemKeys.add(movement.itemKey);
  for (const requisition of wh.requisitions) {
    for (const item of requisition.items) referencedItemKeys.add(item.itemKey);
  }
  for (const remainingNote of remainingNotes) {
    if (remainingNote.status !== 'aprovada') continue;
    for (const item of remainingNote.items ?? []) {
      if (item.itemKey) referencedItemKeys.add(item.itemKey);
    }
  }

  const items = wh.items
    .map(cfg => {
      const removed = removedQuantities.get(cfg.key) ?? 0;
      if (removed <= 0) return cfg;
      return {
        ...cfg,
        purchasedQuantity: trunc2(Math.max(0, (cfg.purchasedQuantity ?? 0) - removed)),
      };
    })
    .filter(cfg => {
      const purchased = cfg.purchasedQuantity ?? 0;
      const planned = cfg.plannedQuantity ?? 0;
      return !(cfg.key.startsWith('warehouse-nf|') && purchased <= 0 && planned <= 0 && !referencedItemKeys.has(cfg.key));
    });

  return setWh(p, { fiscalNotes: remainingNotes, movements: remainingMovements, items });
}

/** Exclusão física administrativa de um equipamento e de suas cautelas. */
export function hardDeleteEquipment(project: Project, id: string): Project {
  const p = ensureWarehouse(project);
  const wh = p.warehouse!;
  if (!wh.equipments.some(equipment => equipment.id === id)) return p;
  const custodyTerms = wh.custodyTerms.flatMap(term => {
    const remaining = custodyTermEquipmentItems(term).filter(item => item.equipmentId !== id);
    if (!remaining.length) return [];
    const aggregateStatus = custodyTermAggregateStatus(remaining);
    return [{
      ...term,
      equipments: remaining,
      status: aggregateStatus,
      returnedAt: aggregateStatus === 'em_uso' || aggregateStatus === 'parcial' ? undefined : term.returnedAt,
    }];
  });
  return setWh(p, {
    equipments: wh.equipments.filter(equipment => equipment.id !== id),
    equipmentGroups: wh.equipmentGroups
      .map(group => ({ ...group, equipmentIds: group.equipmentIds.filter(equipmentId => equipmentId !== id) }))
      .filter(group => group.equipmentIds.length > 0),
    custodyTerms,
  });
}

/**
 * Exclusão física é reservada para o proprietário. A interface chama esta
 * função somente depois da confirmação; aqui preservamos a consistência do
 * estoque e recusamos apagar uma entrada que já tenha sido consumida.
 */
export function hardDeleteFiscalNote(project: Project, noteId: string): Project {
  const p = ensureWarehouse(project);
  const wh = p.warehouse!;
  const note = wh.fiscalNotes?.find(entry => entry.id === noteId);
  if (!note) return p;
  const entries = activeFiscalNoteEntries(wh, noteId);
  const blockers = fiscalEntryBlockers(wh, entries);
  if (blockers.length) throw new Error(`Não é possível apagar esta entrada. ${blockers.join(' ')}`);
  return deleteFiscalNote(p, noteId);
}

/** Regrava uma entrada já lançada e recria apenas os seus movimentos de entrada. */
export function replacePostedFiscalNote(
  project: Project,
  noteId: string,
  nextNote: WarehouseFiscalNote,
  actor?: WarehouseActorInput,
): Project {
  const p = ensureWarehouse(project);
  const current = p.warehouse!.fiscalNotes?.find(note => note.id === noteId);
  if (!current) return p;
  if (current.status !== 'aprovada') throw new Error('Somente entradas lançadas podem ser reeditadas por este fluxo.');
  const entries = activeFiscalNoteEntries(p.warehouse!, noteId);
  const blockers = fiscalEntryBlockers(p.warehouse!, entries);
  if (blockers.length) throw new Error(`Não é possível alterar esta entrada enquanto existirem referências posteriores. ${blockers.join(' ')}`);

  const withoutCurrent = deleteFiscalNote(p, noteId);
  const editable: WarehouseFiscalNote = {
    ...nextNote,
    id: noteId,
    status: 'a_conferir',
    createdAt: current.createdAt,
    createdBy: current.createdBy,
    updatedAt: nowISO(),
    updatedBy: normalizeWarehouseActor(actor) ?? current.updatedBy,
    stockPostedAt: undefined,
    stockPostedBy: undefined,
    canceledAt: undefined,
    canceledBy: undefined,
    cancellationReason: undefined,
    archiveReason: undefined,
    archivedAt: undefined,
    archivedBy: undefined,
  };
  return approveFiscalNote(upsertFiscalNote(withoutCurrent, editable, actor, true), noteId, actor);
}

export function approveFiscalNote(project: Project, noteId: string, actor?: WarehouseActorInput): Project {
  let p = ensureWarehouse(project);
  const note = p.warehouse?.fiscalNotes?.find(n => n.id === noteId);
  if (!note) return p;
  if (note.status === 'aprovada') return p;
  if (note.status === 'cancelada') throw new Error('Um lançamento cancelado é definitivo e não pode retornar ao estoque.');
  if (note.status === 'rejeitada') throw new Error('Um documento arquivado não pode ser lançado no estoque. Envie um novo documento.');
  // Legacy posted-note corrections keep their historical contract. New reads must close every page and total.
  if (note.extractionPages !== undefined || note.extractionStartedAt || note.extractionStatus === 'failed' || note.extractionStatus === 'reading') {
    const readingCheck = fiscalReadingCheck(note);
    if (!readingCheck.canPost) throw new Error(readingCheck.reason);
  }
  const duplicate = findFiscalNoteDuplicate(p, note);
  if (duplicate) {
    throw new Error(`A nota ${duplicate.invoiceNumber || duplicate.id} já foi lançada no estoque e não pode gerar uma segunda entrada.`);
  }
  if (p.warehouse?.movements.some(m => m.fiscalNoteId === noteId && m.type === 'entrada' && !m.reversedById)) {
    return p;
  }
  const pendingConversion = note.items.find(item => {
    const status = fiscalItemStockConversionStatus(item);
    return status === 'suggested' || status === 'manual';
  });
  if (pendingConversion) {
    throw new Error(`Confirme a conversão de embalagem do item ${pendingConversion.description || pendingConversion.id} antes de lançar no estoque.`);
  }

  const validItems = note.items
    .filter(item => item.description.trim() && Number(item.quantity || 0) > 0 && fiscalItemStockQuantity(item) > 0)
    .map(item => ({
      ...item,
      unit: item.unit?.trim() || 'UN',
      stockUnit: fiscalItemStockUnit(item),
      stockQuantity: fiscalItemStockQuantity(item),
      conversionFactor: fiscalItemConversionFactor(item),
    }));
  if (!validItems.length) throw new Error('Inclua ao menos um item com descrição e quantidade maior que zero.');
  const noteForPosting: WarehouseFiscalNote = { ...note, items: validItems };
  const auditActor = normalizeWarehouseActor(actor);
  const actorLabel = warehouseActorLegacyValue(actor);

  const linked = linkFiscalNoteItemsToMaterials(p, noteForPosting.items);
  p = linked.project;
  const wh = p.warehouse!;
  const { rowsByKey, itemKeyByLookup } = mapWarehouseRows(p);

  let itemsConfig = [...wh.items];
  const movements = [...wh.movements];
  const approvedItems = linked.items.map(item => {
    const unit = fiscalItemStockUnit(item);
    const stockQuantity = fiscalItemStockQuantity(item);
    const allocationNote = { ...noteForPosting, items: linked.items };
    const globalUnitPrice = fiscalItemGlobalUnitPrice(item, allocationNote);
    const globalTotalPrice = fiscalItemGlobalTotal(item, allocationNote);
    const productCode = item.productCode?.trim() || undefined;
    const lookup = fiscalItemLookup({ description: item.description, unit: item.unit, stockUnit: unit });
    const candidates = itemKeyByLookup.get(lookup) ?? [];
    if (candidates.length > 1) throw new Error(`Há mais de um material com a descrição e unidade de ${item.description}. Confira o cadastro antes de lançar.`);
    let itemKey = candidates[0];

    if (!itemKey) {
      itemKey = `warehouse-nf|${uid()}`;
      itemKeyByLookup.set(lookup, [...(itemKeyByLookup.get(lookup) ?? []), itemKey]);
      itemsConfig.push({
        key: itemKey,
        code: productCode,
        description: item.description.trim(),
        unit,
        manualItem: true,
        plannedQuantity: 0,
        purchasedQuantity: stockQuantity,
        unitPrice: globalUnitPrice || undefined,
        purchaseGroupId: item.purchaseGroupId,
      });
      rowsByKey.set(itemKey, {
        key: itemKey,
        code: productCode,
        description: item.description.trim(),
        unit,
        manualItem: true,
        unitPrice: globalUnitPrice || undefined,
        planned: 0,
        purchased: Number(item.quantity || 0),
        received: 0,
        returned: 0,
        withdrawn: 0,
        losses: 0,
        adjustments: 0,
        balance: 0,
        underMin: false,
        projectLinks: [],
        linkStatus: 'pending',
        consumedCost: 0,
        valuationIncomplete: false,
      });
    } else {
      let updatedConfig = false;
      itemsConfig = itemsConfig.map(cfg => {
        if (cfg.key !== itemKey) return cfg;
        updatedConfig = true;
        return {
          ...cfg,
          purchasedQuantity: trunc2((cfg.purchasedQuantity ?? 0) + stockQuantity),
          code: cfg.code || productCode,
          unitPrice: globalUnitPrice || cfg.unitPrice,
          purchaseGroupId: item.purchaseGroupId ?? cfg.purchaseGroupId,
          unplannedReason: cfg.unplannedReason,
        };
      });
      if (!updatedConfig) {
        const row = rowsByKey.get(itemKey);
        itemsConfig.push({
          key: itemKey,
          code: row?.code || productCode,
          description: row?.description || item.description.trim(),
          unit: row?.unit || unit,
          manualItem: row?.manualItem,
          purchasedQuantity: stockQuantity,
          unitPrice: globalUnitPrice || row?.unitPrice,
          purchaseGroupId: item.purchaseGroupId,
        });
      }
    }

    movements.push({
      id: uid(),
      createdAt: nowISO(),
      createdBy: auditActor,
      type: 'entrada',
      date: noteForPosting.issueDate || todayISO(),
      itemKey,
      itemCode: productCode || rowsByKey.get(itemKey)?.code,
      itemDescription: item.description.trim(),
      itemUnit: unit,
      quantity: stockQuantity,
      unitPrice: globalUnitPrice || undefined,
      fiscalNoteId: noteForPosting.id,
      fiscalNoteItemId: item.id,
      originType: 'fiscal_note',
      originId: noteForPosting.id,
      invoiceNumber: noteForPosting.invoiceNumber || undefined,
      notes: `Entrada gerada pelo documento ${noteForPosting.invoiceNumber || noteForPosting.sourceFileName}`,
      attachments: noteForPosting.attachments?.length ? noteForPosting.attachments : (noteForPosting.attachment ? [noteForPosting.attachment] : undefined),
      user: actorLabel,
    });

    return {
      ...item,
      productCode,
      itemKey,
      stockUnit: unit,
      stockQuantity,
      conversionFactor: fiscalItemConversionFactor(item),
      globalTotalPrice,
      linkStatus: 'vinculado' as const,
    };
  });

  const fiscalNotes = (wh.fiscalNotes ?? []).map(n =>
    n.id === noteId
      ? {
          ...n,
          createdBy: n.createdBy ?? auditActor,
          status: 'aprovada' as const,
          updatedAt: nowISO(),
          stockPostedAt: nowISO(),
          stockPostedBy: actorLabel,
          extractionStatus: 'ready' as const,
          costReviewStatus: fiscalNoteCostReviewStatus(noteForPosting),
          items: approvedItems,
        }
      : n,
  );

  return setWh(p, { items: itemsConfig, movements, fiscalNotes });
}

export interface ReviewFiscalNoteCostsInput {
  supplierState?: string;
  destinationState?: string;
  freightAmount?: number;
  icmsAmount?: number;
  confirmCosts?: boolean;
  actor?: WarehouseActorInput;
}

function normalizedState(value?: string): string | undefined {
  const normalized = value?.trim().toUpperCase();
  return normalized && /^[A-Z]{2}$/.test(normalized) ? normalized : undefined;
}

function validOptionalMoney(value: number | undefined, label: string): number | undefined {
  if (value == null) return undefined;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) throw new Error(`${label} deve ser um valor maior ou igual a zero.`);
  return Math.round(number * 100) / 100;
}

/**
 * Reavalia somente custos de uma nota aprovada. Quantidades e unidades dos movimentos
 * permanecem imutaveis; o custo medio e os snapshots posteriores sao reproduzidos.
 */
export function reviewPostedFiscalNoteCosts(
  project: Project,
  noteId: string,
  input: ReviewFiscalNoteCostsInput,
): Project {
  const p = ensureWarehouse(project);
  const wh = p.warehouse!;
  const current = wh.fiscalNotes?.find(note => note.id === noteId);
  if (!current) throw new Error('Entrada nao encontrada.');
  if (current.status !== 'aprovada') throw new Error('Somente uma entrada lancada pode ter os custos reavaliados.');

  const actor = normalizeWarehouseActor(input.actor);
  const freightAmount = validOptionalMoney(input.freightAmount, 'Frete');
  const icmsAmount = validOptionalMoney(input.icmsAmount, 'ICMS/DIFAL adicional');
  const supplierState = normalizedState(input.supplierState);
  const destinationState = normalizedState(input.destinationState);
  if (input.confirmCosts && (!supplierState || !destinationState)) {
    throw new Error('Confirme a UF do fornecedor e a UF da obra antes de concluir a revisao.');
  }
  const itemsSubtotalCents = current.items.reduce((sum, item) => sum + Math.max(0, moneyCents(item.totalPrice)), 0);
  if ((moneyCents(freightAmount) + moneyCents(icmsAmount)) > 0 && itemsSubtotalCents <= 0) {
    throw new Error('Corrija os valores dos itens antes de ratear frete ou ICMS/DIFAL.');
  }

  const reviewTimestamp = input.confirmCosts ? nowISO() : current.costReviewedAt;
  const revisedBase: WarehouseFiscalNote = {
    ...current,
    supplierState,
    destinationState,
    freightAmount,
    icmsAmount,
    costReviewStatus: input.confirmCosts ? 'confirmed' : current.costReviewStatus,
    costReviewedAt: reviewTimestamp,
    costReviewedBy: input.confirmCosts ? actor : current.costReviewedBy,
    updatedAt: nowISO(),
    updatedBy: actor ?? current.updatedBy,
  };
  const derivedStatus = fiscalNoteCostReviewStatus(revisedBase);
  const revised: WarehouseFiscalNote = {
    ...revisedBase,
    costReviewStatus: derivedStatus,
    costReviewedAt: derivedStatus === 'confirmed' ? revisedBase.costReviewedAt : undefined,
    costReviewedBy: derivedStatus === 'confirmed' ? revisedBase.costReviewedBy : undefined,
    items: revisedBase.items.map(item => ({
      ...item,
      globalTotalPrice: fiscalItemGlobalTotal(item, revisedBase),
    })),
  };

  const itemById = new Map(revised.items.map(item => [item.id, item] as const));
  const fallbackByKey = new Map<string, WarehouseFiscalNoteItem[]>();
  for (const item of revised.items) {
    if (!item.itemKey) continue;
    fallbackByKey.set(item.itemKey, [...(fallbackByKey.get(item.itemKey) ?? []), item]);
  }
  const entryIds = new Set<string>();
  const affectedKeys = new Set<string>();
  let movements = wh.movements.map(movement => {
    if (movement.fiscalNoteId !== noteId || movement.type !== 'entrada' || movement.reversedById) return movement;
    const fallback = fallbackByKey.get(movement.itemKey)?.shift();
    const item = (movement.fiscalNoteItemId && itemById.get(movement.fiscalNoteItemId)) || fallback;
    if (!item) return movement;
    entryIds.add(movement.id);
    affectedKeys.add(movement.itemKey);
    return {
      ...movement,
      unitPrice: fiscalItemGlobalUnitPrice(item, revised),
      updatedAt: nowISO(),
      updatedBy: actor,
    };
  });

  const changedMovementIds = new Set(entryIds);
  for (const itemKey of affectedKeys) {
    let quantity = 0;
    let inventoryValue = 0;
    let revalueFollowing = false;
    const ordered = movements
      .filter(movement => movement.itemKey === itemKey)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    const replacements = new Map<string, WarehouseMovement>();
    for (const movement of ordered) {
      if (movement.reversedById || movement.type === 'estorno') continue;
      const sign = movementSign(movement);
      if (!sign) continue;
      const movementQuantity = Math.max(0, Number(movement.quantity || 0));
      const average = quantity > 0 ? inventoryValue / quantity : undefined;
      if (sign > 0) {
        const price = movement.unitPrice ?? movement.costSnapshot ?? average ?? 0;
        inventoryValue += Math.max(0, movementQuantity + Math.min(0, quantity)) * price;
        quantity += movementQuantity;
        if (entryIds.has(movement.id)) revalueFollowing = true;
        continue;
      }
      const price = revalueFollowing ? average : (movement.costSnapshot ?? movement.unitPrice ?? average);
      if (revalueFollowing && price != null && Number.isFinite(price)) {
        const nextCost = trunc2(price);
        replacements.set(movement.id, {
          ...movement,
          unitPrice: nextCost,
          costSnapshot: nextCost,
          updatedAt: nowISO(),
          updatedBy: actor,
        });
        changedMovementIds.add(movement.id);
      }
      const appliedQuantity = Math.min(Math.max(0, quantity), movementQuantity);
      inventoryValue -= appliedQuantity * (price ?? 0);
      quantity -= movementQuantity;
      if (quantity <= 0) {
        inventoryValue = 0;
      }
    }
    if (replacements.size) movements = movements.map(movement => replacements.get(movement.id) ?? movement);
  }

  const costsByMovementId = new Map(movements.map(movement => [movement.id, movement.costSnapshot ?? movement.unitPrice] as const));
  const requisitions = wh.requisitions.map(requisition => ({
    ...requisition,
    items: requisition.items.map(item => item.movementId && changedMovementIds.has(item.movementId)
      ? { ...item, unitCostSnapshot: costsByMovementId.get(item.movementId) }
      : item),
  }));
  const inventorySessions = (wh.inventorySessions ?? []).map(session => ({
    ...session,
    lines: session.lines.map(line => line.movementId && changedMovementIds.has(line.movementId)
      ? { ...line, unitCostSnapshot: costsByMovementId.get(line.movementId) }
      : line),
  }));
  const items = wh.items.map(item => {
    if (!affectedKeys.has(item.key)) return item;
    const latestEntry = movements
      .filter(movement => movement.itemKey === item.key && movementSign(movement) > 0 && movement.unitPrice != null)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))[0];
    return latestEntry ? { ...item, unitPrice: latestEntry.unitPrice } : item;
  });
  const fiscalNotes = (wh.fiscalNotes ?? []).map(note => note.id === noteId ? revised : note);
  const updated = setWh(p, { fiscalNotes, movements, requisitions, inventorySessions, items });
  return logToProject(updated, {
    entityType: 'warehouse_fiscal_note',
    entityId: noteId,
    action: 'updated',
    title: `Custos da entrada ${current.invoiceNumber || noteId} reavaliados`,
    description: `${changedMovementIds.size} movimento(s) tiveram o custo reproduzido sem alterar quantidades.`,
    userId: actor?.userId,
    userName: actor?.userName,
    userEmail: actor?.userEmail,
    before: {
      supplierState: current.supplierState,
      destinationState: current.destinationState,
      freightAmount: current.freightAmount,
      icmsAmount: current.icmsAmount,
      costReviewStatus: fiscalNoteCostReviewStatus(current),
    },
    after: {
      supplierState: revised.supplierState,
      destinationState: revised.destinationState,
      freightAmount: revised.freightAmount,
      icmsAmount: revised.icmsAmount,
      costReviewStatus: revised.costReviewStatus,
    },
    metadata: { affectedMovementIds: [...changedMovementIds], affectedItemKeys: [...affectedKeys] },
  });
}

export interface CorrectPostedFiscalMaterialDescriptionInput {
  /** Nova legenda operacional exibida para o material físico. */
  description: string;
  /** Protege contra salvar uma edição iniciada antes de outra correção. */
  expectedDescription?: string;
  /** A interface só informa true para o Proprietário; o banco confirma a regra. */
  ownerAuthorized: boolean;
}

/**
 * Corrige somente a legenda de um material já lançado. Diferente de
 * `replacePostedFiscalNote`, não remove nem recria entradas: saldos, custos,
 * unidades, conversões e vínculos permanecem exatamente os mesmos.
 */
export function correctPostedFiscalMaterialDescription(
  project: Project,
  noteId: string,
  noteItemId: string,
  input: CorrectPostedFiscalMaterialDescriptionInput,
  actor?: WarehouseActorInput,
): Project {
  if (!input.ownerAuthorized) throw new Error('Somente o Proprietário pode corrigir descrições de materiais lançados.');
  const description = input.description.replace(/\s+/g, ' ').trim();
  if (!description) throw new Error('Informe a nova descrição do material.');

  const p = ensureWarehouse(project);
  const wh = p.warehouse!;
  const sourceNote = wh.fiscalNotes.find(note => note.id === noteId);
  if (!sourceNote) throw new Error('Entrada não encontrada.');
  if (sourceNote.status !== 'aprovada') throw new Error('A correção de descrição está disponível somente para entradas lançadas.');
  const sourceItem = sourceNote.items.find(item => item.id === noteItemId);
  if (!sourceItem) throw new Error('Material da entrada não encontrado.');
  if (input.expectedDescription != null && sourceItem.description !== input.expectedDescription) {
    throw new Error('A descrição foi alterada em outra sessão. Reabra a entrada para conferir o texto salvo.');
  }
  if (sourceItem.description.trim() === description) throw new Error('A nova descrição é igual à já registrada.');

  const itemKey = sourceItem.itemKey
    ?? wh.movements.find(movement => movement.fiscalNoteId === noteId && movement.fiscalNoteItemId === noteItemId && movement.type === 'entrada' && !movement.reversedById)?.itemKey;
  if (!itemKey) throw new Error('Este item não possui vínculo com o material físico do estoque.');

  const timestamp = nowISO();
  const auditActor = normalizeWarehouseActor(actor);
  const originalDescription = sourceItem.description;
  const fiscalNotes = wh.fiscalNotes.map(note => {
    const affectsNote = note.items.some(item => item.itemKey === itemKey);
    if (!affectsNote) return note;
    return {
      ...note,
      updatedAt: timestamp,
      updatedBy: auditActor ?? note.updatedBy,
      items: note.items.map(item => item.itemKey !== itemKey ? item : {
        ...item,
        fiscalDescriptionOriginal: item.fiscalDescriptionOriginal ?? item.description,
        description,
        descriptionCorrectedAt: timestamp,
        descriptionCorrectedBy: auditActor,
      }),
    };
  });

  const movements = wh.movements.map(movement => movement.itemKey !== itemKey ? movement : {
    ...movement,
    itemDescription: description,
    updatedAt: timestamp,
    updatedBy: auditActor,
  });

  const requisitions = wh.requisitions.map(requisition => {
    const affectsRequisition = requisition.items.some(item => item.itemKey === itemKey)
      || requisition.supplements?.some(supplement => supplement.items.some(item => item.itemKey === itemKey));
    if (!affectsRequisition) return requisition;
    return {
      ...requisition,
      updatedAt: timestamp,
      updatedBy: auditActor ?? requisition.updatedBy,
      items: requisition.items.map(item => item.itemKey === itemKey ? { ...item, description } : item),
      supplements: requisition.supplements?.map(supplement => ({
        ...supplement,
        items: supplement.items.map(item => item.itemKey === itemKey ? { ...item, description } : item),
      })),
    };
  });

  const correctedRequisitionsById = new Map(requisitions.map(requisition => [requisition.id, requisition] as const));
  const dailyReportBlocks = wh.requisitions.flatMap(requisition => {
    const corrected = correctedRequisitionsById.get(requisition.id) ?? requisition;
    const blocks: Array<{ reportId: string; oldBlock: string; newBlock: string }> = [];
    if (requisition.publishedToDailyReportId) {
      const oldBlock = requisitionDailyReportBlock(requisition);
      const newBlock = requisitionDailyReportBlock(corrected);
      if (oldBlock !== newBlock) blocks.push({ reportId: requisition.publishedToDailyReportId, oldBlock, newBlock });
    }
    for (const supplement of requisition.supplements ?? []) {
      const correctedSupplement = corrected.supplements?.find(entry => entry.id === supplement.id) ?? supplement;
      if (!supplement.publishedToDailyReportId) continue;
      const oldBlock = requisitionSupplementDailyReportBlock(requisition, supplement);
      const newBlock = requisitionSupplementDailyReportBlock(corrected, correctedSupplement);
      if (oldBlock !== newBlock) blocks.push({ reportId: supplement.publishedToDailyReportId, oldBlock, newBlock });
    }
    return blocks;
  });

  const dailyReports = (p.dailyReports ?? []).map(report => {
    const blocks = dailyReportBlocks.filter(block => block.reportId === report.id);
    if (!blocks.length) return report;
    let observations = report.observations ?? '';
    for (const block of blocks) {
      if (!observations.includes(block.oldBlock)) {
        throw new Error(`O bloco do Almoxarifado no Diário de ${report.date.split('-').reverse().join('/')} foi alterado e precisa ser conferido antes de corrigir a descrição.`);
      }
      observations = observations.replace(block.oldBlock, block.newBlock);
    }
    return {
      ...report,
      observations,
      updatedAt: timestamp,
      warehouseDescriptionCorrections: [
        ...(report.warehouseDescriptionCorrections ?? []),
        { id: uid(), at: timestamp, by: auditActor, itemKey, before: originalDescription, after: description },
      ],
    };
  });

  const inventorySessions = (wh.inventorySessions ?? []).map(session => ({
    ...session,
    lines: session.lines.map(line => line.itemKey === itemKey ? { ...line, itemDescription: description } : line),
  }));
  const items = wh.items.map(item => item.key === itemKey ? { ...item, description } : item);
  const stockMovements = p.stockMovements?.map(movement => movement.itemKey === itemKey
    ? { ...movement, itemDescription: description }
    : movement);
  const updated = setWh({ ...p, dailyReports, stockMovements }, { fiscalNotes, movements, requisitions, inventorySessions, items });
  const affectedMovementIds = movements.filter(movement => movement.itemKey === itemKey).map(movement => movement.id);
  const affectedRequisitionIds = requisitions.filter(requisition => requisition.items.some(item => item.itemKey === itemKey)
    || requisition.supplements?.some(supplement => supplement.items.some(item => item.itemKey === itemKey))).map(requisition => requisition.id);

  return logToProject(updated, {
    entityType: 'warehouse_fiscal_note',
    entityId: noteId,
    action: 'updated',
    title: `Descrição do material da entrada ${sourceNote.invoiceNumber || noteId} corrigida`,
    description: `Legenda atualizada de “${originalDescription}” para “${description}” sem alterar estoque, custos ou quantidades.`,
    userId: auditActor?.userId,
    userName: auditActor?.userName,
    userEmail: auditActor?.userEmail,
    before: { itemKey, description: originalDescription },
    after: { itemKey, description },
    metadata: {
      operation: 'warehouse_material_description_correction',
      noteItemId,
      affectedMovementIds,
      affectedRequisitionIds,
      affectedDailyReportIds: dailyReportBlocks.map(block => block.reportId),
    },
  });
}

/**
 * Atualiza apenas a classificação analítica do material. A operação não toca
 * em quantidades, preços, movimentos ou saldos do almoxarifado.
 */
export function updateFiscalItemPurchaseGroup(
  project: Project,
  noteId: string,
  noteItemId: string,
  purchaseGroupId?: string,
  actor?: WarehouseActorInput,
): Project {
  const p = ensureWarehouse(project);
  const wh = p.warehouse!;
  const sourceNote = wh.fiscalNotes.find(note => note.id === noteId);
  if (!sourceNote) return p;
  if (sourceNote.status === 'cancelada' || sourceNote.status === 'rejeitada') {
    throw new Error('Documentos arquivados ou cancelados são somente leitura.');
  }
  const sourceItem = sourceNote.items.find(item => item.id === noteItemId);
  if (!sourceItem) return p;
  const itemKey = sourceItem.itemKey;
  const auditActor = normalizeWarehouseActor(actor);
  const updatedAt = nowISO();
  const fiscalNotes = wh.fiscalNotes.map(note => {
    const changesNote = note.items.some(item => {
      const isSource = note.id === noteId && item.id === noteItemId;
      const isSameMaterial = !!itemKey && item.itemKey === itemKey;
      return (isSource || isSameMaterial) && item.purchaseGroupId !== purchaseGroupId;
    });
    if (!changesNote) return note;
    return {
      ...note,
      items: note.items.map(item => {
        const isSource = note.id === noteId && item.id === noteItemId;
        const isSameMaterial = !!itemKey && item.itemKey === itemKey;
        return isSource || isSameMaterial ? { ...item, purchaseGroupId } : item;
      }),
      updatedAt,
      updatedBy: auditActor ?? note.updatedBy,
    };
  });
  const items = itemKey
    ? wh.items.map(item => item.key === itemKey ? { ...item, purchaseGroupId } : item)
    : wh.items;
  return setWh(p, { fiscalNotes, items });
}

export function archiveFiscalNote(
  project: Project,
  noteId: string,
  reason: 'comprovante' | 'descartada',
  actor?: WarehouseActorInput,
): Project {
  const p = ensureWarehouse(project);
  const wh = p.warehouse!;
  const note = wh.fiscalNotes?.find(entry => entry.id === noteId);
  if (!note || note.status === 'rejeitada' || note.status === 'cancelada') return p;
  if (note.status === 'aprovada') throw new Error('Use Cancelar lançamento para uma nota que já alterou o estoque.');
  const archivedAt = nowISO();
  const auditActor = normalizeWarehouseActor(actor);
  const actorLabel = warehouseActorLegacyValue(actor);
  const fiscalNotes = (wh.fiscalNotes ?? []).map(entry => entry.id === noteId
    ? {
        ...entry,
        status: 'rejeitada' as const,
        archiveReason: reason,
        archivedAt,
        archivedBy: actorLabel,
        updatedAt: archivedAt,
        updatedBy: auditActor ?? entry.updatedBy,
        items: entry.items.map(item => ({
          ...item,
          itemKey: item.linkStatus === 'vinculado' ? item.itemKey : undefined,
          linkStatus: item.linkStatus === 'vinculado' ? item.linkStatus : 'pendente' as const,
        })),
      }
    : entry);
  return setWh(p, { fiscalNotes });
}

export interface LegacyFiscalNoteDraftArchival {
  project: Project;
  archivedIds: string[];
}

/** Arquiva rascunhos persistidos pelo fluxo antigo sem criar movimentos de estoque. */
export function archiveLegacyFiscalNoteDrafts(
  project: Project,
  actor?: WarehouseActorInput,
  ignoredNoteIds: ReadonlySet<string> = new Set(),
): LegacyFiscalNoteDraftArchival {
  let next = ensureWarehouse(project);
  const archivedIds = (next.warehouse?.fiscalNotes ?? [])
    .filter(note => note.status === 'a_conferir' && !ignoredNoteIds.has(note.id))
    .map(note => note.id);
  for (const noteId of archivedIds) next = archiveFiscalNote(next, noteId, 'descartada', actor);
  return { project: next, archivedIds };
}

const CANCELLATION_BLOCKING_TYPES = new Set<WarehouseMovementType>([
  'retirada',
  'perda',
  'transferencia_saida',
  'transferencia_entrada',
  'ajuste_positivo',
  'ajuste_negativo',
  'devolucao',
]);

function activeFiscalNoteEntries(state: WarehouseState, noteId: string): WarehouseMovement[] {
  const note = state.fiscalNotes?.find(entry => entry.id === noteId);
  const invoiceNumber = note?.invoiceNumber?.trim();
  return state.movements.filter(movement =>
    movement.type === 'entrada' && !movement.reversedById && (
      movement.fiscalNoteId === noteId
      || (!movement.fiscalNoteId && !!invoiceNumber && movement.invoiceNumber?.trim() === invoiceNumber)
    ),
  );
}

function fiscalEntryBlockers(state: WarehouseState, entries: WarehouseMovement[]): string[] {
  const blockers = new Set<string>();
  for (const entry of entries) {
    for (const movement of state.movements) {
      if (movement.id === entry.id || movement.itemKey !== entry.itemKey || movement.reversesId === entry.id) continue;
      if (movement.reversedById || movement.createdAt <= entry.createdAt) continue;
      if (CANCELLATION_BLOCKING_TYPES.has(movement.type)) {
        blockers.add(`${entry.itemDescription}: existe ${MOVEMENT_LABEL[movement.type].toLowerCase()} posterior em ${movement.date.split('-').reverse().join('/')}.`);
      }
    }
    for (const requisition of state.requisitions) {
      if (requisition.status === 'cancelada' || requisition.date < entry.date) continue;
      if (requisition.items.some(item => item.itemKey === entry.itemKey)) {
        blockers.add(`${entry.itemDescription}: vinculado à requisição ${requisition.number}.`);
      }
    }
  }
  return [...blockers];
}

function fiscalItemsArchivedAfterReversal(state: WarehouseState, noteId: string, entries: WarehouseMovement[]): string[] {
  const removedByItem = new Map<string, number>();
  entries.forEach(entry => removedByItem.set(
    entry.itemKey,
    trunc2((removedByItem.get(entry.itemKey) ?? 0) + entry.quantity),
  ));
  const activeReferences = new Set<string>();
  for (const movement of state.movements) {
    if (movement.fiscalNoteId === noteId || movement.reversedById || movement.type === 'estorno') continue;
    activeReferences.add(movement.itemKey);
  }
  for (const requisition of state.requisitions) {
    if (requisition.status === 'cancelada') continue;
    requisition.items.forEach(item => activeReferences.add(item.itemKey));
  }
  return state.items
    .filter(item => {
      const removed = removedByItem.get(item.key) ?? 0;
      const purchasedQuantity = trunc2(Math.max(0, Number(item.purchasedQuantity || 0) - removed));
      return removed > 0 && item.key.startsWith('warehouse-nf|') && purchasedQuantity <= 0 && !activeReferences.has(item.key);
    })
    .map(item => item.key);
}

export interface FiscalNoteCancellationCheck {
  allowed: boolean;
  blockers: string[];
  entryMovementIds: string[];
}

export function checkFiscalNoteCancellation(project: Project, noteId: string): FiscalNoteCancellationCheck {
  const wh = ensureWarehouse(project).warehouse!;
  const note = wh.fiscalNotes?.find(entry => entry.id === noteId);
  if (!note || note.status !== 'aprovada') {
    return { allowed: false, blockers: ['A nota não está lançada no estoque.'], entryMovementIds: [] };
  }
  const entries = activeFiscalNoteEntries(wh, noteId);
  if (!entries.length) {
    return { allowed: false, blockers: ['Nenhuma entrada ativa foi encontrada para esta nota.'], entryMovementIds: [] };
  }
  const blockers = fiscalEntryBlockers(wh, entries);
  return { allowed: blockers.length === 0, blockers, entryMovementIds: entries.map(entry => entry.id) };
}

export interface CancelFiscalNoteResult {
  project: Project;
  canceled: boolean;
  blockers: string[];
}

export function cancelFiscalNote(
  project: Project,
  noteId: string,
  input: { reason: string; actor?: WarehouseActorInput },
): CancelFiscalNoteResult {
  const reason = input.reason.trim();
  if (!reason) return { project, canceled: false, blockers: ['Informe o motivo do cancelamento.'] };
  const p = ensureWarehouse(project);
  const check = checkFiscalNoteCancellation(p, noteId);
  if (!check.allowed) return { project: p, canceled: false, blockers: check.blockers };

  const wh = p.warehouse!;
  const entryIds = new Set(check.entryMovementIds);
  const canceledAt = nowISO();
  const auditActor = normalizeWarehouseActor(input.actor);
  const actorLabel = warehouseActorLegacyValue(input.actor);
  const reversals: WarehouseMovement[] = [];
  const removedByItem = new Map<string, number>();
  const movements = wh.movements.map(movement => {
    if (!entryIds.has(movement.id)) return movement;
    const reversalId = uid();
    reversals.push({
      id: reversalId,
      createdAt: canceledAt,
      createdBy: auditActor,
      type: 'estorno',
      date: todayISO(),
      itemKey: movement.itemKey,
      itemCode: movement.itemCode,
      itemDescription: movement.itemDescription,
      itemUnit: movement.itemUnit,
      quantity: movement.quantity,
      unitPrice: movement.unitPrice,
      fiscalNoteId: noteId,
      invoiceNumber: movement.invoiceNumber,
      user: actorLabel,
      notes: `Cancelamento da NF ${movement.invoiceNumber || noteId}: ${reason}`,
      reversesId: movement.id,
      attachments: movement.attachments,
    });
    removedByItem.set(movement.itemKey, trunc2((removedByItem.get(movement.itemKey) ?? 0) + movement.quantity));
    return { ...movement, reversedById: reversalId, updatedAt: canceledAt, updatedBy: auditActor ?? movement.updatedBy };
  });

  const activeReferences = new Set<string>();
  for (const movement of [...movements, ...reversals]) {
    if (movement.fiscalNoteId === noteId || movement.reversedById || movement.type === 'estorno') continue;
    activeReferences.add(movement.itemKey);
  }
  for (const requisition of wh.requisitions) {
    if (requisition.status === 'cancelada') continue;
    for (const item of requisition.items) activeReferences.add(item.itemKey);
  }

  const items = wh.items.map(item => {
    const removed = removedByItem.get(item.key) ?? 0;
    if (!removed) return item;
    const purchasedQuantity = trunc2(Math.max(0, Number(item.purchasedQuantity || 0) - removed));
    const shouldArchive = item.key.startsWith('warehouse-nf|') && purchasedQuantity <= 0 && !activeReferences.has(item.key);
    return {
      ...item,
      purchasedQuantity,
      archivedAt: shouldArchive ? canceledAt : item.archivedAt,
      archivedReason: shouldArchive ? 'fiscal_note_canceled' as const : item.archivedReason,
    };
  });

  const fiscalNotes = (wh.fiscalNotes ?? []).map(note => note.id === noteId
    ? {
        ...note,
        status: 'cancelada' as const,
        archiveReason: 'lancamento_cancelado' as const,
        archivedAt: canceledAt,
        archivedBy: actorLabel,
        canceledAt,
        canceledBy: actorLabel,
        cancellationReason: reason,
        updatedAt: canceledAt,
        updatedBy: auditActor ?? note.updatedBy,
      }
    : note);

  return {
    project: setWh(p, { items, movements: [...movements, ...reversals], fiscalNotes }),
    canceled: true,
    blockers: [],
  };
}

export interface ArchivedFiscalNoteStockEntry {
  movementId: string;
  itemKey: string;
  itemCode?: string;
  description: string;
  unit: string;
  quantity: number;
}

export interface ArchivedFiscalNoteStockIssue {
  noteId: string;
  invoiceNumber?: string;
  supplierName?: string;
  status: WarehouseFiscalNote['status'];
  entries: ArchivedFiscalNoteStockEntry[];
  blockers: string[];
  ambiguousMovementIds: string[];
  materialKeysToArchive: string[];
  canReconcile: boolean;
}

export interface ArchivedFiscalNoteStockReview {
  issues: ArchivedFiscalNoteStockIssue[];
  safeCount: number;
  blockedCount: number;
  movementCount: number;
}

/**
 * Localiza documentos arquivados que, por inconsistência de fluxos antigos,
 * ainda possuem entradas físicas ativas. Somente vínculos diretos por
 * fiscalNoteId são elegíveis para estorno automático.
 */
export function reviewArchivedFiscalNoteStock(project: Project): ArchivedFiscalNoteStockReview {
  const wh = ensureWarehouse(project).warehouse!;
  const issues: ArchivedFiscalNoteStockIssue[] = [];
  for (const note of wh.fiscalNotes ?? []) {
    if (note.status !== 'rejeitada' && note.status !== 'cancelada') continue;
    const entries = activeFiscalNoteEntries(wh, note.id);
    const itemKeys = new Set(note.items.map(item => item.itemKey).filter((key): key is string => !!key));
    const invoiceNumber = note.invoiceNumber?.trim();
    const ambiguousMovementIds = note.stockPostedAt && invoiceNumber
      ? wh.movements
        .filter(movement =>
          movement.type === 'entrada' &&
          !movement.reversedById &&
          !movement.fiscalNoteId &&
          movement.invoiceNumber?.trim() === invoiceNumber &&
          itemKeys.has(movement.itemKey),
        )
        .map(movement => movement.id)
      : [];
    if (!entries.length && !ambiguousMovementIds.length) continue;
    const blockers = entries.length ? fiscalEntryBlockers(wh, entries) : [];
    if (ambiguousMovementIds.length) {
      blockers.push(`${ambiguousMovementIds.length} entrada(s) antiga(s) sem vínculo técnico direto com a nota exigem análise manual.`);
    }
    issues.push({
      noteId: note.id,
      invoiceNumber: note.invoiceNumber,
      supplierName: note.supplierName,
      status: note.status,
      entries: entries.map(entry => ({
        movementId: entry.id,
        itemKey: entry.itemKey,
        itemCode: entry.itemCode,
        description: entry.itemDescription,
        unit: entry.itemUnit,
        quantity: entry.quantity,
      })),
      blockers,
      ambiguousMovementIds,
      materialKeysToArchive: entries.length ? fiscalItemsArchivedAfterReversal(wh, note.id, entries) : [],
      canReconcile: entries.length > 0 && blockers.length === 0,
    });
  }
  return {
    issues,
    safeCount: issues.filter(issue => issue.canReconcile).length,
    blockedCount: issues.filter(issue => !issue.canReconcile).length,
    movementCount: issues.reduce((sum, issue) => sum + issue.entries.length, 0),
  };
}

export interface ArchivedFiscalNoteStockReconciliationResult {
  project: Project;
  reconciledNoteIds: string[];
  reversedMovementIds: string[];
  archivedMaterialKeys: string[];
  blocked: ArchivedFiscalNoteStockIssue[];
}

export function reconcileArchivedFiscalNoteStock(
  project: Project,
  noteIds: readonly string[],
  actor?: WarehouseActorInput,
): ArchivedFiscalNoteStockReconciliationResult {
  let next = ensureWarehouse(project);
  const requested = new Set(noteIds);
  const reconciledNoteIds: string[] = [];
  const reversedMovementIds: string[] = [];
  const archivedMaterialKeys: string[] = [];
  const blocked: ArchivedFiscalNoteStockIssue[] = [];
  const auditActor = normalizeWarehouseActor(actor);
  const actorLabel = warehouseActorLegacyValue(actor);
  const reason = 'Reconciliação de lançamento antigo arquivado com estoque ativo.';

  for (const noteId of requested) {
    const review = reviewArchivedFiscalNoteStock(next);
    const issue = review.issues.find(current => current.noteId === noteId);
    if (!issue) continue;
    if (!issue.canReconcile) {
      blocked.push(issue);
      continue;
    }
    const wh = next.warehouse!;
    const note = wh.fiscalNotes.find(current => current.id === noteId);
    if (!note || (note.status !== 'rejeitada' && note.status !== 'cancelada')) continue;
    const entryIds = new Set(issue.entries.map(entry => entry.movementId));
    const reconciledAt = nowISO();
    const reversals: WarehouseMovement[] = [];
    const removedByItem = new Map<string, number>();
    const movements = wh.movements.map(movement => {
      if (!entryIds.has(movement.id) || movement.reversedById) return movement;
      const reversalId = uid();
      reversals.push({
        id: reversalId,
        createdAt: reconciledAt,
        createdBy: auditActor,
        type: 'estorno',
        date: todayISO(),
        itemKey: movement.itemKey,
        itemCode: movement.itemCode,
        itemDescription: movement.itemDescription,
        itemUnit: movement.itemUnit,
        quantity: movement.quantity,
        unitPrice: movement.unitPrice,
        fiscalNoteId: noteId,
        invoiceNumber: movement.invoiceNumber,
        user: actorLabel,
        notes: `${reason} Documento ${note.invoiceNumber || note.id}.`,
        reversesId: movement.id,
        attachments: movement.attachments,
      });
      removedByItem.set(movement.itemKey, trunc2((removedByItem.get(movement.itemKey) ?? 0) + movement.quantity));
      reversedMovementIds.push(movement.id);
      return { ...movement, reversedById: reversalId, updatedAt: reconciledAt, updatedBy: auditActor ?? movement.updatedBy };
    });
    if (!reversals.length) continue;
    const keysToArchive = new Set(issue.materialKeysToArchive);
    const items = wh.items.map(item => {
      const removed = removedByItem.get(item.key) ?? 0;
      if (!removed) return item;
      const purchasedQuantity = trunc2(Math.max(0, Number(item.purchasedQuantity || 0) - removed));
      const shouldArchive = keysToArchive.has(item.key);
      if (shouldArchive) archivedMaterialKeys.push(item.key);
      return {
        ...item,
        purchasedQuantity,
        archivedAt: shouldArchive ? reconciledAt : item.archivedAt,
        archivedReason: shouldArchive ? 'fiscal_note_canceled' as const : item.archivedReason,
      };
    });
    const fiscalNotes = wh.fiscalNotes.map(current => current.id === noteId
      ? {
          ...current,
          canceledAt: current.canceledAt ?? reconciledAt,
          canceledBy: actorLabel ?? current.canceledBy,
          cancellationReason: current.cancellationReason
            ? `${current.cancellationReason} | ${reason}`
            : reason,
          updatedAt: reconciledAt,
          updatedBy: auditActor ?? current.updatedBy,
        }
      : current);
    next = setWh(next, { items, movements: [...movements, ...reversals], fiscalNotes });
    reconciledNoteIds.push(noteId);
  }

  return { project: next, reconciledNoteIds, reversedMovementIds, archivedMaterialKeys, blocked };
}

export function uidWarehouse() {
  return uid();
}

export function nowWarehouseISO() {
  return nowISO();
}

/**
 * Cria um anexo do almoxarifado enviando o arquivo para o Storage (bucket
 * `daily-report-photos`, sob `${projectId}/warehouse/...`). Falhas de upload
 * são mantidas na tela para nova tentativa; binários nunca entram no projeto.
 *
 * CRÍTICO: novos anexos NÃO devem ser gravados como dataURL no JSON do
 * projeto — payloads grandes estouram o limite do PostgREST.
 */
export async function makeAttachment(
  file: File,
  projectId: string,
  kind?: WarehouseAttachment['kind'],
  folder = 'documents',
  alreadyOptimized = false,
): Promise<WarehouseAttachment> {
  let optimized = file;
  if (!alreadyOptimized) {
    try {
      const { optimizeStorageAttachment } = await import('@/lib/attachmentOptimization');
      optimized = await optimizeStorageAttachment(file, kind);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Não foi possível otimizar o anexo.';
      throw new Error(`O arquivo ${file.name} não foi enviado: ${message}`);
    }
  }
  const id = uid();
  const safeExt = (optimized.name.split('.').pop() || 'bin').toLowerCase().replace(/[^a-z0-9]/g, '');
  const safeFolder = folder.replace(/[^a-zA-Z0-9_-]/g, '') || 'documents';
  const path = `${projectId || 'local'}/warehouse/${safeFolder}/${id}.${safeExt}`;
  const mimeType = optimized.type || 'application/octet-stream';
  const base: WarehouseAttachment = {
    id,
    name: optimized.name,
    mimeType,
    originalBytes: file.size,
    storedBytes: optimized.size,
    // Mesmo quando o arquivo já é menor que o perfil geraria, ele foi avaliado
    // antes do upload. Marcar a versão evita que a manutenção de legado tente
    // reprocessar indefinidamente um anexo novo que não tinha ganho possível.
    optimizedAt: nowISO(),
    optimizationVersion: ATTACHMENT_OPTIMIZATION_VERSION,

    kind,
    uploadedAt: nowISO(),
  };
  try {
    const { error } = await supabase.storage
      .from('daily-report-photos')
      .upload(path, optimized, { contentType: mimeType, upsert: false });
    if (error) throw error;
    return { ...base, storagePath: path };
  } catch (err) {
    console.warn('Anexo: falha no upload obrigatório para o Storage.', err);
    const message = err instanceof Error ? err.message : '';
    throw new Error(`Não foi possível enviar ${file.name} para a nuvem${message ? `: ${message}` : '. Verifique a internet e tente novamente.'}`);
  }
}

/** Processa e envia anexos em sequência para não manter vários bitmaps grandes
 * simultaneamente na memória do celular. */
export async function makeAttachments(
  files: readonly File[],
  projectId: string,
  kind?: WarehouseAttachment['kind'],
  folder = 'documents',
  alreadyOptimized = false,
): Promise<WarehouseAttachment[]> {
  const attachments: WarehouseAttachment[] = [];
  for (const file of files) {
    attachments.push(await makeAttachment(file, projectId, kind, folder, alreadyOptimized));
  }
  return attachments;
}

// ============== HELPERS: NOTAS FISCAIS / VÍNCULO DE MATERIAIS ==============

/** Valida um CNPJ brasileiro (com ou sem máscara). */
export function isValidCnpj(value?: string): boolean {
  const cnpj = (value ?? '').replace(/\D/g, '');
  if (cnpj.length !== 14) return false;
  if (/^(\d)\1+$/.test(cnpj)) return false;
  const calc = (slice: string, weights: number[]) => {
    const sum = slice.split('').reduce((s, d, i) => s + Number(d) * weights[i], 0);
    const rest = sum % 11;
    return rest < 2 ? 0 : 11 - rest;
  };
  const w1 = [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
  const w2 = [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
  const d1 = calc(cnpj.slice(0, 12), w1);
  const d2 = calc(cnpj.slice(0, 12) + d1, w2);
  return d1 === Number(cnpj[12]) && d2 === Number(cnpj[13]);
}

/**
 * Chave comparável da numeração fiscal. A apresentação original da nota nunca
 * é alterada: esta forma serve apenas para identificar leituras equivalentes
 * como 4169, 004169 e 000.004.169.
 */
export function normalizeFiscalNoteNumber(value?: string): string {
  const digits = (value ?? '').replace(/\D/g, '');
  if (!digits) return '';
  return digits.replace(/^0+(?=\d)/, '');
}

export interface FiscalNotePackagingConversionReviewItem {
  noteId: string;
  itemId: string;
  invoiceNumber?: string;
  supplierName?: string;
  description: string;
  fiscalQuantity: number;
  fiscalUnit: string;
  currentStockQuantity: number;
  suggestedStockQuantity: number;
  suggestedStockUnit: string;
  packaging: FiscalStockConversionSuggestion['packaging'] | 'fornecedor' | 'manual';
  /** Movimentos posteriores na mesma unidade antiga que podem ser convertidos com segurança. */
  dependentMovementIds: string[];
  dependentMovementCount: number;
  blockers: string[];
  canCorrect: boolean;
}

/**
 * Lista somente lançamentos históricos claramente identificáveis e ainda
 * seguros para correção. Retiradas/devoluções na unidade antiga só são
 * convertidas quando a unidade de estoque muda; se permanece igual, suas
 * quantidades físicas são preservadas. Referências em outra unidade continuam
 * bloqueadas.
 */
export function reviewFiscalNotePackagingConversions(
  project: Project,
  manualCorrection?: Pick<FiscalNotePackagingConversionReviewItem, 'noteId' | 'itemId'>,
  requestedStockUnit?: string,
): FiscalNotePackagingConversionReviewItem[] {
  const wh = ensureWarehouse(project).warehouse!;
  const reviews: FiscalNotePackagingConversionReviewItem[] = [];
  for (const note of wh.fiscalNotes ?? []) {
    if (note.status !== 'aprovada') continue;
    for (const item of note.items) {
      const suggestion = suggestFiscalItemStockConversion(item.description);
      const supplierPresentation = findWarehouseSupplierPresentation(project, note.supplierCnpj, item.productCode);
      const entry = wh.movements.find(movement => movement.fiscalNoteId === note.id && movement.fiscalNoteItemId === item.id && movement.type === 'entrada' && !movement.reversedById);
      const isManualCorrection = manualCorrection?.noteId === note.id && manualCorrection.itemId === item.id;
      if (!suggestion && !supplierPresentation && !isManualCorrection) continue;
      const conversionConfirmed = fiscalItemStockConversionStatus(item) === 'confirmed' || fiscalItemConversionFactor(item) !== 1;
      const expectedStockQuantity = conversionConfirmed
        ? fiscalItemStockQuantity(item)
        : Number(item.quantity || 0) * Number(supplierPresentation?.contentPerFiscalUnit ?? suggestion?.contentPerPackage ?? 1);
      const expectedStockUnit = conversionConfirmed ? fiscalItemStockUnit(item) : (supplierPresentation?.stockUnit ?? suggestion?.stockUnit ?? item.unit?.trim() ?? 'UN');
      const entryNeedsReconciliation = !!entry && (
        Number(entry.quantity || 0) !== expectedStockQuantity ||
        normalizeLookup(entry.itemUnit) !== normalizeLookup(expectedStockUnit)
      );
      // Conversões já aplicadas corretamente não voltam para a fila; porém uma
      // conversão confirmada cuja entrada ainda está em CX/BD precisa ser
      // reconciliada sem recriar a nota e sem perder requisições históricas.
      if (conversionConfirmed && !entryNeedsReconciliation) continue;
      const blockers: string[] = [];
      if (!entry) blockers.push('A entrada original não possui vínculo técnico suficiente para correção automática.');
      const dependentMovementIds: string[] = [];
      if (entry) {
        const effectiveStockUnit = requestedStockUnit === undefined ? expectedStockUnit : (requestedStockUnit.trim() || 'PC');
        const sameStockUnit = normalizeLookup(entry.itemUnit) === normalizeLookup(effectiveStockUnit);
        const laterMovements = wh.movements.filter(movement =>
          movement.itemKey === entry.itemKey &&
          movement.id !== entry.id &&
          !movement.reversedById &&
          movement.type !== 'estorno' &&
          movement.createdAt > entry.createdAt,
        );
        const convertibleTypes = new Set<WarehouseMovementType>(['retirada', 'devolucao', 'perda', 'transferencia_saida', 'transferencia_entrada', 'ajuste_positivo', 'ajuste_negativo']);
        const incompatible = laterMovements.filter(movement =>
          normalizeLookup(movement.itemUnit) !== normalizeLookup(entry.itemUnit) ||
          (!convertibleTypes.has(movement.type) && !(sameStockUnit && movement.type === 'entrada')),
        );
        if (incompatible.length) blockers.push('Há movimentações posteriores em outra unidade ou outra entrada deste material; faça a conferência física antes de ajustar o saldo.');
        if (!sameStockUnit) dependentMovementIds.push(...laterMovements
          .filter(movement => convertibleTypes.has(movement.type) && normalizeLookup(movement.itemUnit) === normalizeLookup(entry.itemUnit))
          .map(movement => movement.id));
      }
      reviews.push({
        noteId: note.id,
        itemId: item.id,
        invoiceNumber: note.invoiceNumber,
        supplierName: note.supplierName,
        description: item.description,
        fiscalQuantity: Number(item.quantity || 0),
        fiscalUnit: item.unit?.trim() || 'UN',
        currentStockQuantity: entry ? Number(entry.quantity || 0) : fiscalItemStockQuantity(item),
        suggestedStockQuantity: expectedStockQuantity,
        suggestedStockUnit: expectedStockUnit,
        packaging: supplierPresentation ? 'fornecedor' : suggestion?.packaging ?? 'manual',
        dependentMovementIds,
        dependentMovementCount: dependentMovementIds.length,
        blockers,
        canCorrect: blockers.length === 0,
      });
    }
  }
  return reviews;
}

/** Confirma, com auditoria, a correção de uma embalagem histórica sem consumo posterior. */
export function confirmFiscalNotePackagingConversion(
  project: Project,
  noteId: string,
  itemId: string,
  actor?: WarehouseActorInput,
  stockUnit = 'PC',
  contentPerPackage?: number,
  allowManualCorrection = false,
): Project {
  const review = reviewFiscalNotePackagingConversions(project, allowManualCorrection ? { noteId, itemId } : undefined, stockUnit)
    .find(item => item.noteId === noteId && item.itemId === itemId);
  if (!review) throw new Error('Esta entrada não possui uma conversão histórica pendente.');
  if (!review.canCorrect) throw new Error(review.blockers[0] || 'A correção desta entrada exige conferência manual.');
  const p = ensureWarehouse(project);
  const wh = p.warehouse!;
  const note = wh.fiscalNotes.find(candidate => candidate.id === noteId)!;
  const originalItem = note.items.find(candidate => candidate.id === itemId)!;
  const itemKey = originalItem.itemKey ?? wh.movements.find(movement => movement.fiscalNoteId === noteId && movement.fiscalNoteItemId === itemId && movement.type === 'entrada' && !movement.reversedById)?.itemKey;
  if (!itemKey) throw new Error('A entrada original não possui material vinculado para correção.');
  const factor = Number(contentPerPackage ?? (review.suggestedStockQuantity / Number(originalItem.quantity || 1)));
  if (!Number.isFinite(factor) || factor <= 0) throw new Error('Informe uma quantidade válida de conteúdo por embalagem.');
  const convertedStockQuantity = Number(originalItem.quantity || 0) * factor;
  const confirmedAt = nowISO();
  const auditActor = normalizeWarehouseActor(actor);
  const convertedItem: WarehouseFiscalNoteItem = {
    ...originalItem,
    stockQuantity: convertedStockQuantity,
    stockUnit: stockUnit.trim() || 'PC',
    conversionFactor: factor,
    stockConversionStatus: 'confirmed',
    stockConversionPackaging: review.packaging,
    stockConversionConfirmedAt: confirmedAt,
    stockConversionConfirmedBy: auditActor,
  };
  const items = note.items.map(item => item.id === itemId ? convertedItem : item);
  const updatedNote = { ...note, items, updatedAt: confirmedAt, updatedBy: auditActor ?? note.updatedBy };
  const newUnitPrice = fiscalItemGlobalUnitPrice(convertedItem, updatedNote);
  const difference = convertedStockQuantity - review.currentStockQuantity;
  const dependentMovementIds = new Set(review.dependentMovementIds);
  const movements = wh.movements.map(movement => movement.fiscalNoteId === noteId && movement.fiscalNoteItemId === itemId && movement.type === 'entrada' && !movement.reversedById
    ? {
        ...movement,
        quantity: convertedStockQuantity,
        itemUnit: convertedItem.stockUnit!,
        unitPrice: newUnitPrice,
        updatedAt: confirmedAt,
        updatedBy: auditActor,
        notes: `${movement.notes || ''} Correção auditada de ${review.packaging}: ${review.currentStockQuantity} ${movement.itemUnit} para ${convertedStockQuantity} ${convertedItem.stockUnit}.`.trim(),
      }
    : dependentMovementIds.has(movement.id)
      ? {
          ...movement,
          quantity: trunc2(Number(movement.quantity || 0) * factor),
          itemUnit: convertedItem.stockUnit!,
          unitPrice: movement.unitPrice == null ? undefined : Number(movement.unitPrice) / factor,
          costSnapshot: movement.costSnapshot == null ? undefined : Number(movement.costSnapshot) / factor,
          updatedAt: confirmedAt,
          updatedBy: auditActor,
          notes: `${movement.notes || ''} Conversão auditada de unidade: ${review.packaging} × ${factor}.`.trim(),
        }
      : movement);
  const requisitions = wh.requisitions.map(requisition => {
    const items = requisition.items.map(item => !item.movementId || !dependentMovementIds.has(item.movementId)
      ? item
      : {
          ...item,
          quantity: trunc2(Number(item.quantity || 0) * factor),
          unit: convertedItem.stockUnit!,
          unitCostSnapshot: item.unitCostSnapshot == null ? undefined : Number(item.unitCostSnapshot) / factor,
        });
    return items.some((item, index) => item !== requisition.items[index])
      ? { ...requisition, items, updatedAt: confirmedAt, updatedBy: auditActor ?? requisition.updatedBy }
      : requisition;
  });
  const warehouseItems = wh.items.map(item => item.key !== itemKey ? item : {
    ...item,
    unit: convertedItem.stockUnit!,
    purchasedQuantity: trunc2(Number(item.purchasedQuantity || 0) + difference),
    unitPrice: newUnitPrice || item.unitPrice,
  });
  return setWh(p, {
    fiscalNotes: wh.fiscalNotes.map(candidate => candidate.id === noteId ? updatedNote : candidate),
    movements,
    requisitions,
    items: warehouseItems,
  });
}

export function fiscalNoteDuplicateKey(note: Pick<WarehouseFiscalNote, 'supplierCnpj' | 'invoiceNumber' | 'totalAmount'>): string | undefined {
  const cnpj = (note.supplierCnpj ?? '').replace(/\D/g, '');
  const invoiceNumber = normalizeFiscalNoteNumber(note.invoiceNumber);
  if (!cnpj || !invoiceNumber) return undefined;
  return `${cnpj}|${invoiceNumber}|${moneyCents(note.totalAmount)}`;
}

/** Procura uma nota já lançada com o mesmo CNPJ + número normalizado + valor total, ignorando ela mesma. */
export function findFiscalNoteDuplicate(
  project: Project,
  candidate: Pick<WarehouseFiscalNote, 'supplierCnpj' | 'invoiceNumber' | 'totalAmount' | 'id'>,
): WarehouseFiscalNote | undefined {
  const key = fiscalNoteDuplicateKey(candidate);
  if (!key) return undefined;
  return (project.warehouse?.fiscalNotes ?? []).find(n =>
    n.id !== candidate.id &&
    n.status === 'aprovada' &&
    fiscalNoteDuplicateKey(n) === key,
  );
}

export const FISCAL_DUPLICATE_RECONCILIATION_VERSION = 1;

export interface FiscalDuplicateReconciliationResult {
  project: Project;
  canceledNoteIds: string[];
  pendingNoteIds: string[];
  alreadyReconciled: boolean;
}

/**
 * Reconcilia uma única vez duplicidades históricas. Mantém a entrada mais
 * antiga e cancela as posteriores quando não há consumo que impeça o estorno.
 * Havendo referência posterior, preserva o histórico e registra a pendência
 * de ajuste para conferência do proprietário.
 */
export function reconcileFiscalNoteDuplicates(
  project: Project,
  actor?: WarehouseActorInput,
): FiscalDuplicateReconciliationResult {
  let next = ensureWarehouse(project);
  const warehouse = next.warehouse!;
  if ((warehouse.fiscalDuplicateReconciliationVersion ?? 0) >= FISCAL_DUPLICATE_RECONCILIATION_VERSION) {
    return { project: next, canceledNoteIds: [], pendingNoteIds: [], alreadyReconciled: true };
  }

  const groups = new Map<string, WarehouseFiscalNote[]>();
  for (const note of warehouse.fiscalNotes ?? []) {
    if (note.status !== 'aprovada') continue;
    const key = fiscalNoteDuplicateKey(note);
    if (!key) continue;
    groups.set(key, [...(groups.get(key) ?? []), note]);
  }

  const canceledNoteIds: string[] = [];
  const pendingNoteIds: string[] = [];
  for (const [key, group] of groups) {
    if (group.length < 2) continue;
    const ordered = [...group].sort((left, right) =>
      (left.createdAt || left.stockPostedAt || '').localeCompare(right.createdAt || right.stockPostedAt || '') || left.id.localeCompare(right.id),
    );
    const kept = ordered[0];
    for (const duplicate of ordered.slice(1)) {
      const reason = `Duplicidade fiscal automática: mesma chave normalizada ${key}; mantida a entrada ${kept.invoiceNumber || kept.id}.`;
      const result = cancelFiscalNote(next, duplicate.id, { reason, actor });
      if (result.canceled) {
        canceledNoteIds.push(duplicate.id);
        next = logToProject(result.project, {
          ...normalizeWarehouseActor(actor),
          entityType: 'warehouse_fiscal_note', entityId: duplicate.id, action: 'rejected',
          title: `Entrada duplicada ${duplicate.invoiceNumber || duplicate.id} cancelada automaticamente`,
          description: reason,
          before: { status: 'aprovada', duplicateOf: kept.id },
          after: { status: 'cancelada', duplicateOf: kept.id },
          metadata: { duplicateKey: key, keptNoteId: kept.id, reconciliationVersion: FISCAL_DUPLICATE_RECONCILIATION_VERSION },
        });
      } else {
        pendingNoteIds.push(duplicate.id);
        next = logToProject(result.project, {
          ...normalizeWarehouseActor(actor),
          entityType: 'warehouse_fiscal_note', entityId: duplicate.id, action: 'updated',
          title: `Ajuste de duplicidade pendente para a nota ${duplicate.invoiceNumber || duplicate.id}`,
          description: `A nota é duplicada da entrada ${kept.invoiceNumber || kept.id}, mas possui histórico posterior que impede estorno automático. ${result.blockers.join(' ')}`,
          metadata: { duplicateKey: key, keptNoteId: kept.id, blockers: result.blockers, reconciliationVersion: FISCAL_DUPLICATE_RECONCILIATION_VERSION },
        });
      }
    }
  }
  next = setWh(next, { fiscalDuplicateReconciliationVersion: FISCAL_DUPLICATE_RECONCILIATION_VERSION });
  return { project: next, canceledNoteIds, pendingNoteIds, alreadyReconciled: false };
}

const STOPWORDS = new Set([
  'de','da','do','das','dos','para','com','em','e','a','o','tipo','ref',
]);
const ABBREV: Record<string, string> = {
  sold: 'soldavel',
  solda: 'soldavel',
  pvc: 'pvc',
  un: '',
  und: '',
  pc: '',
  pcs: '',
};

function tokenize(value: string): string[] {
  return normalizeLookup(value)
    .split(/\s+/)
    .map(t => ABBREV[t] ?? t)
    .filter(t => t && !STOPWORDS.has(t));
}

/**
 * Encontra o material do almoxarifado mais provável para a descrição/unidade do item da NF.
 * Retorna a chave do material e o score (0..1). Considera empate em unidade como bônus.
 */
export function findMaterialMatch(
  project: Project,
  description: string,
  unit?: string,
  productCode?: string,
): { key: string; score: number; description: string; unit: string } | null {
  const rows = computeWarehouseRows(project, { materialOnly: true, confirmedOnly: true, includeManual: true });
  if (rows.length === 0) return null;
  const productCodeKey = normalizeProductCode(productCode);
  if (productCodeKey) {
    const exact = rows.find(row => normalizeProductCode(row.code) === productCodeKey);
    if (exact) return { key: exact.key, score: 1, description: exact.description, unit: exact.unit };
  }
  const a = new Set(tokenize(description));
  if (a.size === 0) return null;
  const unitNorm = normalizeLookup(unit ?? '');
  let best: { key: string; score: number; description: string; unit: string } | null = null;
  for (const row of rows) {
    const b = new Set(tokenize(row.description));
    if (b.size === 0) continue;
    let inter = 0;
    for (const t of a) if (b.has(t)) inter += 1;
    const union = a.size + b.size - inter;
    if (!union) continue;
    let score = inter / union;
    if (unitNorm && normalizeLookup(row.unit) === unitNorm) score += 0.05;
    if (!best || score > best.score) {
      best = { key: row.key, score, description: row.description, unit: row.unit };
    }
  }
  return best;
}

export function upsertWarehouseProjectMaterialLink(
  project: Project,
  input: Omit<WarehouseProjectMaterialLink, 'id' | 'createdAt' | 'createdBy' | 'updatedAt' | 'updatedBy'>,
  actor?: WarehouseActorInput,
): Project {
  const p = ensureWarehouse(project);
  const wh = p.warehouse!;
  const conversionFactor = Number(input.conversionFactor);
  if (!input.warehouseItemKey || !input.projectMaterialKey) throw new Error('Selecione o material e o insumo previsto.');
  if (!(conversionFactor > 0)) throw new Error('O fator de conversão deve ser maior que zero.');
  const auditActor = normalizeWarehouseActor(actor);
  const timestamp = nowISO();
  const existing = (wh.materialLinks ?? []).find(link =>
    link.warehouseItemKey === input.warehouseItemKey && link.projectMaterialKey === input.projectMaterialKey,
  );
  const link: WarehouseProjectMaterialLink = existing
    ? { ...existing, ...input, conversionFactor, updatedAt: timestamp, updatedBy: auditActor ?? existing.updatedBy }
    : { ...input, conversionFactor, id: uid(), createdAt: timestamp, createdBy: auditActor };
  const materialLinks = existing
    ? (wh.materialLinks ?? []).map(current => current.id === existing.id ? link : current)
    : [...(wh.materialLinks ?? []), link];
  return setWh(p, { materialLinks });
}

export function unlinkWarehouseProjectMaterial(
  project: Project,
  linkId: string,
  actor?: WarehouseActorInput,
): Project {
  const p = ensureWarehouse(project);
  const wh = p.warehouse!;
  const materialLinks = (wh.materialLinks ?? []).filter(link => link.id !== linkId);
  if (materialLinks.length === (wh.materialLinks ?? []).length) return p;
  const timestamp = nowISO();
  const auditActor = normalizeWarehouseActor(actor);
  return setWh(p, {
    materialLinks,
    items: wh.items.map(item => item.key === (wh.materialLinks ?? []).find(link => link.id === linkId)?.warehouseItemKey
      ? { ...item, updatedAt: timestamp, updatedBy: auditActor }
      : item),
  });
}

/** Histórico de compras de um material a partir dos movimentos de entrada da obra. */
export interface MaterialPurchaseHistoryEntry {
  movementId: string;
  itemKey: string;
  itemDescription: string;
  date: string;
  invoiceNumber?: string;
  supplierName?: string;
  quantity: number;
  unit?: string;
  unitPrice?: number;
  totalPrice?: number;
  attachment?: WarehouseAttachment;
  noteId?: string;
}

export function getMaterialPurchaseHistory(project: Project, itemKey: string | readonly string[]): MaterialPurchaseHistoryEntry[] {
  const wh = project.warehouse;
  if (!wh) return [];
  const itemKeys = new Set(typeof itemKey === 'string' ? [itemKey] : itemKey);
  const notesById = new Map((wh.fiscalNotes ?? []).map(note => [note.id, note]));
  const notesByNumber = new Map<string, WarehouseFiscalNote>();
  for (const n of wh.fiscalNotes ?? []) {
    if (n.invoiceNumber) notesByNumber.set(n.invoiceNumber.trim(), n);
  }
  return (wh.movements ?? [])
    .filter(m => itemKeys.has(m.itemKey) && !m.reversedById && (m.type === 'entrada' || m.type === 'devolucao' || m.type === 'ajuste_positivo'))
    .map(m => {
      const linkedNote = (m.fiscalNoteId ? notesById.get(m.fiscalNoteId) : undefined)
        ?? (m.invoiceNumber ? notesByNumber.get(m.invoiceNumber.trim()) : undefined);
      const noteItem = m.fiscalNoteItemId
        ? linkedNote?.items.find(item => item.id === m.fiscalNoteItemId)
        : linkedNote?.items.find(item => item.itemKey === m.itemKey);
      // Em apresentações convertidas, o preço da unidade fiscal não é o preço físico.
      const unitPrice = m.unitPrice ?? (noteItem?.unit === m.itemUnit && noteItem.quantity === m.quantity ? noteItem.unitPrice : undefined);
      return {
        movementId: m.id,
        itemKey: m.itemKey,
        itemDescription: m.itemDescription,
        date: m.date,
        invoiceNumber: m.invoiceNumber ?? linkedNote?.invoiceNumber,
        supplierName: linkedNote?.supplierName,
        quantity: m.quantity,
        unit: m.itemUnit,
        unitPrice,
        totalPrice: unitPrice != null ? unitPrice * m.quantity : undefined,
        attachment: m.attachments?.[0] ?? linkedNote?.attachment,
        noteId: linkedNote?.id,
      };
    })
    .sort((a, b) => b.date.localeCompare(a.date) || a.movementId.localeCompare(b.movementId));
}

export interface FiscalMaterialLinkIssue {
  noteId: string;
  noteItemId: string;
  invoiceNumber?: string;
  description: string;
  unit: string;
  quantity: number;
  currentItemKey: string;
  currentDescription: string;
  targetItemKey?: string;
  blockers: string[];
}

/** Levantamento somente leitura dos itens lançados sob outra identidade física. */
export function reviewFiscalMaterialLinks(project: Project): FiscalMaterialLinkIssue[] {
  const wh = project.warehouse;
  if (!wh) return [];
  const rows = computeWarehouseRows(project, { includeManual: true, includeArchived: true });
  const rowsByKey = new Map(rows.map(row => [row.key, row] as const));
  const configsByKey = new Map(wh.items.map(item => [item.key, item] as const));
  const groupSourceCounts = new Map<string, number>();
  for (const item of wh.items) if (item.groupedWithKey) {
    groupSourceCounts.set(item.groupedWithKey, (groupSourceCounts.get(item.groupedWithKey) ?? 0) + 1);
  }
  const groupedUnits = new Map<string, string>();
  for (const source of wh.items) {
    const target = source.groupedWithKey ? configsByKey.get(source.groupedWithKey) : undefined;
    if (!target || source.key === target.key || source.archivedAt || target.archivedAt
      || target.groupedWithKey || groupSourceCounts.has(source.key) || groupSourceCounts.get(target.key) !== 1) continue;
    const unit = normalizeFiscalMaterialText(source.unit);
    if (!unit || unit !== normalizeFiscalMaterialText(target.unit)) continue;
    groupedUnits.set(source.key, unit);
    groupedUnits.set(target.key, unit);
  }
  const result: FiscalMaterialLinkIssue[] = [];
  for (const note of wh.fiscalNotes ?? []) {
    if (note.status !== 'aprovada') continue;
    for (const item of note.items) {
      const entries = wh.movements.filter(movement => movement.fiscalNoteId === note.id
        && movement.fiscalNoteItemId === item.id && movement.type === 'entrada' && !movement.reversedById);
      if (!entries.length) continue;
      const entry = entries[0];
      const current = rowsByKey.get(entry.itemKey);
      const sourceConfig = wh.items.find(config => config.key === entry.itemKey);
      const identity = fiscalItemLookup(item);
      if (current && fiscalItemLookup({ description: current.description, unit: current.unit }) === identity) continue;
      const approval = item.materialEquivalence;
      if (current && approval?.itemKey === entry.itemKey
        && fiscalItemLookup({ description: approval.description, unit: approval.unit }) === identity
        && normalizeFiscalMaterialText(approval.unit) === normalizeFiscalMaterialText(entry.itemUnit)
        && normalizeFiscalMaterialText(approval.unit) === normalizeFiscalMaterialText(current.unit)) continue;
      // Agrupar é a confirmação manual de que os cadastros e suas entradas
      // representam o mesmo produto. A equivalência vale enquanto o par existir.
      const groupedUnit = groupedUnits.get(entry.itemKey);
      if (current && groupedUnit && entries.length === 1 && item.itemKey === entry.itemKey
        && normalizeFiscalMaterialText(fiscalItemStockUnit(item)) === groupedUnit
        && normalizeFiscalMaterialText(entry.itemUnit) === groupedUnit
        && normalizeFiscalMaterialText(current.unit) === groupedUnit) continue;
      const candidates = rows.filter(row => row.key !== entry.itemKey
        && fiscalItemLookup({ description: row.description, unit: row.unit }) === identity);
      const blockers: string[] = [];
      if (entries.length !== 1 || item.itemKey !== entry.itemKey) blockers.push('Vínculo ou movimento da nota ambíguo.');
      if (!current) blockers.push('Material de origem não localizado.');
      if (!sourceConfig || Number(sourceConfig.purchasedQuantity || 0) < entry.quantity) {
        blockers.push('Quantidade comprada do material antigo precisa ser conciliada.');
      }
      if (candidates.length > 1) blockers.push('Mais de um material de destino com a mesma descrição e unidade.');
      if (candidates[0]?.archived) blockers.push('Material de destino arquivado.');
      if (balanceFor(wh, entry.itemKey) < entry.quantity) blockers.push('A separação deixaria o material antigo com saldo negativo.');
      result.push({ noteId: note.id, noteItemId: item.id, invoiceNumber: note.invoiceNumber,
        description: item.description, unit: fiscalItemStockUnit(item), quantity: entry.quantity,
        currentItemKey: entry.itemKey, currentDescription: current?.description ?? entry.itemDescription,
        targetItemKey: candidates.length === 1 ? candidates[0].key : undefined, blockers });
    }
  }
  return result;
}

/** Confirma um vínculo físico deliberado, sem alterar a NF ou os movimentos. */
export function confirmFiscalMaterialEquivalence(project: Project, noteId: string, noteItemId: string, actor?: WarehouseActorInput): Project {
  const p = ensureWarehouse(project);
  const wh = p.warehouse!;
  const issue = reviewFiscalMaterialLinks(p).find(row => row.noteId === noteId && row.noteItemId === noteItemId);
  if (!issue) return p;
  const note = wh.fiscalNotes?.find(row => row.id === noteId);
  const item = note?.items.find(row => row.id === noteItemId);
  const entry = wh.movements.find(row => row.fiscalNoteId === noteId && row.fiscalNoteItemId === noteItemId
    && row.type === 'entrada' && !row.reversedById);
  if (!note || !item || !entry || !wh.items.some(config => config.key === entry.itemKey)
    || item.itemKey !== entry.itemKey || issue.blockers.some(blocker => blocker.includes('ambíguo'))) {
    throw new Error('O vínculo da entrada está ambíguo; revise a nota antes de confirmar equivalência.');
  }
  if (normalizeFiscalMaterialText(issue.unit) !== normalizeFiscalMaterialText(entry.itemUnit)
    || normalizeFiscalMaterialText(issue.unit) !== normalizeFiscalMaterialText(wh.items.find(config => config.key === entry.itemKey)?.unit)) {
    throw new Error('Unidades diferentes não podem ser declaradas equivalentes.');
  }
  const timestamp = nowISO();
  const auditActor = normalizeWarehouseActor(actor);
  const fiscalNotes = wh.fiscalNotes!.map(row => row.id !== noteId ? row : {
    ...row, updatedAt: timestamp, updatedBy: auditActor ?? row.updatedBy,
    items: row.items.map(current => current.id !== noteItemId ? current : {
      ...current, materialEquivalence: { itemKey: entry.itemKey, description: current.description,
        unit: issue.unit, confirmedAt: timestamp, confirmedBy: auditActor },
    }),
  });
  return logToProject(setWh(p, { fiscalNotes }), {
    entityType: 'warehouse_fiscal_note', entityId: noteId, action: 'updated',
    title: `Equivalência de material da NF ${note.invoiceNumber || noteId} confirmada`,
    description: `${item.description} foi conferido como ${issue.currentDescription}; movimentos e saldos preservados.`,
    userId: auditActor?.userId, userName: auditActor?.userName, userEmail: auditActor?.userEmail,
    before: { noteItemId, itemKey: entry.itemKey, materialEquivalence: item.materialEquivalence },
    after: { noteItemId, itemKey: entry.itemKey, materialEquivalence: fiscalNotes.find(row => row.id === noteId)?.items.find(row => row.id === noteItemId)?.materialEquivalence },
    metadata: { operation: 'warehouse_fiscal_material_equivalence' },
  });
}

/** Agrupa a apresentação de dois cadastros sem reatribuir o histórico de estoque. */
export function groupWarehouseMaterials(project: Project, sourceKey: string, targetKey: string): Project {
  const p = ensureWarehouse(project);
  const wh = p.warehouse!;
  if (sourceKey === targetKey) throw new Error('Selecione dois materiais distintos.');
  const source = wh.items.find(item => item.key === sourceKey);
  const target = wh.items.find(item => item.key === targetKey);
  if (!source || !target || source.archivedAt || target.archivedAt) throw new Error('Selecione materiais ativos.');
  if (normalizeFiscalMaterialText(source.unit) !== normalizeFiscalMaterialText(target.unit)) throw new Error('As unidades dos materiais precisam coincidir.');
  if (target.groupedWithKey || source.groupedWithKey || wh.items.some(item => item.groupedWithKey === sourceKey || item.groupedWithKey === targetKey)) {
    throw new Error('Desfaça o agrupamento atual antes de reagrupar este material.');
  }
  const items = wh.items.map(item => item.key === sourceKey ? { ...item, groupedWithKey: targetKey } : item);
  // O domínio catalog rejeita auditorias do cliente e grava sua própria auditoria na RPC.
  return setWh(p, { items });
}

export function ungroupWarehouseMaterial(project: Project, sourceKey: string): Project {
  const p = ensureWarehouse(project);
  const wh = p.warehouse!;
  const source = wh.items.find(item => item.key === sourceKey);
  if (!source?.groupedWithKey) return p;
  const items = wh.items.map(item => item.key === sourceKey ? { ...item, groupedWithKey: undefined } : item);
  return setWh(p, { items });
}

/** Uma correção por transação: estorna a entrada antiga e lança no material certo. */
export function correctFiscalMaterialLink(project: Project, noteId: string, noteItemId: string, actor?: WarehouseActorInput): Project {
  const p = ensureWarehouse(project);
  const issue = reviewFiscalMaterialLinks(p).find(row => row.noteId === noteId && row.noteItemId === noteItemId);
  if (!issue) return p; // repetição após confirmação não duplica o estoque
  if (issue.blockers.length) throw new Error(issue.blockers.join(' '));
  const wh = p.warehouse!;
  const note = wh.fiscalNotes.find(row => row.id === noteId)!;
  const item = note.items.find(row => row.id === noteItemId)!;
  const entry = wh.movements.find(row => row.fiscalNoteId === noteId && row.fiscalNoteItemId === noteItemId
    && row.type === 'entrada' && !row.reversedById)!;
  const timestamp = nowISO();
  const auditActor = normalizeWarehouseActor(actor);
  const destinationKey = issue.targetItemKey ?? `warehouse-nf|${uid()}`;
  const reversalId = uid();
  const replacementId = uid();
  const correctedEntry: WarehouseMovement = {
    ...entry, id: replacementId, createdAt: timestamp, createdBy: auditActor,
    updatedAt: undefined, updatedBy: undefined, reversedById: undefined,
    itemKey: destinationKey, itemCode: item.productCode?.trim() || undefined,
    itemDescription: item.description.trim(), itemUnit: issue.unit,
    notes: `Entrada da NF ${note.invoiceNumber || note.id} corrigida do movimento ${entry.id}.`,
  };
  const reversal: WarehouseMovement = {
    id: reversalId, createdAt: timestamp, createdBy: auditActor, type: 'estorno', date: todayISO(),
    itemKey: entry.itemKey, itemCode: entry.itemCode, itemDescription: entry.itemDescription,
    itemUnit: entry.itemUnit, quantity: entry.quantity, unitPrice: entry.unitPrice,
    fiscalNoteId: noteId, fiscalNoteItemId: noteItemId, invoiceNumber: note.invoiceNumber,
    reversesId: entry.id, notes: `Correção de vínculo da NF ${note.invoiceNumber || note.id}.`,
  };
  const items = wh.items.map(config => {
    if (config.key === entry.itemKey) return { ...config,
      purchasedQuantity: trunc2(Number(config.purchasedQuantity || 0) - entry.quantity) };
    if (config.key === destinationKey) return { ...config,
      purchasedQuantity: trunc2(Number(config.purchasedQuantity || 0) + entry.quantity) };
    return config;
  });
  if (!issue.targetItemKey) items.push({ key: destinationKey, code: item.productCode?.trim() || undefined,
    description: item.description.trim(), unit: issue.unit, manualItem: true, purchasedQuantity: entry.quantity,
    plannedQuantity: 0, purchaseGroupId: item.purchaseGroupId, unitPrice: entry.unitPrice });
  const fiscalNotes = wh.fiscalNotes.map(row => row.id !== noteId ? row : {
    ...row, updatedAt: timestamp, updatedBy: auditActor ?? row.updatedBy,
    items: row.items.map(current => current.id !== noteItemId ? current : { ...current, itemKey: destinationKey,
      linkStatus: 'vinculado' as const, linkSource: 'manual' as const, linkConfidence: 1 }),
  });
  const movements = [...wh.movements.map(row => row.id === entry.id
    ? { ...row, reversedById: reversalId, updatedAt: timestamp, updatedBy: auditActor } : row), reversal, correctedEntry];
  const updated = setWh(p, { items, fiscalNotes, movements });
  return logToProject(updated, {
    entityType: 'warehouse_fiscal_note', entityId: noteId, action: 'updated',
    title: `Vínculo de material da NF ${note.invoiceNumber || noteId} corrigido`,
    description: `${item.description}: entrada de ${entry.quantity} ${issue.unit} separada de ${issue.currentDescription}.`,
    userId: auditActor?.userId, userName: auditActor?.userName, userEmail: auditActor?.userEmail,
    before: { noteItemId, itemKey: entry.itemKey, movementId: entry.id },
    after: { noteItemId, itemKey: destinationKey, movementId: replacementId },
    metadata: { operation: 'warehouse_fiscal_material_link_correction', reversalId },
  });
}

/**
 * Sugere vínculo de material para itens da NF SEM mutar a lista de materiais
 * do almoxarifado. Usado em upload/conferência — só persiste no aprovar.
 * Reutiliza somente uma descrição e unidade de estoque idênticas após
 * normalização. Códigos da NF são próprios do fornecedor e não identificam
 * o material físico da obra.
 */
export function suggestFiscalNoteItemLinks(
  project: Project,
  items: WarehouseFiscalNoteItem[],
  _supplierCnpj?: string,
): WarehouseFiscalNoteItem[] {
  const rows = computeWarehouseRows(project, { materialOnly: true, confirmedOnly: true, includeManual: true });
  const rowsByKey = new Map(rows.map(r => [r.key, r] as const));
  const byLookup = new Map<string, string[]>();
  for (const r of rows) {
    const lookup = fiscalItemLookup({ description: r.description, unit: r.unit });
    byLookup.set(lookup, [...(byLookup.get(lookup) ?? []), r.key]);
  }

  return items.map(item => {
    const lookup = fiscalItemLookup(item);
    if (item.itemKey && rowsByKey.has(item.itemKey)
      && fiscalItemLookup({ description: rowsByKey.get(item.itemKey)!.description, unit: rowsByKey.get(item.itemKey)!.unit }) === lookup
      && item.linkStatus === 'vinculado') {
      return item;
    }
    const productCode = item.productCode?.trim() || undefined;
    const matches = byLookup.get(lookup) ?? [];
    if (matches.length === 1) {
      return { ...item, productCode, itemKey: matches[0], linkStatus: 'auto' as FiscalItemLinkStatus, linkSource: 'descricao' as const, linkConfidence: 1 };
    }
    return { ...item, productCode, itemKey: undefined, linkStatus: 'pendente' as FiscalItemLinkStatus,
      linkSource: matches.length ? undefined : 'novo' as const, linkConfidence: matches.length ? 0 : 1 };
  });
}

/** Soma dos valores das parcelas/faturas. */
export function sumFiscalInvoices(invoices?: FiscalInvoiceEntry[]): number {
  if (!invoices?.length) return 0;
  return trunc2(invoices.reduce((s, i) => s + (Number(i.amount) || 0), 0));
}

/** Gera id para nova fatura/parcela. */
export function newInvoiceEntry(partial?: Partial<FiscalInvoiceEntry>): FiscalInvoiceEntry {
  return {
    id: uid(),
    number: partial?.number,
    dueDate: partial?.dueDate,
    amount: Number(partial?.amount ?? 0) || 0,
    paymentMethod: partial?.paymentMethod,
    status: partial?.status ?? 'aberta',
    notes: partial?.notes,
  };
}
