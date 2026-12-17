import type { ProductionQuantityDetail, MeasurementStatus, SavedMeasurement, ContractInfo } from '@/types/project';
import type { TakeoffCatalogPlan, TakeoffMeasure } from './planTakeoff';
import { measureUnit, quantity } from './planTakeoff';
import { detailTotal, roundMeasurementQuantity, withDetailValue, type DetailField } from './productionQuantityDetails';
import { calculateMeasurementLine, reconcileMeasurementAmounts } from './measurementCalculations';
import { calculateLineTotal, sumMoney, trunc2 } from './financialEngine';
import { nextMeasurementPeriod } from './measurementPeriodSequence';
import type { MeasurementOperationalMetadata } from './measurementOperational';

/** This aggregate is deliberately outside Project and its global autosave/undo. */
export interface MeasuredService {
  id: string; item: string; description: string; unit: string; contracted: number;
  code?: string; bank?: string;
  priceNoBDI: number; priceWithBDI: number; bdi: number; importedPrice: boolean;
  chapterId: string; chapter: string; path: string; sourceTaskId?: string; sourceBudgetId?: string;
  additiveId?: string; additiveVersion?: number; availableFromNumber: number;
  additiveAdjustments?: { additiveId: string; additiveVersion: number; compositionId: string; firstNumber: number; net: number; valueDeltaWithBDI: number; valueDeltaNoBDI: number }[];
}
export interface MeasuredRow extends ProductionQuantityDetail {
  origin?: { logId?: string; date?: string; kind: 'daily' | 'period' | 'snapshot' | 'manual' | 'fiscal_proposal'; originalRowId?: string };
}
export interface MeasuredEntry { projectId: string; measurementId: string; serviceId: string; rows: MeasuredRow[] }
export interface MeasuredBulletin { projectName: string; contract: ContractInfo; issueDate: string; fiscalAdjustmentCents?: number; itemGlosas?: Record<string, number> }
export interface MeasuredPeriod {
  id: string; number: number; startDate: string; endDate: string; status: MeasurementStatus; editUnlocked?: boolean;
  originalSnapshot?: SavedMeasurement; frozen?: MonthlyLine[];
  bulletin?: MeasuredBulletin;
}
export interface MonthlyLine {
  service: MeasuredService; qty: number; prior: number; accumulated: number; balance: number;
  financial: ReturnType<typeof calculateMeasurementLine>;
}
export interface MeasurementAudit {
  lifecycle?: { kind: 'delete' | 'restore'; measurementId: string; reason: string; sourceAuditId?: string };
  /** Compact server-confirmed lifecycle evidence; legacy events retain beforePeriods/afterPeriods. */
  periodDelta?: { kind: 'create' | 'delete' | 'restore' | 'submit' | 'approve'; periodId: string;
    beforePeriod?: MeasuredPeriod; afterPeriod?: MeasuredPeriod; beforeStatus?: MeasurementStatus; afterStatus?: MeasurementStatus };
  id: string; at: string; actor: { id: string; name: string }; action: string;
  affected: { measurementId: string; serviceId: string }[];
  before: MeasuredEntry[]; after: MeasuredEntry[];
  beforePlans?: TakeoffCatalogPlan[]; afterPlans?: TakeoffCatalogPlan[];
  planDelta?: { kind: 'add' | 'update' | 'archive'; planId: string; beforePlan?: TakeoffCatalogPlan; afterPlan?: TakeoffCatalogPlan };
  beforePeriods?: MeasuredPeriod[]; afterPeriods?: MeasuredPeriod[];
  beforeServices?: MeasuredService[]; afterServices?: MeasuredService[];
  additiveFirstNumber?: number;
  bulletinChange?: { measurementId: string; before: { number: number; bulletin: MeasuredBulletin }; after: { number: number; bulletin: MeasuredBulletin } };
}
export interface MeasurementWorkspace {
  operational?: MeasurementOperationalMetadata;
  schema: 1; projectId: string; projectName: string; revision: number;
  contract?: ContractInfo; services: MeasuredService[]; periods: MeasuredPeriod[];
  entries: MeasuredEntry[]; plans: TakeoffCatalogPlan[]; audit: MeasurementAudit[];
  importedKeys: string[]; backupId: string;
}
export interface MeasurementActor { id: string; name: string; canEdit: boolean; canReview?: boolean }
export const measurementStatusLabels: Record<MeasurementStatus, string> = { draft: 'Rascunho', generated: 'Em preenchimento', in_review: 'Em análise fiscal', approved: 'Aprovada', rejected: 'Em revisão' };
export interface Destination { measurementId: string; serviceId: string; rowId: string; field: DetailField }
export interface MeasurementClipboard {
  mode: 'copy' | 'cut' | 'reference'; projectId: string; unit: string;
  source: { measurementId: string; serviceId: string; rowId: string }; snapshot: MeasuredRow;
}
export const sourceFields = ['multiplierSource', 'source', 'dimensionCSource', 'dimensionDSource'] as const;
export const sourceField = (field: DetailField) => sourceFields[['multiplier', 'measuredQuantity', 'dimensionC', 'dimensionD'].indexOf(field)];
const json = (value: unknown) => JSON.stringify(value);
// PostgreSQL jsonb reorders object keys. Fiscal snapshots are compared by
// value so a confirmed cloud reload does not look like a fresh proposal.
const sameData = (left: unknown, right: unknown): boolean => {
  if (left === right) return true;
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left) || Array.isArray(right)) return Array.isArray(left) && Array.isArray(right)
    && left.length === right.length && left.every((item, index) => sameData(item, right[index]));
  const a = left as Record<string, unknown>, b = right as Record<string, unknown>;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key => Object.prototype.hasOwnProperty.call(b, key) && sameData(a[key], b[key]));
};
export const isPeriodLocked = (p: MeasuredPeriod) => p.status === 'approved' || p.status === 'rejected' && !p.editUnlocked;
export const entryFor = (w: MeasurementWorkspace, measurementId: string, serviceId: string): MeasuredEntry =>
  w.entries.find(e => e.measurementId === measurementId && e.serviceId === serviceId) ?? { projectId: w.projectId, measurementId, serviceId, rows: [] };
export const newMeasuredRow = (id: string = crypto.randomUUID()): MeasuredRow => ({ id, comment: '', location: '', formula: 'STANDARD', multiplier: 0, measuredQuantity: 0, dimensionC: 0, dimensionD: 0 });
export const entryQuantity = (w: MeasurementWorkspace, measurementId: string, serviceId: string) => detailTotal(entryFor(w, measurementId, serviceId).rows);

export function isItemGlosas(value: unknown): value is Record<string, number> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && Object.entries(value).every(([serviceId, quantity]) => serviceId.length > 0
      && typeof quantity === 'number' && Number.isFinite(quantity) && quantity < 0);
}

function measurementServiceTerms(service: MeasuredService, number: number, unitWithBDI: number, unitNoBDI: number) {
  const adjustments = service.additiveAdjustments ?? [];
  const active = adjustments.filter(adjustment => adjustment.firstNumber <= number);
  const quantity = service.contracted - adjustments
    .filter(adjustment => adjustment.firstNumber > number)
    .reduce((sum, adjustment) => sum + adjustment.net, 0);
  const originalQuantity = quantity - active.reduce((sum, adjustment) => sum + adjustment.net, 0);
  const contractWithBDI = active.length || service.importedPrice ? service.priceWithBDI : unitWithBDI;
  const contractNoBDI = active.length || service.importedPrice ? service.priceNoBDI : unitNoBDI;
  return {
    active, quantity,
    withBDI: sumMoney([calculateLineTotal(contractWithBDI, originalQuantity), ...active.map(adjustment => adjustment.valueDeltaWithBDI)]),
    noBDI: sumMoney([calculateLineTotal(contractNoBDI, originalQuantity), ...active.map(adjustment => adjustment.valueDeltaNoBDI)]),
  };
}

export function monthlyLines(w: MeasurementWorkspace, measurementId: string): MonthlyLine[] {
  const period = w.periods.find(p => p.id === measurementId);
  if (!period) throw new Error('Medição não encontrada.');
  // A submission is an archived proposal. Only fiscal approval freezes the working sheet.
  if (period.status === 'approved' && period.frozen) return structuredClone(period.frozen);
  const earlier = w.periods.filter(p => p.number < period.number).sort((a, b) => a.number - b.number);
  const previous = earlier.at(-1);
  const previousFrozen = new Map(previous?.status === 'approved' ? previous.frozen?.map(line => [line.service.id, line.financial]) : []);
  return w.services.filter(s => s.availableFromNumber <= period.number).map(service => {
    const measured = entryQuantity(w, measurementId, service.id);
    const glosa = period.bulletin?.itemGlosas?.[service.id] ?? 0;
    const qty = measured + glosa;
    const prior = earlier.reduce((sum, p) => sum + (p.status === 'approved' ? p.frozen?.find(l => l.service.id === service.id)?.qty ?? (entryQuantity(w, p.id, service.id) + (p.bulletin?.itemGlosas?.[service.id] ?? 0)) : entryQuantity(w, p.id, service.id) + (p.bulletin?.itemGlosas?.[service.id] ?? 0)), 0);
    const line = calculateMeasurementLine({ quantityContracted: service.contracted, quantityPeriod: measured, fiscalGlosaQuantity: glosa, quantityPriorAccum: prior, unitPriceNoBDI: service.priceNoBDI, bdiPercent: service.bdi });
    const { unitPriceWithBDI, unitPriceNoBDI } = line;
    const contract = measurementServiceTerms(service, period.number, unitPriceWithBDI, unitPriceNoBDI);
    const priorContract = previous && contract.active.some(adjustment => adjustment.firstNumber > previous.number)
      ? measurementServiceTerms(service, previous.number, unitPriceWithBDI, unitPriceNoBDI) : contract;
    const contracted = contract.quantity;
    const periodService = contract.active.length === (service.additiveAdjustments?.length ?? 0) ? service : { ...service, contracted };
    if (periodService !== service) {
      if (contract.active.length) periodService.additiveAdjustments = contract.active;
      else delete periodService.additiveAdjustments;
    }
    line.quantityBalance = Math.max(0, contracted - line.quantityCurrentAccum);
    const percent = contracted > 0 ? (line.quantityCurrentAccum / contracted) * 100 : 0;
    line.percentExecuted = trunc2(percent);
    const financial = reconcileMeasurementAmounts(line, contract, prior, priorContract, previousFrozen.get(service.id));
    return { service: periodService, qty, prior, accumulated: financial.quantityCurrentAccum, balance: financial.quantityBalance, financial };
  });
}
export const monthlyTotal = (w: MeasurementWorkspace, id: string) => sumMoney(monthlyLines(w, id).map(l => l.financial.totalPeriod));
export function additiveQuantityExcesses(w: MeasurementWorkspace, id: string): MonthlyLine[] {
  const number = w.periods.find(p => p.id === id)?.number;
  if (number == null) return [];
  return monthlyLines(w, id).filter(line => line.service.additiveAdjustments?.some(adjustment => adjustment.firstNumber <= number)
    && line.accumulated > line.service.contracted + 1e-8);
}

/** A second send is useful only after the proposal or its evidence changed. */
export function fiscalSubmissionCurrent(w: MeasurementWorkspace, id: string): boolean {
  const period = w.periods.find(p => p.id === id);
  if (period?.status !== 'in_review') return false;
  const changedAfter = (event: MeasurementAudit) => event.affected.some(target => target.measurementId === id)
    || event.bulletinChange?.measurementId === id || !!event.beforePlans || !!event.afterPlans || !!event.planDelta
    || ((!!event.beforeServices || !!event.afterServices)
      && (event.additiveFirstNumber == null || event.additiveFirstNumber <= period.number))
    || event.periodDelta?.periodId === id
    || (!!event.beforePeriods && !sameData(event.beforePeriods.find(p => p.id === id), event.afterPeriods?.find(p => p.id === id)));
  if (w.operational) {
    const fiscal = w.operational.fiscal[id];
    return !!fiscal?.submittedVersion && !fiscal.changedSinceSubmission && !w.audit.some(changedAfter);
  }
  let index = -1;
  for (let i = w.audit.length - 1; i >= 0; i--) {
    const event = w.audit[i];
    if (event.action === 'Enviar para fiscalização' && (event.periodDelta?.kind === 'submit'
      && event.periodDelta.periodId === id && event.periodDelta.afterStatus === 'in_review'
      || event.afterPeriods?.some(p => p.id === id && p.status === 'in_review'))) {
      index = i;
      break;
    }
  }
  if (index < 0) {
    // An already-submitted legacy period can be incorporated without a new
    // workspace send event. Imported prices may differ from today's contract;
    // only new quantities or edits justify replacing the fiscal proposal.
    const original = period.originalSnapshot;
    const quantities = monthlyLines(w, id);
    const importedQuantities = new Map(period.frozen?.map(line => [line.service.id, line.qty]) ?? []);
    return original?.status === 'in_review' && original.startDate === period.startDate
      && original.endDate === period.endDate && !!period.frozen
      && quantities.length === importedQuantities.size
      && quantities.every(line => Math.abs(line.qty - (importedQuantities.get(line.service.id) ?? Number.NaN)) <= 1e-8)
      && !w.audit.some(changedAfter);
  }
  const sent = w.audit[index].afterPeriods?.find(p => p.id === id);
  if (!sent && !w.audit[index].periodDelta) return false;
  if (sent && (sent.startDate !== period.startDate || sent.endDate !== period.endDate
    || !sameData(sent.bulletin, measurementBulletin(w, id)))) return false;
  if (!sameData(period.bulletin, measurementBulletin(w, id)) || !sameData(period.frozen, monthlyLines(w, id))) return false;
  return !w.audit.slice(index + 1).some(changedAfter);
}

export function measurementBulletin(w: MeasurementWorkspace, id: string): MeasuredBulletin {
  const p = w.periods.find(p => p.id === id);
  if (!p) throw new Error('Medição não encontrada.');
  if (p.bulletin) return structuredClone(p.bulletin);
  const contract = structuredClone(p.originalSnapshot?.contractSnapshot ?? w.contract ?? {});
  contract.bdiPercent ??= p.originalSnapshot?.bdiPercent ?? w.services[0]?.bdi ?? 0;
  const now = new Date();
  return { projectName: w.projectName, contract, issueDate: p.originalSnapshot?.issueDate ?? `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}` };
}

export const fiscalAdjustmentLabel = 'Ajuste de conciliação fiscal';
export const fiscalTotalLabel = 'Total fiscal do boletim';

export function isFiscalAdjustmentCents(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && Math.abs(value) <= 99;
}

export function measurementFiscalTotals(w: MeasurementWorkspace, id: string, itemsTotal = monthlyTotal(w, id)) {
  const cents = w.periods.find(p => p.id === id)?.bulletin?.fiscalAdjustmentCents ?? 0;
  return { itemsTotal, adjustment: cents / 100, fiscalTotal: (Math.round(itemsTotal * 100) + cents) / 100 };
}

/** Header edits belong to one period and never reprice the imported contract. */
export function editMeasuredBulletin(w: MeasurementWorkspace, actor: MeasurementActor, id: string, patch: Partial<Omit<MeasuredBulletin, 'contract'>> & { contract?: Partial<ContractInfo>; number?: number }) {
  return reviseMeasuredBulletin(w, actor, id, patch);
}
function reviseMeasuredBulletin(w: MeasurementWorkspace, actor: MeasurementActor, id: string, patch: Parameters<typeof editMeasuredBulletin>[3], replaceContract = false): MeasurementWorkspace {
  const period = w.periods.find(p => p.id === id);
  if (!period || isPeriodLocked(period)) throw new Error('Boletim bloqueado pela fiscalização.');
  const before = { number: period.number, bulletin: measurementBulletin(w, id) };
  const { number: _number, contract, ...fields } = patch;
  const bulletin = { ...before.bulletin, ...fields, contract: replaceContract ? structuredClone(contract ?? {}) : { ...before.bulletin.contract, ...contract } };
  const number = patch.number ?? period.number;
  if (number !== period.number) throw new Error('Número da medição é automático e não pode ser alterado. Use Nova medição para continuar a sequência.');
  if (!Number.isSafeInteger(number) || number < 1 || w.periods.some(p => p.id !== id && (p.number === number || (p.number < period.number) !== (p.number < number)))) throw new Error('Número de medição inválido, repetido ou fora da sequência.');
  if (w.services.some(s => (s.availableFromNumber <= period.number) !== (s.availableFromNumber <= number))) throw new Error('Esse número mudaria os serviços disponíveis na medição.');
  if (!bulletin.projectName.trim()) throw new Error('Informe o nome da obra.');
  if (!Number.isFinite(bulletin.contract.bdiPercent) || bulletin.contract.bdiPercent! < 0) throw new Error('BDI inválido.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(bulletin.issueDate) || !Number.isFinite(Date.parse(bulletin.issueDate))) throw new Error('Data de emissão inválida.');
  if (bulletin.fiscalAdjustmentCents !== undefined && !isFiscalAdjustmentCents(bulletin.fiscalAdjustmentCents))
    throw new Error('Informe um ajuste fiscal inteiro de até 99 centavos.');
  if (!bulletin.fiscalAdjustmentCents) delete bulletin.fiscalAdjustmentCents;
  const glosasChanged = !sameData(before.bulletin.itemGlosas, bulletin.itemGlosas);
  if (glosasChanged) {
    if (w.periods.some(p => p.number > period.number && (isPeriodLocked(p) || p.status === 'in_review')))
      throw new Error('A glosa alteraria o acumulado de uma medição posterior já encaminhada à fiscalização.');
    if (bulletin.itemGlosas && !isItemGlosas(bulletin.itemGlosas)) throw new Error('Quantidade de glosa inválida.');
    const lines = new Map(monthlyLines(w, id).map(line => [line.service.id, line]));
    for (const [serviceId, quantity] of Object.entries(bulletin.itemGlosas ?? {})) {
      const line = lines.get(serviceId);
      const previousGlosa = before.bulletin.itemGlosas?.[serviceId] ?? 0;
      if (!line || -quantity > line.accumulated - previousGlosa - line.service.contracted + 1e-8)
        throw new Error('A quantidade glosada deve estar dentro do excedente do item.');
    }
    if (!Object.keys(bulletin.itemGlosas ?? {}).length) delete bulletin.itemGlosas;
  }
  const after = { number, bulletin };
  const label = glosasChanged ? 'Glosa por item'
    : before.bulletin.fiscalAdjustmentCents !== bulletin.fiscalAdjustmentCents ? fiscalAdjustmentLabel : 'Editar boletim';
  const next = transactMeasurement(w, actor, `${label} · ${period.number}ª medição`, draft => {
    if (json(before) === json(after)) return;
    const p = draft.periods.find(p => p.id === id)!;
    p.bulletin = bulletin; p.number = number;
  });
  if (next !== w) next.audit.at(-1)!.bulletinChange = { measurementId: id, before, after: structuredClone(after) };
  return next;
}

function assertDestination(w: MeasurementWorkspace, mid: string, sid: string, actor: MeasurementActor) {
  if (!actor.canEdit || !actor.id) throw new Error('Seu perfil não permite editar a Medição.');
  const p = w.periods.find(p => p.id === mid); const s = w.services.find(s => s.id === sid);
  if (!p || !s || s.availableFromNumber > p.number) throw new Error('Serviço indisponível nesta medição.');
  if (isPeriodLocked(p)) throw new Error(`${p.number}ª medição · ${s.description}: período bloqueado pela fiscalização.`);
}
function putEntry(w: MeasurementWorkspace, entry: MeasuredEntry) {
  const index = w.entries.findIndex(e => e.measurementId === entry.measurementId && e.serviceId === entry.serviceId);
  if (index < 0) w.entries.push(entry); else w.entries[index] = entry;
}

/** Every mutation is validated on a detached candidate before any persistence. */
export function transactMeasurement(before: MeasurementWorkspace, actor: MeasurementActor, action: string, edit: (draft: MeasurementWorkspace) => void): MeasurementWorkspace {
  if (!actor.canEdit || !actor.id) throw new Error('Seu perfil não permite editar a Medição.');
  const next = structuredClone(before); edit(next);
  if (next.projectId !== before.projectId) throw new Error('Vínculo da obra não pode ser alterado.');
  for (const p of before.periods) {
    if (next.periods.find(n => n.id === p.id)?.number !== p.number) throw new Error('Número da medição é automático e não pode ser alterado.');
  }
  const affected = next.entries.filter(e => json(e) !== json(entryFor(before, e.measurementId, e.serviceId)));
  if (before.entries.some(e => !next.entries.some(n => e.measurementId === n.measurementId && e.serviceId === n.serviceId))) throw new Error('Exclusão implícita de lançamento bloqueada.');
  for (const e of affected) {
    assertDestination(next, e.measurementId, e.serviceId, actor);
    if (e.projectId !== next.projectId) throw new Error('Lançamento pertence a outra obra.');
    for (const r of e.rows) for (const f of ['multiplier', 'measuredQuantity', 'dimensionC', 'dimensionD'] as const) {
      if (!Number.isFinite(r[f] ?? 0) || (r[f] ?? 0) < 0) throw new Error('Quantidade inválida.');
    }
    if (entryQuantity(before, e.measurementId, e.serviceId) !== detailTotal(e.rows)) {
      const number = next.periods.find(p => p.id === e.measurementId)!.number;
      const laterFiscal = before.periods.find(p => p.number > number && isPeriodLocked(p));
      if (laterFiscal) throw new Error(`Alteração bloqueada: afetaria o acumulado da ${laterFiscal.number}ª medição já aprovada pela fiscalização.`);
    }
  }
  for (const p of before.periods.filter(isPeriodLocked)) {
    if (json(p) !== json(next.periods.find(n => n.id === p.id))) throw new Error(`${p.number}ª medição bloqueada: snapshot imutável.`);
  }
  // Prevent indirect changes to points referenced by any locked occurrence.
  for (const e of before.entries.filter(e => isPeriodLocked(before.periods.find(p => p.id === e.measurementId)!))) {
    for (const r of e.rows) for (const f of sourceFields) if (r[f]) {
      const src = r[f]!;
      const oldPlan = before.plans.find(p => p.id === src.planId), newPlan = next.plans.find(p => p.id === src.planId);
      if (json(oldPlan?.measures.find(m => m.id === src.measureId)) !== json(newPlan?.measures.find(m => m.id === src.measureId)) || json(oldPlan?.scales) !== json(newPlan?.scales)) throw new Error('A planta contém referência em uma medição bloqueada.');
    }
  }
  if (json(before) === json(next)) return before;
  next.revision = before.revision + 1;
  next.audit.push({ id: crypto.randomUUID(), at: new Date().toISOString(), actor: { id: actor.id, name: actor.name }, action,
    affected: affected.map(e => ({ measurementId: e.measurementId, serviceId: e.serviceId })),
    before: affected.map(e => structuredClone(entryFor(before, e.measurementId, e.serviceId))), after: structuredClone(affected),
    ...(json(before.plans) !== json(next.plans) ? { beforePlans: before.plans, afterPlans: next.plans } : {}),
    ...(json(before.periods) !== json(next.periods) ? { beforePeriods: before.periods, afterPeriods: structuredClone(next.periods) } : {}),
    ...(json(before.services) !== json(next.services) ? { beforeServices: before.services, afterServices: structuredClone(next.services) } : {}),
  });
  return next;
}
function propagate(w: MeasurementWorkspace, entry: MeasuredEntry, row: MeasuredRow) {
  putEntry(w, { ...entry, rows: entry.rows.some(r => r.id === row.id) ? entry.rows.map(r => r.id === row.id ? row : r) : [...entry.rows, row] });
  if (row.sharedRecordId) {
    const unit = w.services.find(s => s.id === entry.serviceId)!.unit.toLowerCase();
    for (const e of w.entries) e.rows = e.rows.map(r => {
      if (r.sharedRecordId !== row.sharedRecordId) return r;
      if (w.services.find(s => s.id === e.serviceId)!.unit.toLowerCase() !== unit) throw new Error('Referências com unidades incompatíveis.');
      return { ...structuredClone(row), id: r.id, origin: r.origin };
    });
  }
}

/** A manual row only changes one entry. Keep the large immutable fiscal history
 * by reference while validating the same period and contract boundaries. DXF
 * captures and shared rows continue through the full transaction below. */
function editIndependentManualRow(w: MeasurementWorkspace, actor: MeasurementActor, mid: string, sid: string, row: MeasuredRow): MeasurementWorkspace | null {
  const before = entryFor(w, mid, sid);
  const original = before.rows.find(r => r.id === row.id);
  if (row.sharedRecordId || original?.sharedRecordId ||
    row.origin?.kind && row.origin.kind !== 'manual' || original?.origin?.kind && original.origin.kind !== 'manual' ||
    sourceFields.some(field => row[field] || original?.[field])) return null;

  assertDestination(w, mid, sid, actor);
  for (const field of ['multiplier', 'measuredQuantity', 'dimensionC', 'dimensionD'] as const) {
    if (!Number.isFinite(row[field] ?? 0) || (row[field] ?? 0) < 0) throw new Error('Quantidade inválida.');
  }
  const savedRow = structuredClone(row);
  const after: MeasuredEntry = {
    ...before,
    rows: original ? before.rows.map(r => r.id === row.id ? savedRow : r) : [...before.rows, savedRow],
  };
  if (json(before) === json(after)) return w;

  const period = w.periods.find(p => p.id === mid)!;
  if (detailTotal(before.rows) !== detailTotal(after.rows)) {
    const laterFiscal = w.periods.find(p => p.number > period.number && isPeriodLocked(p));
    if (laterFiscal) throw new Error(`Alteração bloqueada: afetaria o acumulado da ${laterFiscal.number}ª medição já aprovada pela fiscalização.`);
  }

  const index = w.entries.findIndex(e => e.measurementId === mid && e.serviceId === sid);
  const entries = [...w.entries];
  if (index < 0) entries.push(after); else entries[index] = after;
  const event: MeasurementAudit = {
    id: crypto.randomUUID(), at: new Date().toISOString(), actor: { id: actor.id, name: actor.name }, action: 'Editar detalhe',
    affected: [{ measurementId: mid, serviceId: sid }],
    before: [structuredClone(before)], after: [structuredClone(after)],
  };
  return { ...w, revision: w.revision + 1, entries, audit: [...w.audit, event] };
}
const quantityFields = ['multiplier', 'measuredQuantity', 'dimensionC', 'dimensionD'] as const;

function hasNoMeasuredQuantity(row: MeasuredRow) {
  return !row.sharedRecordId && (!row.origin || row.origin.kind === 'manual')
    && quantityFields.every(field => !row[field]) && !sourceFields.some(field => row[field]);
}

function withNewMeasuredPrecision(row: MeasuredRow, previous?: MeasuredRow): MeasuredRow {
  if (previous && previous.quantityDecimals !== 2 && !hasNoMeasuredQuantity(previous)) return row;
  const updated: MeasuredRow = { ...row, quantityDecimals: 2 };
  // Save direct quantities at two decimals. Keep geometry and factors of
  // composed measurements so the final product is rounded only once.
  const factors = quantityFields.filter(field => row[field]);
  const field = factors[0];
  if (factors.length === 1 && row.formula === 'STANDARD' && !sourceFields.some(key => row[key])
    && Number.isFinite(row[field]) && row[field]! >= 0) {
    updated[field] = roundMeasurementQuantity(row[field]!);
  }
  return updated;
}

export function editMeasuredRow(w: MeasurementWorkspace, actor: MeasurementActor, mid: string, sid: string, row: MeasuredRow) {
  const prior = entryFor(w, mid, sid).rows.find(existing => existing.id === row.id);
  row = withNewMeasuredPrecision(row, prior);
  const quick = editIndependentManualRow(w, actor, mid, sid, row);
  if (quick) return quick;
  return transactMeasurement(w, actor, 'Editar detalhe', next => {
    const old = entryFor(next, mid, sid).rows.find(r => r.id === row.id);
    propagate(next, entryFor(next, mid, sid), row);
    const used = new Set(next.entries.flatMap(e => e.rows.flatMap(r => sourceFields.flatMap(f => r[f] ? [`${r[f]!.planId}:${r[f]!.measureId}`] : []))));
    const detached = new Set(old ? sourceFields.flatMap(f => old[f] ? [`${old[f]!.planId}:${old[f]!.measureId}`] : []) : []);
    next.plans = next.plans.map(p => ({ ...p, measures: p.measures.filter(m => !detached.has(`${p.id}:${m.id}`) || used.has(`${p.id}:${m.id}`)) }));
  });
}
export function deleteMeasuredRow(w: MeasurementWorkspace, actor: MeasurementActor, mid: string, sid: string, rid: string) {
  return transactMeasurement(w, actor, 'Excluir linha / desvincular referência', next => {
    const e = entryFor(next, mid, sid); putEntry(next, { ...e, rows: e.rows.filter(r => r.id !== rid) });
    // Markings used elsewhere remain intact. Unreferenced marks are recoverable in the audit.
    const used = new Set(next.entries.flatMap(e => e.rows.flatMap(r => sourceFields.flatMap(f => r[f] ? [`${r[f]!.planId}:${r[f]!.measureId}`] : []))));
    const deleted = e.rows.find(r => r.id === rid);
    const ids = new Set(deleted ? sourceFields.flatMap(f => deleted[f] ? [`${deleted[f]!.planId}:${deleted[f]!.measureId}`] : []) : []);
    next.plans = next.plans.map(p => ({ ...p, measures: p.measures.filter(m => !ids.has(`${p.id}:${m.id}`) || used.has(`${p.id}:${m.id}`)) }));
  });
}
export function pasteMeasuredRow(w: MeasurementWorkspace, actor: MeasurementActor, mid: string, sid: string, clip: MeasurementClipboard) {
  return transactMeasurement(w, actor, `Colar ${clip.mode}`, next => {
    if (clip.projectId !== w.projectId) throw new Error('A referência pertence a outra obra.');
    if (next.services.find(s => s.id === sid)?.unit.toLowerCase() !== clip.unit.toLowerCase()) throw new Error('Unidades incompatíveis.');
    const original = entryFor(next, clip.source.measurementId, clip.source.serviceId);
    const current = original.rows.find(r => r.id === clip.source.rowId);
    if (clip.mode !== 'copy' && !current) throw new Error('A origem foi excluída.');
    const row: MeasuredRow = { ...structuredClone(clip.mode === 'copy' ? clip.snapshot : current!), id: crypto.randomUUID() };
    if (clip.mode === 'reference') {
      const sharedRecordId = current!.sharedRecordId ?? crypto.randomUUID();
      propagate(next, original, { ...current!, sharedRecordId }); row.sharedRecordId = sharedRecordId;
    } else if (clip.mode === 'cut') {
      putEntry(next, { ...original, rows: original.rows.filter(r => r.id !== current!.id) });
      if (!row.sharedRecordId) for (const f of sourceFields) if (row[f]) {
        const mark = next.plans.find(p => p.id === row[f]!.planId)?.measures.find(m => m.id === row[f]!.measureId);
        if (mark) { mark.measurementId = mid; mark.serviceId = sid; }
      }
    } else {
      row.sharedRecordId = undefined;
      // Copy geometry too: an independent copy must never mutate the original marks.
      for (const f of sourceFields) if (row[f]) {
        const source = row[f]!; const plan = next.plans.find(p => p.id === source.planId);
        const mark = plan?.measures.find(m => m.id === source.measureId);
        if (!plan || !mark) throw new Error('Marcação de origem não encontrada.');
        const id = crypto.randomUUID();
        plan.measures.push({ ...structuredClone(mark), id, projectId: next.projectId, measurementId: mid, serviceId: sid, taskId: undefined, logId: undefined });
        row[f] = { ...source, measureId: id };
      }
    }
    const destination = entryFor(next, mid, sid);
    putEntry(next, { ...destination, rows: [...destination.rows, clip.mode === 'copy' ? withNewMeasuredPrecision(row) : row] });
  });
}
/** A new, independent DXF mark changes one cell and one drawing. Keep the
 * large immutable history by reference; shared/updated marks still use the
 * full transaction and all of its cross-entry checks below. */
function captureIndependentMark(w: MeasurementWorkspace, actor: MeasurementActor, destination: Destination,
  nextPlan: TakeoffCatalogPlan, mark: TakeoffMeasure): MeasurementWorkspace | null {
  const { measurementId, serviceId, rowId, field } = destination;
  const planIndex = w.plans.findIndex(plan => plan.id === nextPlan.id);
  const entryIndex = w.entries.findIndex(entry => entry.measurementId === measurementId && entry.serviceId === serviceId);
  const plan = w.plans[planIndex], entry = w.entries[entryIndex];
  const rowIndex = entry?.rows.findIndex(row => row.id === rowId) ?? -1;
  const row = entry?.rows[rowIndex];
  const source = sourceField(field);
  if (!plan || !row || row.sharedRecordId || row[source]
    || w.plans.some(other => other.measures.some(existing => existing.id === mark.id))
    || w.entries.some(other => other.rows.some(existing => sourceFields.some(key => existing[key]?.measureId === mark.id)))) return null;
  assertDestination(w, measurementId, serviceId, actor);
  if (mark.projectId !== w.projectId || mark.measurementId !== measurementId || mark.serviceId !== serviceId)
    throw new Error('Captura pertence a outro serviço ou medição.');
  const scale = plan.scales[mark.page] ?? null;
  const value = quantity(mark.kind, mark.points, scale, mark.heightMeters);
  if (value === null) throw new Error('Geometria insuficiente.');
  if (!Number.isFinite(value) || value < 0) throw new Error('Quantidade inválida.');
  const updatedRow = withNewMeasuredPrecision({
    ...row, ...withDetailValue(row, field, value),
    [source]: { planId: plan.id, planName: plan.name, floor: plan.floor, page: mark.page,
      measureId: mark.id, measureName: mark.name, kind: mark.kind, resultUnit: measureUnit(mark.kind, scale),
      heightMeters: mark.heightMeters, points: structuredClone(mark.points) },
  }, row);
  const updatedEntry = { ...entry, rows: entry.rows.map((prior, index) => index === rowIndex ? updatedRow : prior) };
  const period = w.periods.find(item => item.id === measurementId)!;
  if (entryQuantity(w, measurementId, serviceId) !== detailTotal(updatedEntry.rows)) {
    const laterFiscal = w.periods.find(item => item.number > period.number && isPeriodLocked(item));
    if (laterFiscal) throw new Error(`Alteração bloqueada: afetaria o acumulado da ${laterFiscal.number}ª medição já aprovada pela fiscalização.`);
  }
  const entries = w.entries.map((prior, index) => index === entryIndex ? updatedEntry : prior);
  const plans = w.plans.map((prior, index) => index === planIndex
    ? { ...plan, measures: [...plan.measures, structuredClone(mark)] } : prior);
  const event: MeasurementAudit = {
    id: crypto.randomUUID(), at: new Date().toISOString(), actor: { id: actor.id, name: actor.name },
    action: 'Capturar / editar planta', affected: [{ measurementId, serviceId }],
    before: [structuredClone(entry)], after: [structuredClone(updatedEntry)],
    beforePlans: w.plans, afterPlans: plans,
  };
  return { ...w, revision: w.revision + 1, entries, plans, audit: [...w.audit, event] };
}
export function captureMeasurement(w: MeasurementWorkspace, actor: MeasurementActor, destination: Destination, nextPlan: TakeoffCatalogPlan, mark: TakeoffMeasure, remove = false) {
  if (!remove) {
    const quick = captureIndependentMark(w, actor, destination, nextPlan, mark);
    if (quick) return quick;
  }
  return transactMeasurement(w, actor, remove ? 'Apagar captura' : 'Capturar / editar planta', next => {
    const { measurementId, serviceId, rowId, field } = destination;
    assertDestination(next, measurementId, serviceId, actor);
    const plan = next.plans.find(p => p.id === nextPlan.id);
    if (!plan) throw new Error('Planta não cadastrada.');
    // The takeoff dialog can hold an older copy of the drawing while another
    // capture is being confirmed. Apply only this mark so an earlier mark is
    // never removed from the plan while its cell still refers to it.
    const mergedPlan = structuredClone(plan);
    mergedPlan.measures = mergedPlan.measures.filter(measure => measure.id !== mark.id);
    if (!remove) mergedPlan.measures.push(structuredClone(mark));
    next.plans = next.plans.map(p => p.id === nextPlan.id ? mergedPlan : p);
    const references = next.entries.flatMap(e => e.rows.flatMap(r => sourceFields.flatMap(f => r[f]?.measureId === mark.id ? [{ e, r, f }] : [])));
    const value = remove ? 0 : quantity(mark.kind, mark.points, mergedPlan.scales[mark.page] ?? null, mark.heightMeters);
    if (value === null) throw new Error('Geometria insuficiente.');
    if (!references.length && !remove) {
      if (mark.projectId !== next.projectId || mark.measurementId !== measurementId || mark.serviceId !== serviceId) throw new Error('Captura pertence a outro serviço ou medição.');
      const e = entryFor(next, measurementId, serviceId), r = e.rows.find(r => r.id === rowId);
      if (!r) throw new Error('Célula de destino não encontrada.');
      references.push({ e, r, f: sourceField(field) });
    }
    for (const ref of references) {
      const field = (['multiplier', 'measuredQuantity', 'dimensionC', 'dimensionD'] as const)[sourceFields.indexOf(ref.f)];
      const r = withDetailValue(ref.r, field, value);
      r[ref.f] = remove ? undefined : { planId: mergedPlan.id, planName: mergedPlan.name, floor: mergedPlan.floor, page: mark.page, measureId: mark.id, measureName: mark.name, kind: mark.kind, resultUnit: measureUnit(mark.kind, mergedPlan.scales[mark.page] ?? null), heightMeters: mark.heightMeters, points: structuredClone(mark.points) };
      const updated = { ...ref.r, ...r };
      propagate(next, entryFor(next, ref.e.measurementId, ref.e.serviceId),
        remove ? updated : withNewMeasuredPrecision(updated, ref.r));
    }
  });
}
export function addMeasuredPeriod(w: MeasurementWorkspace, actor: MeasurementActor) {
  const dates = nextMeasurementPeriod(w.periods);
  if (!dates) throw new Error('Configure a primeira medição antes de criar a próxima.');
  return transactMeasurement(w, actor, 'Criar medição', next => {
    if (next.periods.some(p => dates.startDate <= p.endDate && dates.endDate >= p.startDate)) throw new Error('O período sobrepõe outra medição. Confira a sequência existente.');
    const previous = [...next.periods].sort((a, b) => b.number - a.number)[0];
    const bulletin = previous ? measurementBulletin(next, previous.id) : undefined;
    if (bulletin) { delete bulletin.itemGlosas; const now = new Date(); bulletin.issueDate = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`; }
    next.periods.push({ id: crypto.randomUUID(), ...dates, status: 'draft', ...(bulletin ? { bulletin } : {}) });
  });
}
export function freezeMeasuredPeriod(w: MeasurementWorkspace, actor: MeasurementActor, id: string) {
  if (!actor.canReview) throw new Error('Sem permissão para envio fiscal.');
  if (fiscalSubmissionCurrent(w, id)) return w;
  return transactMeasurement(w, actor, 'Enviar para fiscalização', next => {
    const p = next.periods.find(p => p.id === id); if (!p || isPeriodLocked(p)) throw new Error('Medição indisponível.');
    p.bulletin = measurementBulletin(next, id);
    p.frozen = monthlyLines(next, id); p.status = 'in_review';
  });
}
export function approveMeasuredPeriod(w: MeasurementWorkspace, actor: MeasurementActor, id: string) {
  if (!actor.canReview) throw new Error('Sem permissão para aprovação fiscal.');
  return transactMeasurement(w, actor, 'Aprovado pela fiscalização', next => {
    const p = next.periods.find(p => p.id === id);
    if (!p || p.status !== 'in_review') throw new Error('Envie a medição para análise antes de registrar a aprovação.');
    p.bulletin = measurementBulletin(next, id);
    p.frozen = monthlyLines(next, id); p.status = 'approved';
  });
}
export function undoMeasuredOperation(w: MeasurementWorkspace, actor: MeasurementActor, auditId: string) {
  const audit = w.audit.find(a => a.id === auditId); if (!audit) throw new Error('Operação não encontrada.');
  if (audit.bulletinChange) {
    const change = audit.bulletinChange, p = w.periods.find(p => p.id === change.measurementId);
    if (!p || json({ number: p.number, bulletin: measurementBulletin(w, p.id) }) !== json(change.after)) throw new Error('Há edição posterior no boletim. A restauração foi bloqueada.');
    const next = reviseMeasuredBulletin(w, actor, p.id, { ...change.before.bulletin, fiscalAdjustmentCents: change.before.bulletin.fiscalAdjustmentCents ?? 0, itemGlosas: change.before.bulletin.itemGlosas ?? {}, number: change.before.number }, true);
    if (next !== w) next.audit.at(-1)!.action = `Restaurar boletim · ${p.number}ª medição`;
    return next;
  }
  return transactMeasurement(w, actor, `Restaurar ${audit.id}`, next => {
    if (audit.beforePeriods || audit.periodDelta || audit.beforeServices) throw new Error('Mudanças de período, contratuais ou fiscais exigem revisão específica.');
    for (const after of audit.after) if (json(entryFor(next, after.measurementId, after.serviceId)) !== json(after)) throw new Error('Há edição posterior. A restauração foi bloqueada.');
    if (audit.afterPlans && json(next.plans) !== json(audit.afterPlans)) throw new Error('Há alteração posterior na planta.');
    if (audit.planDelta) {
      const delta = audit.planDelta, currentPlan = next.plans.find(plan => plan.id === delta.planId);
      if (!sameData(currentPlan, delta.afterPlan)) throw new Error('Há alteração posterior na planta.');
      next.plans = delta.beforePlan
        ? currentPlan ? next.plans.map(plan => plan.id === delta.planId ? structuredClone(delta.beforePlan!) : plan)
          : [...next.plans, structuredClone(delta.beforePlan)]
        : next.plans.filter(plan => plan.id !== delta.planId);
    }
    audit.before.forEach(e => putEntry(next, structuredClone(e)));
    if (audit.beforePlans) next.plans = structuredClone(audit.beforePlans);
  });
}
