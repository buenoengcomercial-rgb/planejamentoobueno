import { inheritProjectWriteOrigin, projectWriteOrigin } from '@/lib/projectOperations';
import { additivePlanningPatch } from '@/lib/additivePlanningPatch';
import { mergeConcurrentFields } from '@/lib/concurrentFields';
import { commitProjectFields, type ProjectFieldBatch, type ProjectFieldReceipt, type ProjectFieldRequest } from '@/lib/projectFieldCommit';
import type { ProductionCaptureChange } from '@/lib/planTakeoff';
import { withReadDeadline } from '@/lib/readDeadline';
import { readVersionedProjectRow } from '@/lib/warehouseProjectState';
/**
 * Sincronização incremental das coleções de alto volume entre o objeto
 * `Project` (UI) e as tabelas normalizadas no Supabase.
 *
 * A UI continua lendo/gravando `project.warehouse.movements`, `project.dailyReports`,
 * `task.dailyLogs` etc. — esta camada intercepta load/save:
 *
 *  - hydrateProjectFromCloud(project): popula essas coleções a partir das tabelas.
 *  - syncCollectionsToCloud(prev, next, projectId): faz upsert/delete por linha.
 *  - stripNormalizedCollections(project): remove essas coleções antes do PATCH
 *    em `projects.data_json`, mantendo o payload pequeno.
 *
 * Snapshot de "estado salvo" é mantido em memória por projectId para diff.
 */
import { supabase } from '@/integrations/supabase/client';
import { recordSyncDiagnostic } from '@/lib/syncDiagnostics';
import { assertProductionDeletionSafe, type ProductionDeletionState } from '@/lib/productionDeletionSafety';
import {
  PROJECT_COLLECTION_KEYS,
  WAREHOUSE_REMOTE_SYNC_COLLECTIONS,
  normalizeProjectCollections,
  type ProjectCollectionKey,
} from '@/lib/projectDataScope';
import type {
  Project,
  WarehouseMovement,
  WarehouseRequisition,
  CustodyTerm,
  DailyReport,
  DailyProductionLog,
  Task,
  Phase,
  SavedMeasurement,
  Additive,
  AuditLog,
  StockMovement,
  PriceHistoryEntry,
  BudgetItem,
  MaterialComparison,
  AdditiveComposition,
  Subcontract,
} from '@/types/project';

type Json = import('@/integrations/supabase/types').Json;

// ============== SNAPSHOT (para diff entre saves) ==============

interface ChapterRow {
  parent_id: string | null;
  order_index: number;
  name: string | null;
  data: unknown;
}
interface TaskRow {
  chapter_id: string;
  parent_task_id: string | null;
  order_index: number;
  name: string | null;
  start_date: string | null;
  duration_days: number | null;
  percent_complete: number | null;
  data: unknown;
}

export interface ContractImportPayload {
  budgetItems: Array<Record<string, unknown>>;
  analyticCompositions: Array<Record<string, unknown>>;
  chapters: Array<Record<string, unknown>>;
  tasks: Array<Record<string, unknown>>;
}

interface Snapshot {
  loadedCollections: Set<ProjectCollectionKey>;
  projectData: Project | null;
  movements: Map<string, WarehouseMovement>;
  requisitions: Map<string, WarehouseRequisition>;
  custody: Map<string, CustodyTerm>;
  dailyReports: Map<string, DailyReport>;
  taskLogs: Map<string, { taskId: string; log: DailyProductionLog }>;
  measurements: Map<string, SavedMeasurement>;
  additives: Map<string, Additive>;
  auditLogs: Map<string, AuditLog>;
  stockMovements: Map<string, StockMovement>;
  priceHistory: Map<string, PriceHistoryEntry>;
  budgetItems: Map<string, BudgetItem>;
  materialComparisons: Map<string, MaterialComparison>;
  analyticCompositions: Map<string, AdditiveComposition>;
  subcontracts: Map<string, Subcontract>;
  chapters: Map<string, ChapterRow>;
  tasks: Map<string, TaskRow>;
}

const snapshots = new Map<string, Snapshot>();

function deletionState(snapshot: Snapshot): ProductionDeletionState {
  return {
    tasks: new Map([...snapshot.tasks].map(([id, row]) => [id, { ...(row.data as Task), id, percentComplete: row.percent_complete ?? 0 }])),
    chapters: new Set(snapshot.chapters.keys()), logs: snapshot.taskLogs, audits: snapshot.auditLogs,
  };
}

/** Must run before the parent PATCH too, not only before normalized deletes. */
export function assertProjectDeletionSafety(project: Project): void {
  const previous = snapshots.get(project.id);
  if (!previous) return;
  const next = buildSaveSnapshot(project, previous);
  const removesTask = [...previous.tasks.keys()].some(id => !next.tasks.has(id));
  if (removesTask && ['tasks', 'eapChapters', 'taskDailyLogs'].some(collection => !previous.loadedCollections.has(collection as ProjectCollectionKey))) {
    throw new Error('Exclusão bloqueada: tarefas e produção ainda não foram conferidas. Nenhum registro foi removido.');
  }
  const source: Project = {
    ...(previous.projectData ? { ...project, ...previous.projectData } : project),
    measurements: [...previous.measurements.values()],
    additives: [...previous.additives.values()],
    budgetItems: [...previous.budgetItems.values()],
    subcontracts: [...previous.subcontracts.values()],
    dailyReports: [...previous.dailyReports.values()],
    stockMovements: [...previous.stockMovements.values()],
    materialComparisons: [...previous.materialComparisons.values()],
    analyticCompositions: [...previous.analyticCompositions.values()],
    warehouse: {
      ...project.warehouse,
      movements: [...previous.movements.values()],
      requisitions: [...previous.requisitions.values()],
      custodyTerms: [...previous.custody.values()],
    } as Project['warehouse'],
  };
  assertProductionDeletionSafe(deletionState(previous), deletionState(next), source);
}

export function hasProductionDeletions(project: Project): boolean {
  const previous = snapshots.get(project.id);
  if (!previous) return false;
  const next = buildSaveSnapshot(project, previous);
  return changedRows(previous.tasks, next.tasks).deletes.length > 0
    || changedRows(previous.chapters, next.chapters).deletes.length > 0
    || changedRows(previous.taskLogs, next.taskLogs).deletes.length > 0;
}

/** Check authoritative links before any parent write; the transaction checks them again. */
export async function verifyProductionDeletions(project: Project, expectedUpdatedAt?: string): Promise<void> {
  if (!hasProductionDeletions(project)) return;
  if (!expectedUpdatedAt) throw new Error('A exclusão precisa da versão confirmada da obra. Recarregue e tente novamente.');
  const previous = snapshots.get(project.id)!;
  const next = buildSaveSnapshot(project, previous);
  const { data, error } = await (supabase.rpc as unknown as (name: string, args: Record<string, unknown>) => Promise<{ data: unknown; error: unknown }>)('check_production_deletions', {
    p_project_id: project.id, p_expected_updated_at: expectedUpdatedAt,
    p_tasks_delete: changedRows(previous.tasks, next.tasks).deletes,
    p_logs_delete: changedRows(previous.taskLogs, next.taskLogs).deletes,
  });
  if (error) throw error;
  if (data !== true) throw new Error('Os vínculos da exclusão não foram confirmados no servidor.');
}

interface PendingProjectHydration {
  projectId: string;
  collections: ProjectCollectionKey[];
}

// Uma resposta de rede ainda não é a fotografia aceita pela UI. O WeakMap
// vincula os metadados ao objeto exato devolvido pela hidratação sem inserir
// campos transitórios no Project nem avançar o snapshot prematuramente.
const pendingProjectHydrations = new WeakMap<Project, PendingProjectHydration>();

function emptySnapshot(): Snapshot {
  return {
    loadedCollections: new Set(),
    projectData: null,
    movements: new Map(),
    requisitions: new Map(),
    custody: new Map(),
    dailyReports: new Map(),
    taskLogs: new Map(),
    measurements: new Map(),
    additives: new Map(),
    auditLogs: new Map(),
    stockMovements: new Map(),
    priceHistory: new Map(),
    budgetItems: new Map(),
    materialComparisons: new Map(),
    analyticCompositions: new Map(),
    subcontracts: new Map(),
    chapters: new Map(),
    tasks: new Map(),
  };
}

function phaseToChapterRow(phase: Phase, orderIndex: number): ChapterRow {
  const { tasks: _tasks, ...rest } = phase;
  return {
    parent_id: phase.parentId ?? null,
    order_index: phase.order ?? orderIndex,
    name: phase.name ?? null,
    data: rest,
  };
}

function taskToTaskRow(task: Task, chapterId: string, parentTaskId: string | null, orderIndex: number): TaskRow {
  const { children: _c, dailyLogs: _dl, ...rest } = task;
  return {
    chapter_id: chapterId,
    parent_task_id: parentTaskId,
    order_index: orderIndex,
    name: task.name ?? null,
    start_date: task.startDate || null,
    duration_days: typeof task.duration === 'number' ? task.duration : null,
    percent_complete: typeof task.percentComplete === 'number' ? task.percentComplete : null,
    data: rest,
  };
}

function buildSnapshot(
  project: Project,
  collections: readonly ProjectCollectionKey[] = PROJECT_COLLECTION_KEYS,
): Snapshot {
  const loadedCollections = new Set(collections);
  const snap = emptySnapshot();
  const uniqueSet = <T,>(map: Map<string, T>, id: string, value: T) => {
    if (!id || map.has(id)) throw new Error(`Identificador ausente ou duplicado: ${id}. A fotografia anterior foi preservada.`);
    map.set(id, value);
  };
  snap.loadedCollections = loadedCollections;
  snap.projectData = stripNormalizedCollections(project);
  if (loadedCollections.has('warehouseMovements')) {
    for (const m of project.warehouse?.movements ?? []) snap.movements.set(m.id, m);
  }
  if (loadedCollections.has('warehouseRequisitions')) {
    for (const r of project.warehouse?.requisitions ?? []) snap.requisitions.set(r.id, r);
  }
  if (loadedCollections.has('warehouseCustody')) {
    for (const c of project.warehouse?.custodyTerms ?? []) snap.custody.set(c.id, c);
  }
  if (loadedCollections.has('dailyReports')) {
    for (const d of project.dailyReports ?? []) snap.dailyReports.set(d.id, d);
  }
  if (loadedCollections.has('measurements')) {
    for (const m of project.measurements ?? []) uniqueSet(snap.measurements, m.id, m);
  }
  if (loadedCollections.has('additives')) {
    for (const a of project.additives ?? []) snap.additives.set(a.id, a);
  }
  if (loadedCollections.has('auditLogs')) {
    for (const l of project.auditLogs ?? []) uniqueSet(snap.auditLogs, l.id, l);
  }
  if (loadedCollections.has('stockMovements')) {
    for (const s of project.stockMovements ?? []) snap.stockMovements.set(s.id, s);
  }
  if (loadedCollections.has('materialPriceHistory')) {
    for (const h of project.materialPriceHistory ?? []) snap.priceHistory.set(h.id, h);
  }
  if (loadedCollections.has('budgetItems')) {
    for (const b of project.budgetItems ?? []) snap.budgetItems.set(b.id, b);
  }
  if (loadedCollections.has('materialComparisons')) {
    for (const c of project.materialComparisons ?? []) snap.materialComparisons.set(c.id, c);
  }
  if (loadedCollections.has('analyticCompositions')) {
    for (const a of project.analyticCompositions ?? []) snap.analyticCompositions.set(a.id, a);
  }
  if (loadedCollections.has('subcontracts')) {
    for (const subcontract of project.subcontracts ?? []) snap.subcontracts.set(subcontract.id, subcontract);
  }

  const phases = project.phases ?? [];
  phases.forEach((phase, idx) => {
    if (loadedCollections.has('eapChapters')) uniqueSet(snap.chapters, phase.id, phaseToChapterRow(phase, idx));
    const walkTasksWithOrder = (tasks: Task[], parentTaskId: string | null) => {
      tasks.forEach((t, tIdx) => {
        if (loadedCollections.has('tasks')) uniqueSet(snap.tasks, t.id, taskToTaskRow(t, phase.id, parentTaskId, tIdx));
        if (loadedCollections.has('taskDailyLogs')) {
          for (const log of t.dailyLogs ?? []) {
            uniqueSet(snap.taskLogs, log.id, { taskId: t.id, log });
          }
        }
        if (t.children?.length) walkTasksWithOrder(t.children, t.id);
      });
    };
    walkTasksWithOrder(phase.tasks ?? [], null);
  });

  return snap;
}

export function setCloudSnapshot(projectId: string, project: Project) {
  snapshots.set(projectId, buildSnapshot(project));
}

type SnapshotMapKey = Exclude<keyof Snapshot, 'loadedCollections' | 'projectData'>;

const SNAPSHOT_MAP_BY_COLLECTION: Record<ProjectCollectionKey, SnapshotMapKey> = {
  warehouseMovements: 'movements',
  warehouseRequisitions: 'requisitions',
  warehouseCustody: 'custody',
  dailyReports: 'dailyReports',
  taskDailyLogs: 'taskLogs',
  measurements: 'measurements',
  additives: 'additives',
  auditLogs: 'auditLogs',
  stockMovements: 'stockMovements',
  materialPriceHistory: 'priceHistory',
  budgetItems: 'budgetItems',
  materialComparisons: 'materialComparisons',
  analyticCompositions: 'analyticCompositions',
  subcontracts: 'subcontracts',
  eapChapters: 'chapters',
  tasks: 'tasks',
};

function snapshotCollectionEqual(
  left: Snapshot,
  right: Snapshot,
  collection: ProjectCollectionKey,
): boolean {
  const mapKey = SNAPSHOT_MAP_BY_COLLECTION[collection];
  const leftMap = left[mapKey] as Map<string, unknown>;
  const rightMap = right[mapKey] as Map<string, unknown>;
  if (leftMap.size !== rightMap.size) return false;
  for (const [id, value] of leftMap) {
    if (!rightMap.has(id) || !shallowEqualJSON(value, rightMap.get(id))) return false;
  }
  return true;
}

/** Retorna somente as coleções efetivamente alteradas entre duas fotografias. */
export function getChangedProjectCollections(
  before: Project,
  after: Project,
  collections: readonly ProjectCollectionKey[] = PROJECT_COLLECTION_KEYS,
): ProjectCollectionKey[] {
  const requested = normalizeProjectCollections(collections);
  const beforeSnapshot = buildSnapshot(before, requested);
  const afterSnapshot = buildSnapshot(after, requested);
  return requested.filter(collection => !snapshotCollectionEqual(beforeSnapshot, afterSnapshot, collection));
}

/** Campos da linha principal que não pertencem às coleções normalizadas. */
function projectMetadata(project: Project): Project {
  const metadata = stripNormalizedCollections(project);
  delete metadata.warehouse;
  return metadata;
}

export function hasProjectMetadataChanges(before: Project, after: Project): boolean {
  return !shallowEqualJSON(projectMetadata(before), projectMetadata(after));
}

export function mergeProjectMetadataFields(base: Project, local: Project, remote: Project): Project | null {
  const merged = mergeConcurrentFields(projectMetadata(base), projectMetadata(local), projectMetadata(remote));
  return merged.conflicts.length ? null : inheritProjectWriteOrigin(local, mergeProjectMetadata(local, merged.value));
}

/**
 * Aplica somente os campos guardados em `projects.data_json`, preservando as
 * coleções normalizadas que a tela atual já mantém em memória. Eventos da
 * tabela principal são metadados e não autorizam uma hidratação integral.
 */
export function mergeProjectMetadata(current: Project, incoming: Project): Project {
  const metadata = projectMetadata(incoming);
  const next: Project = {
    ...current,
    ...metadata,
    phases: current.phases,
    dailyReports: current.dailyReports,
    measurements: current.measurements,
    additives: current.additives,
    auditLogs: current.auditLogs,
    stockMovements: current.stockMovements,
    materialPriceHistory: current.materialPriceHistory,
    budgetItems: current.budgetItems,
    materialComparisons: current.materialComparisons,
    analyticCompositions: current.analyticCompositions,
    subcontracts: current.subcontracts,
  };
  return inheritProjectWriteOrigin(current, next);
}

function mergeCloudSnapshot(
  projectId: string,
  project: Project,
  collections: readonly ProjectCollectionKey[],
) {
  const current = snapshots.get(projectId) ?? emptySnapshot();
  const incoming = buildSnapshot(project, collections);
  current.projectData = incoming.projectData;
  for (const collection of collections) {
    const mapKey = SNAPSHOT_MAP_BY_COLLECTION[collection];
    // Os mapas possuem tipos específicos, mas a atribuição é sempre feita pelo
    // vínculo estático acima entre coleção e mapa.
    (current[mapKey] as Map<string, unknown>) = incoming[mapKey] as Map<string, unknown>;
    current.loadedCollections.add(collection);
  }
  snapshots.set(projectId, current);
}

export interface ConfirmProjectHydrationOptions {
  /**
   * Substitui a fotografia anterior somente no instante da confirmação.
   * Use na abertura/troca de obra para não limpar um snapshot válido enquanto
   * uma resposta de rede que ainda pode ser descartada está em andamento.
   */
  replaceExisting?: boolean;
}

/** Coleções efetivamente recebidas por esta resposta, independentemente do snapshot atual. */
export function getHydratedProjectCollections(project: Project): ProjectCollectionKey[] {
  const pending = pendingProjectHydrations.get(project);
  if (!pending || pending.projectId !== project.id) return [];
  return [...pending.collections];
}

/**
 * Confirma uma resposta de hidratação depois que o chamador validar obra, rota
 * e sequência. Respostas descartadas nunca devem chamar esta função.
 */
export function confirmHydratedProjectCollections(
  project: Project,
  options: ConfirmProjectHydrationOptions = {},
): ProjectCollectionKey[] {
  const pending = pendingProjectHydrations.get(project);
  if (!pending || pending.projectId !== project.id) return [];
  const collections = [...pending.collections];
  confirmProjectCollectionsSnapshot(project, collections, options);
  pendingProjectHydrations.delete(project);
  return collections;
}

/** Libera explicitamente os metadados de uma resposta que a UI descartou. */
export function discardHydratedProjectCollections(project: Project): void {
  pendingProjectHydrations.delete(project);
}

/**
 * Atualiza no snapshot somente coleções já aceitas pela UI, por exemplo um
 * Diário recebido por realtime. Nenhum outro domínio do projeto é tocado.
 */
export function confirmProjectCollectionsSnapshot(
  project: Project,
  collections: readonly ProjectCollectionKey[],
  options: ConfirmProjectHydrationOptions = {},
): ProjectCollectionKey[] {
  const confirmed = normalizeProjectCollections(collections);
  if (options.replaceExisting) snapshots.set(project.id, buildSnapshot(project, confirmed));
  else mergeCloudSnapshot(project.id, project, confirmed);
  return confirmed;
}

export function getLoadedProjectCollections(projectId: string): ProjectCollectionKey[] {
  const loaded = snapshots.get(projectId)?.loadedCollections ?? new Set<ProjectCollectionKey>();
  return PROJECT_COLLECTION_KEYS.filter(collection => loaded.has(collection));
}

export function getMissingProjectCollections(
  projectId: string,
  required: readonly ProjectCollectionKey[],
): ProjectCollectionKey[] {
  const loaded = new Set(getLoadedProjectCollections(projectId));
  return normalizeProjectCollections(required).filter(collection => !loaded.has(collection));
}

/**
 * Registros antigos podem ter o identificador somente na coluna relacional,
 * sem a cópia redundante dentro de `data`. A coluna é a fonte de verdade.
 */
export function hydrateAuditLogRow(row: { id: string; data: unknown }): AuditLog {
  const data = row.data && typeof row.data === 'object' && !Array.isArray(row.data)
    ? row.data as Record<string, unknown>
    : {};
  return { ...data, id: row.id } as unknown as AuditLog;
}

/**
 * Contratos terceirizados possuem uma cópia de segurança no projeto principal.
 * A tabela normalizada é usada para consulta e RLS, mas nunca pode apagar um
 * contrato recém-criado caso a sincronização dela falhe depois do PATCH pai.
 */
export function reconcileSubcontracts(
  backup: Subcontract[] | undefined,
  normalized: Subcontract[] | null,
): Subcontract[] | undefined {
  if (normalized === null) return backup;
  if (!backup?.length) return normalized;
  if (normalized.length === 0) return backup;

  const merged = new Map(normalized.map(contract => [contract.id, contract]));
  // O data_json é gravado no mesmo PATCH que alterou a obra e, por isso,
  // prevalece quando a tabela normalizada estiver atrasada.
  backup.forEach(contract => merged.set(contract.id, contract));
  return [...merged.values()];
}

/**
 * Serializa a estrutura contratual V2 no mesmo formato das tabelas normalizadas.
 * O payload é consumido pela RPC transacional de criação de obra.
 */
export function buildContractImportPayload(project: Project): ContractImportPayload {
  const snapshot = buildSnapshot(project);
  return {
    budgetItems: Array.from(snapshot.budgetItems, ([id, item]) => ({
      id,
      item: item.item ?? null,
      code: item.code ?? null,
      source: item.source ?? null,
      task_id: item.taskId ?? null,
      additive_id: item.additiveId ?? null,
      data: item,
    })),
    analyticCompositions: Array.from(snapshot.analyticCompositions, ([id, composition]) => ({
      id,
      code: composition.code ?? null,
      data: composition,
    })),
    chapters: Array.from(snapshot.chapters, ([id, chapter]) => ({
      id,
      ...chapter,
    })),
    tasks: Array.from(snapshot.tasks, ([id, task]) => ({
      id,
      ...task,
    })),
  };
}

export function clearCloudSnapshot(projectId: string) {
  snapshots.delete(projectId);
}

/** A receipt confirms only this date; other local edits remain unacknowledged. */
export function acknowledgeDailyReportSave(projectId: string, date: string, report: DailyReport | null): void {
  const snapshot = snapshots.get(projectId);
  if (!snapshot?.loadedCollections.has('dailyReports')) return;
  for (const [id, existing] of snapshot.dailyReports) {
    if (existing.date === date) snapshot.dailyReports.delete(id);
  }
  if (report) snapshot.dailyReports.set(report.id, report);
}

export class ProjectSnapshotUnavailableError extends Error {
  constructor() {
    super('Os dados desta obra precisam ser recarregados antes de salvar. Nenhuma coleção foi alterada.');
    this.name = 'ProjectSnapshotUnavailableError';
  }
}

export function assertProjectSnapshotAvailable(projectId: string) {
  if (!snapshots.get(projectId)?.loadedCollections.size) {
    throw new ProjectSnapshotUnavailableError();
  }
}

export interface WarehouseOperationAcknowledgement {
  requisitionId: string;
  movementIds: string[];
  auditLogIds: string[];
}

/**
 * Avança somente as linhas confirmadas pela RPC transacional do Almoxarifado.
 * Não marca o restante do projeto como salvo e, portanto, não esconde outras
 * alterações locais ainda pendentes do autosave geral.
 */
export function acknowledgeWarehouseOperation(
  project: Project,
  acknowledgement: WarehouseOperationAcknowledgement,
) {
  const snapshot = snapshots.get(project.id);
  if (!snapshot) return;
  const requisition = project.warehouse?.requisitions.find(row => row.id === acknowledgement.requisitionId);
  if (requisition) snapshot.requisitions.set(requisition.id, requisition);
  else snapshot.requisitions.delete(acknowledgement.requisitionId);

  const movementById = new Map((project.warehouse?.movements ?? []).map(row => [row.id, row]));
  for (const id of acknowledgement.movementIds) {
    const movement = movementById.get(id);
    if (movement) snapshot.movements.set(id, movement);
    else snapshot.movements.delete(id);
  }

  const auditById = new Map((project.auditLogs ?? []).map(row => [row.id, row]));
  for (const id of acknowledgement.auditLogIds) {
    const auditLog = auditById.get(id);
    if (auditLog) snapshot.auditLogs.set(id, auditLog);
  }
}

export interface WarehouseScopedAcknowledgement {
  movementIds: string[];
  custodyIds: string[];
  auditLogIds: string[];
}

/** Avança somente as linhas devolvidas por uma RPC específica do Almoxarifado. */
export function acknowledgeWarehouseScopedOperation(
  project: Project,
  acknowledgement: WarehouseScopedAcknowledgement,
) {
  const snapshot = snapshots.get(project.id);
  if (!snapshot) return;

  const movementById = new Map((project.warehouse?.movements ?? []).map(row => [row.id, row]));
  acknowledgement.movementIds.forEach(id => {
    const row = movementById.get(id);
    if (row) snapshot.movements.set(id, row);
    else snapshot.movements.delete(id);
  });

  const custodyById = new Map((project.warehouse?.custodyTerms ?? []).map(row => [row.id, row]));
  acknowledgement.custodyIds.forEach(id => {
    const row = custodyById.get(id);
    if (row) snapshot.custody.set(id, row);
    else snapshot.custody.delete(id);
  });

  const auditById = new Map((project.auditLogs ?? []).map(row => [row.id, row]));
  acknowledgement.auditLogIds.forEach(id => {
    const row = auditById.get(id);
    if (row) snapshot.auditLogs.set(id, row);
  });
}

// ============== LOAD: HYDRATE ==============

type DataRow = { id: string; data: unknown };
type TaskLogDataRow = DataRow & { task_id: string };
type ChapterDataRow = DataRow & { parent_id: string | null; order_index: number };
type TaskDataRow = DataRow & {
  chapter_id: string;
  parent_task_id: string | null;
  order_index: number;
};
type QueryError = { message?: string } | null;
type QueryResult<T> = { data: T[] | null; error: QueryError };

type CountedQueryResult<T> = QueryResult<T> & { count: number | null };

async function optionalQuery<T>(
  enabled: boolean,
  query: () => PromiseLike<{ data: T[] | null; error: QueryError }>,
): Promise<QueryResult<T>> {
  if (!enabled) return { data: null, error: null };
  const result = await withReadDeadline(query());
  return { data: result.data, error: result.error };
}

// Uma resposta HTTP bem-sucedida pode conter só a primeira página do PostgREST.
// As coleções que usam esta rotina só são adotadas quando a contagem exata e
// todos os IDs foram conferidos. Em caso de falha, a fotografia anterior fica preservada.
const VERIFIED_PAGE_SIZE = 500;
export async function loadVerifiedRows<T extends { id: string }>(
  query: (afterId?: string, head?: boolean) => PromiseLike<CountedQueryResult<T>>,
): Promise<QueryResult<T>> {
  try {
    const rows: T[] = [];
    const ids = new Set<string>();
    let lastId: string | undefined;
    let expectedCount: number | null = null;
    while (true) {
      const result = await query(lastId);
      if (result.error) return { data: null, error: result.error };
      if (!Number.isSafeInteger(result.count) || result.count! < 0 || !Array.isArray(result.data)) {
        throw new Error('A consulta não confirmou a contagem completa dos registros.');
      }
      // A contagem do PostgREST respeita o filtro `id > lastId`: nas páginas
      // seguintes ela representa somente os registros ainda não lidos.
      if (expectedCount === null) expectedCount = result.count;
      if (expectedCount !== rows.length + result.count) {
        throw new Error('A coleção mudou durante o carregamento.');
      }
      const page = result.data;
      for (const row of page) {
        if (!row.id || ids.has(row.id) || (lastId && row.id <= lastId)) {
          throw new Error('A paginação devolveu IDs repetidos ou fora de ordem.');
        }
        ids.add(row.id);
        rows.push(row);
        lastId = row.id;
      }
      if (rows.length > expectedCount) throw new Error('A consulta retornou mais registros que a contagem confirmada.');
      if (rows.length === expectedCount) break;
      if (!page.length) throw new Error('A consulta devolveu uma coleção parcial.');
      lastId = page[page.length - 1].id;
    }
    if (rows.length !== expectedCount) throw new Error('A consulta devolveu uma coleção parcial.');
    const check = await query(undefined, true);
    if (check.error || check.count !== expectedCount) throw new Error('A coleção mudou antes da confirmação da carga.');
    return { data: rows, error: null };
  } catch (error) {
    return { data: null, error: error as Error };
  }
}

// O PostgREST limita as linhas por consulta. A página vazia e uma revisão
// estável confirmam que o livro inteiro foi lido, sem COUNT(*) em cada página.
type WarehouseRowTable = 'warehouse_movements' | 'warehouse_requisitions' | 'warehouse_custody';
// Retiradas e termos podem conter assinaturas incorporadas. Páginas menores
// mantêm o trabalho por consulta limitado e preservam a leitura desses dados.
const WAREHOUSE_PAGE_SIZE: Record<WarehouseRowTable, number> = {
  warehouse_movements: 500,
  warehouse_requisitions: 80,
  warehouse_custody: 80,
};
const WAREHOUSE_MIN_PAGE_SIZE = 10;

async function warehouseLedgerVersion(projectId: string): Promise<number> {
  const result = await readVersionedProjectRow(projectId);
  if (result.error || !Number.isSafeInteger(result.data?.warehouse_version)) {
    throw result.error ?? new Error('A versão do livro de estoque não está disponível.');
  }
  return result.data!.warehouse_version;
}

async function loadWarehouseRows(table: WarehouseRowTable, projectId: string): Promise<QueryResult<DataRow>> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const startVersion = await warehouseLedgerVersion(projectId);
      const rows: DataRow[] = [];
      let lastId: string | undefined;
      let pageSize = WAREHOUSE_PAGE_SIZE[table];
      while (true) {
        let query = supabase.from(table)
          .select('id, data')
          .eq('project_id', projectId)
          .order('id', { ascending: true })
          .limit(pageSize);
        if (lastId) query = query.gt('id', lastId);
        const result = await withReadDeadline(query);
        if (result.error) {
          // Retenta a mesma página com menos dados após statement_timeout.
          // O cursor permanece na última linha confirmada.
          if (result.error.code === '57014' && pageSize > WAREHOUSE_MIN_PAGE_SIZE) {
            pageSize = Math.max(WAREHOUSE_MIN_PAGE_SIZE, Math.floor(pageSize / 2));
            continue;
          }
          return { data: null, error: result.error };
        }
        if (!Array.isArray(result.data)) throw new Error('A consulta devolveu uma coleção incompleta.');
        const page = result.data;
        if (!page.length) break;
        for (const row of page) {
          if (!row.id || (lastId && row.id <= lastId)) {
            throw new Error('A paginação devolveu IDs repetidos ou fora de ordem.');
          }
          rows.push(row);
          lastId = row.id;
        }
      }
      const endVersion = await warehouseLedgerVersion(projectId);
      if (startVersion === endVersion) {
        return { data: rows, error: null };
      }
    } catch (error) {
      return { data: null, error: error as Error };
    }
  }
  return { data: null, error: new Error('O Almoxarifado mudou durante o carregamento. Atualize a área para tentar novamente.') };
}

export interface ProjectHydrationOptions {
  collections?: readonly ProjectCollectionKey[];
  /** Em telas operacionais, coleção ausente deve bloquear em vez de parecer vazia. */
  strict?: boolean;
}

export class ProjectHydrationError extends Error {
  constructor(public readonly collections: ProjectCollectionKey[]) {
    super('Não foi possível carregar todos os dados necessários desta área.');
    this.name = 'ProjectHydrationError';
  }
}

export async function hydrateProjectFromCloud(
  project: Project,
  options: ProjectHydrationOptions = {},
): Promise<Project> {
  const projectId = project.id;
  const requested = normalizeProjectCollections(options.collections ?? PROJECT_COLLECTION_KEYS);
  const wants = new Set(requested);
  const warehouseRows = (collection: ProjectCollectionKey, table: WarehouseRowTable) =>
    wants.has(collection) ? loadWarehouseRows(table, projectId) : { data: null, error: null };
  const [movRes, reqRes, custRes, drRes, logsRes, measRes, addRes, audRes, stkRes, phRes, biRes, mcRes, acRes, subRes, chRes, tkRes] = await Promise.all([
    warehouseRows('warehouseMovements', 'warehouse_movements'),
    warehouseRows('warehouseRequisitions', 'warehouse_requisitions'),
    warehouseRows('warehouseCustody', 'warehouse_custody'),
    optionalQuery<DataRow>(wants.has('dailyReports'), () => loadVerifiedRows((lastId, head) => {
      const query = supabase.from('daily_reports').select('id, data', { count: 'exact', head })
        .eq('project_id', projectId).order('id').limit(VERIFIED_PAGE_SIZE);
      return lastId ? query.gt('id', lastId) : query;
    })),
    optionalQuery<TaskLogDataRow>(wants.has('taskDailyLogs'), () => loadVerifiedRows((lastId, head) => {
      const query = supabase.from('task_daily_logs').select('id, task_id, data', { count: 'exact', head })
        .eq('project_id', projectId).order('id').limit(VERIFIED_PAGE_SIZE);
      return lastId ? query.gt('id', lastId) : query;
    })),
    optionalQuery<DataRow>(wants.has('measurements'), () => loadVerifiedRows((lastId, head) => {
      const query = supabase.from('measurements').select('id, data', { count: 'exact', head })
        .eq('project_id', projectId).order('id').limit(VERIFIED_PAGE_SIZE);
      return lastId ? query.gt('id', lastId) : query;
    })),
    optionalQuery<DataRow>(wants.has('additives'), () => loadVerifiedRows((lastId, head) => {
      const query = supabase.from('additives').select('id, data', { count: 'exact', head })
        .eq('project_id', projectId).order('id').limit(VERIFIED_PAGE_SIZE);
      return lastId ? query.gt('id', lastId) : query;
    })),
    optionalQuery<DataRow>(wants.has('auditLogs'), () => loadVerifiedRows((lastId, head) => {
      const query = supabase.from('audit_logs').select('id, data', { count: 'exact', head })
        .eq('project_id', projectId).order('id').limit(VERIFIED_PAGE_SIZE);
      return lastId ? query.gt('id', lastId) : query;
    })),
    optionalQuery<DataRow>(wants.has('stockMovements'), () => loadVerifiedRows((lastId, head) => {
      const query = supabase.from('stock_movements').select('id, data', { count: 'exact', head })
        .eq('project_id', projectId).order('id').limit(VERIFIED_PAGE_SIZE);
      return lastId ? query.gt('id', lastId) : query;
    })),
    optionalQuery<DataRow>(wants.has('materialPriceHistory'), () => loadVerifiedRows((lastId, head) => {
      const query = supabase.from('material_price_history').select('id, data', { count: 'exact', head })
        .eq('project_id', projectId).order('id').limit(VERIFIED_PAGE_SIZE);
      return lastId ? query.gt('id', lastId) : query;
    })),
    optionalQuery<DataRow>(wants.has('budgetItems'), () => loadVerifiedRows((lastId, head) => {
      const query = supabase.from('budget_items').select('id, data', { count: 'exact', head })
        .eq('project_id', projectId).order('id').limit(VERIFIED_PAGE_SIZE);
      return lastId ? query.gt('id', lastId) : query;
    })),
    optionalQuery<DataRow>(wants.has('materialComparisons'), () => loadVerifiedRows((lastId, head) => {
      const query = supabase.from('material_comparisons').select('id, data', { count: 'exact', head })
        .eq('project_id', projectId).order('id').limit(VERIFIED_PAGE_SIZE);
      return lastId ? query.gt('id', lastId) : query;
    })),
    optionalQuery<DataRow>(wants.has('analyticCompositions'), () => loadVerifiedRows((lastId, head) => {
      const query = supabase.from('analytic_compositions').select('id, data', { count: 'exact', head })
        .eq('project_id', projectId).order('id').limit(VERIFIED_PAGE_SIZE);
      return lastId ? query.gt('id', lastId) : query;
    })),
    optionalQuery<DataRow>(wants.has('subcontracts'), () => loadVerifiedRows((lastId, head) => {
      const query = supabase.from('subcontracts').select('id, data', { count: 'exact', head })
        .eq('project_id', projectId).order('id').limit(VERIFIED_PAGE_SIZE);
      return lastId ? query.gt('id', lastId) : query;
    })),
    optionalQuery<ChapterDataRow>(wants.has('eapChapters'), () => loadVerifiedRows((lastId, head) => {
      const query = supabase.from('eap_chapters').select('id, parent_id, order_index, data', { count: 'exact', head })
        .eq('project_id', projectId).order('id').limit(VERIFIED_PAGE_SIZE);
      return lastId ? query.gt('id', lastId) : query;
    })),
    optionalQuery<TaskDataRow>(wants.has('tasks'), () => loadVerifiedRows((lastId, head) => {
      const query = supabase.from('tasks').select('id, chapter_id, parent_task_id, order_index, data', { count: 'exact', head })
        .eq('project_id', projectId).order('id').limit(VERIFIED_PAGE_SIZE);
      return lastId ? query.gt('id', lastId) : query;
    })),
  ]);

  const resultByCollection: Record<ProjectCollectionKey, QueryResult<unknown>> = {
    warehouseMovements: movRes,
    warehouseRequisitions: reqRes,
    warehouseCustody: custRes,
    dailyReports: drRes,
    taskDailyLogs: logsRes,
    measurements: measRes,
    additives: addRes,
    auditLogs: audRes,
    stockMovements: stkRes,
    materialPriceHistory: phRes,
    budgetItems: biRes,
    materialComparisons: mcRes,
    analyticCompositions: acRes,
    subcontracts: subRes,
    eapChapters: chRes,
    tasks: tkRes,
  };
  const failed = requested.filter(collection => resultByCollection[collection].error);
  if (options.strict && failed.length > 0) throw new ProjectHydrationError(failed);
  let loaded = requested.filter(collection => !resultByCollection[collection].error);
  // Capítulos e tarefas formam uma única fotografia hierárquica. Em uma
  // hidratação não estrita, o sucesso isolado de uma dessas consultas não pode
  // promover a outra (que falhou) a coleção carregada durante a confirmação.
  // Descarte o par inteiro para que uma próxima hidratação tente ambos de novo.
  if (failed.includes('eapChapters') || failed.includes('tasks')) {
    loaded = loaded.filter(collection => collection !== 'eapChapters' && collection !== 'tasks');
  }
  const loadedSet = new Set(loaded);

  const movements = loadedSet.has('warehouseMovements') ? (movRes.data ?? []).map(r => r.data as WarehouseMovement) : null;
  const requisitions = loadedSet.has('warehouseRequisitions') ? (reqRes.data ?? []).map(r => r.data as WarehouseRequisition) : null;
  const custody = loadedSet.has('warehouseCustody') ? (custRes.data ?? []).map(r => r.data as CustodyTerm) : null;
  const dailyReports = loadedSet.has('dailyReports') ? (drRes.data ?? []).map(r => r.data as DailyReport) : null;
  const taskLogs = loadedSet.has('taskDailyLogs') ? (logsRes.data ?? []).map(r => ({
    taskId: r.task_id,
    log: r.data as DailyProductionLog,
  })) : null;
  const measurements = loadedSet.has('measurements') ? (measRes.data ?? []).map(r => r.data as SavedMeasurement) : null;
  const additives = loadedSet.has('additives') ? (addRes.data ?? []).map(r => r.data as Additive) : null;
  const auditLogs = loadedSet.has('auditLogs') ? (audRes.data ?? []).map(hydrateAuditLogRow) : null;
  const stockMovements = loadedSet.has('stockMovements') ? (stkRes.data ?? []).map(r => r.data as StockMovement) : null;
  const priceHistory = loadedSet.has('materialPriceHistory') ? (phRes.data ?? []).map(r => r.data as PriceHistoryEntry) : null;
  const budgetItems = loadedSet.has('budgetItems') ? (biRes.data ?? []).map(r => r.data as BudgetItem) : null;
  const materialComparisons = loadedSet.has('materialComparisons') ? (mcRes.data ?? []).map(r => r.data as MaterialComparison) : null;
  const analyticCompositions = loadedSet.has('analyticCompositions') ? (acRes.data ?? []).map(r => r.data as AdditiveComposition) : null;
  const subcontracts = loadedSet.has('subcontracts') ? (subRes.data ?? []).map(r => r.data as Subcontract) : null;

  const next: Project = { ...project };
  if (movements !== null || requisitions !== null || custody !== null) {
    const existing = project.warehouse ?? {
      locations: [], items: [], movements: [], requisitions: [], equipments: [], equipmentGroups: [], custodyTerms: [],
    };
    next.warehouse = {
      ...existing,
      movements: movements ?? existing.movements,
      requisitions: requisitions ?? existing.requisitions,
      custodyTerms: custody ?? existing.custodyTerms,
    };
  }
  if (dailyReports !== null) next.dailyReports = dailyReports;
  // As tabelas normalizadas são a fonte de verdade, inclusive quando vazias.
  if (measurements !== null) next.measurements = measurements;
  if (additives !== null) next.additives = additives;
  if (auditLogs !== null) next.auditLogs = auditLogs;
  if (stockMovements !== null) next.stockMovements = stockMovements;
  if (priceHistory !== null) next.materialPriceHistory = priceHistory;
  if (budgetItems !== null) next.budgetItems = budgetItems;
  if (materialComparisons !== null) next.materialComparisons = materialComparisons;
  if (analyticCompositions !== null) next.analyticCompositions = analyticCompositions;
  if (loadedSet.has('subcontracts')) next.subcontracts = reconcileSubcontracts(project.subcontracts, subcontracts);

  const chapterRows = loadedSet.has('eapChapters') ? (chRes.data ?? []) : null;
  const taskRows = loadedSet.has('tasks') ? (tkRes.data ?? []) : null;
  const knownTasks = taskRows !== null ? new Set(taskRows.map(row => row.id)) : new Set(buildSnapshot(project, ['tasks']).tasks.keys());
  if (taskLogs?.some(row => !knownTasks.has(row.taskId))) throw new ProjectHydrationError(['taskDailyLogs']);
  if (chapterRows !== null && taskRows !== null) {
    const chapterIds = new Set(chapterRows.map(row => row.id));
    if (taskRows.some(row => !chapterIds.has(row.chapter_id) || (row.parent_task_id && !knownTasks.has(row.parent_task_id)))) {
      throw new ProjectHydrationError(['tasks', 'eapChapters']);
    }
    const parents = new Map(taskRows.map(row => [row.id, row.parent_task_id]));
    const checked = new Set<string>();
    for (const row of taskRows) {
      const path = new Set<string>();
      let id: string | null = row.id;
      while (id && !checked.has(id)) {
        if (path.has(id)) throw new ProjectHydrationError(['tasks']);
        path.add(id); id = parents.get(id) ?? null;
      }
      path.forEach(id => checked.add(id));
    }
  }
  const logsByTask = new Map<string, DailyProductionLog[]>();
  if (taskLogs !== null) {
    for (const { taskId, log } of taskLogs) {
      const rows = logsByTask.get(taskId) ?? [];
      rows.push(log);
      logsByTask.set(taskId, rows);
    }
  }

  if (chapterRows !== null && taskRows !== null) {
    type TR = NonNullable<typeof taskRows>[number];
    const childrenByParent = new Map<string, TR[]>();
    const rootTasksByChapter = new Map<string, TR[]>();
    for (const row of taskRows) {
      if (row.parent_task_id) {
        const children = childrenByParent.get(row.parent_task_id) ?? [];
        children.push(row);
        childrenByParent.set(row.parent_task_id, children);
      } else {
        const roots = rootTasksByChapter.get(row.chapter_id) ?? [];
        roots.push(row);
        rootTasksByChapter.set(row.chapter_id, roots);
      }
    }

    const buildTask = (row: TR): Task => {
      const task = { ...(row.data as object) } as Task;
      task.id = row.id;
      const children = (childrenByParent.get(row.id) ?? [])
        .slice()
        .sort((left, right) => (left.order_index ?? 0) - (right.order_index ?? 0))
        .map(buildTask);
      if (children.length > 0) task.children = children;
      else delete task.children;
      if (taskLogs !== null) task.dailyLogs = logsByTask.get(row.id) ?? [];
      return task;
    };

    next.phases = chapterRows
      .slice()
      .sort((left, right) => (left.order_index ?? 0) - (right.order_index ?? 0))
      .map(chapter => {
        const phase = { ...(chapter.data as object) } as Phase;
        phase.id = chapter.id;
        if (chapter.parent_id) phase.parentId = chapter.parent_id;
        else delete (phase as Partial<Phase>).parentId;
        phase.order = chapter.order_index;
        phase.tasks = (rootTasksByChapter.get(chapter.id) ?? [])
          .slice()
          .sort((left, right) => (left.order_index ?? 0) - (right.order_index ?? 0))
          .map(buildTask);
        return phase;
      });
  } else if (taskLogs !== null) {
    next.phases = (project.phases ?? []).map(phase => mapPhaseTasks(phase, logsByTask, true));
  }

  pendingProjectHydrations.set(next, { projectId, collections: loaded });
  return next;
}

function mapPhaseTasks(phase: Phase, byTask: Map<string, DailyProductionLog[]>, replaceAll = false): Phase {
  return { ...phase, tasks: phase.tasks?.map(t => mapTask(t, byTask, replaceAll)) ?? [] };
}
function mapTask(task: Task, byTask: Map<string, DailyProductionLog[]>, replaceAll = false): Task {
  const next: Task = { ...task };
  if (replaceAll || byTask.has(task.id)) next.dailyLogs = byTask.get(task.id) ?? [];
  if (task.children?.length) next.children = task.children.map(c => mapTask(c, byTask, replaceAll));
  return next;
}

export function mergeHydratedProjectCollections(
  current: Project,
  hydrated: Project,
  collections: readonly ProjectCollectionKey[],
): Project {
  const loaded = new Set(normalizeProjectCollections(collections));
  const next: Project = { ...current };
  if (WAREHOUSE_REMOTE_SYNC_COLLECTIONS.some(collection => loaded.has(collection))) {
    const currentWarehouse = current.warehouse;
    const hydratedWarehouse = hydrated.warehouse;
    if (hydratedWarehouse) {
      next.warehouse = {
        ...hydratedWarehouse,
        movements: loaded.has('warehouseMovements') ? hydratedWarehouse.movements : currentWarehouse?.movements ?? [],
        requisitions: loaded.has('warehouseRequisitions') ? hydratedWarehouse.requisitions : currentWarehouse?.requisitions ?? [],
        custodyTerms: loaded.has('warehouseCustody') ? hydratedWarehouse.custodyTerms : currentWarehouse?.custodyTerms ?? [],
      };
    }
  }
  if (loaded.has('dailyReports')) next.dailyReports = hydrated.dailyReports;
  if (loaded.has('measurements')) next.measurements = hydrated.measurements;
  if (loaded.has('additives')) next.additives = hydrated.additives;
  if (loaded.has('auditLogs')) next.auditLogs = hydrated.auditLogs;
  if (loaded.has('stockMovements')) next.stockMovements = hydrated.stockMovements;
  if (loaded.has('materialPriceHistory')) next.materialPriceHistory = hydrated.materialPriceHistory;
  if (loaded.has('budgetItems')) next.budgetItems = hydrated.budgetItems;
  if (loaded.has('materialComparisons')) next.materialComparisons = hydrated.materialComparisons;
  if (loaded.has('analyticCompositions')) next.analyticCompositions = hydrated.analyticCompositions;
  if (loaded.has('subcontracts')) next.subcontracts = hydrated.subcontracts;
  if (loaded.has('eapChapters') || loaded.has('tasks')) next.phases = hydrated.phases;
  else if (loaded.has('taskDailyLogs')) {
    const logsByTask = new Map<string, DailyProductionLog[]>();
    for (const phase of hydrated.phases ?? []) collectTaskLogs(phase.tasks ?? [], logsByTask);
    next.phases = (current.phases ?? []).map(phase => mapPhaseTasks(phase, logsByTask, true));
  }
  return inheritProjectWriteOrigin(current, next);
}

function mergeRowsById<T>(baseline: Map<string, T>, local: Map<string, T>, remote: Map<string, T>, mergeFields = true): Map<string, T> | null {
  const merged = new Map<string, T>();
  const ids = new Set([...baseline.keys(), ...remote.keys(), ...local.keys()]);
  for (const id of ids) {
    const before = baseline.get(id);
    const edited = local.get(id);
    const incoming = remote.get(id);
    const localChanged = !shallowEqualJSON(before, edited);
    const remoteChanged = !shallowEqualJSON(before, incoming);
    if (localChanged && remoteChanged && !shallowEqualJSON(edited, incoming)) {
      if (!mergeFields) return null;
      const result = mergeConcurrentFields(before, edited, incoming);
      if (result.conflicts.length) return null;
      if (result.value !== undefined) merged.set(id, result.value);
      continue;
    }
    const chosen = localChanged ? edited : incoming;
    if (chosen !== undefined) merged.set(id, chosen);
  }
  return merged;
}

/** Mescla IDs e campos independentes; colisões preservam o rascunho para aviso ao usuário. */
export function mergeProjectRecordsThreeWay(
  baseline: Project,
  local: Project,
  remote: Project,
  collections: readonly ProjectCollectionKey[],
): Project | null {
  const selected = new Set(normalizeProjectCollections(collections));
  const before = buildSnapshot(baseline, [...selected]);
  const edited = buildSnapshot(local, [...selected]);
  const incoming = buildSnapshot(remote, [...selected]);
  const mergedMaps = new Map<ProjectCollectionKey, Map<string, unknown>>();
  for (const collection of selected) {
    const key = SNAPSHOT_MAP_BY_COLLECTION[collection];
    if (collection === 'warehouseMovements' || collection === 'warehouseRequisitions' || collection === 'warehouseCustody') {
      // O Almoxarifado só é incorporado pela versão própria de suas RPCs.
      // Uma edição local nele nunca é conciliada por inferência.
      if (!shallowEqualJSON([...before[key]], [...edited[key]])) return null;
    }
    const rows = mergeRowsById(
      before[key] as Map<string, unknown>,
      edited[key] as Map<string, unknown>,
      incoming[key] as Map<string, unknown>,
      !['auditLogs', 'stockMovements', 'materialPriceHistory'].includes(collection),
    );
    if (!rows) return null;
    mergedMaps.set(collection, rows);
  }
  const rows = <T,>(key: ProjectCollectionKey) => [...(mergedMaps.get(key)?.values() ?? [])] as T[];
  const result = inheritProjectWriteOrigin(local, mergeHydratedProjectCollections(local, remote, collections));
  if (selected.has('dailyReports')) result.dailyReports = rows<DailyReport>('dailyReports');
  if (selected.has('measurements')) result.measurements = rows<SavedMeasurement>('measurements');
  if (selected.has('additives')) result.additives = rows<Additive>('additives');
  if (selected.has('auditLogs')) result.auditLogs = rows<AuditLog>('auditLogs');
  if (selected.has('stockMovements')) result.stockMovements = rows<StockMovement>('stockMovements');
  if (selected.has('materialPriceHistory')) result.materialPriceHistory = rows<PriceHistoryEntry>('materialPriceHistory');
  if (selected.has('budgetItems')) result.budgetItems = rows<BudgetItem>('budgetItems');
  if (selected.has('materialComparisons')) result.materialComparisons = rows<MaterialComparison>('materialComparisons');
  if (selected.has('analyticCompositions')) result.analyticCompositions = rows<AdditiveComposition>('analyticCompositions');
  if (selected.has('subcontracts')) result.subcontracts = rows<Subcontract>('subcontracts');

  if (selected.has('eapChapters') || selected.has('tasks')) {
    const chapters = mergedMaps.get('eapChapters') as Map<string, ChapterRow>;
    const tasks = mergedMaps.get('tasks') as Map<string, TaskRow>;
    const logs = selected.has('taskDailyLogs')
      ? mergedMaps.get('taskDailyLogs') as Map<string, { taskId: string; log: DailyProductionLog }>
      : buildSnapshot(local, ['taskDailyLogs']).taskLogs;
    const logsByTask = new Map<string, DailyProductionLog[]>();
    for (const { taskId, log } of logs.values()) {
      const taskLogs = logsByTask.get(taskId) ?? [];
      taskLogs.push(log);
      logsByTask.set(taskId, taskLogs);
    }
    const buildTask = (id: string, active: Set<string>): Task | null => {
      const row = tasks.get(id);
      if (!row || active.has(id)) return null;
      const lineage = new Set(active).add(id);
      const children = [...tasks.entries()]
        .filter(([, candidate]) => candidate.parent_task_id === id)
        .sort((left, right) => left[1].order_index - right[1].order_index)
        .map(([childId]) => buildTask(childId, lineage))
        .filter((child): child is Task => child !== null);
      return {
        ...(row.data as Task), id,
        dailyLogs: logsByTask.get(id) ?? [],
        ...(children.length ? { children } : {}),
      };
    };
    result.phases = [...chapters.entries()]
      .sort((left, right) => left[1].order_index - right[1].order_index)
      .map(([id, row]) => ({
        ...(row.data as Phase), id,
        tasks: [...tasks.entries()]
          .filter(([, candidate]) => candidate.chapter_id === id && !candidate.parent_task_id)
          .sort((left, right) => left[1].order_index - right[1].order_index)
          .map(([taskId]) => buildTask(taskId, new Set()))
          .filter((task): task is Task => task !== null),
      }));
  } else if (selected.has('taskDailyLogs')) {
    const logsByTask = new Map<string, DailyProductionLog[]>();
    for (const { taskId, log } of mergedMaps.get('taskDailyLogs')!.values() as IterableIterator<{ taskId: string; log: DailyProductionLog }>) {
      const taskLogs = logsByTask.get(taskId) ?? [];
      taskLogs.push(log);
      logsByTask.set(taskId, taskLogs);
    }
    result.phases = (local.phases ?? []).map(phase => mapPhaseTasks(phase, logsByTask, true));
  }
  return result;
}

function collectTaskLogs(tasks: Task[], target: Map<string, DailyProductionLog[]>) {
  for (const task of tasks) {
    target.set(task.id, task.dailyLogs ?? []);
    if (task.children?.length) collectTaskLogs(task.children, target);
  }
}


// ============== SAVE: STRIP + SYNC ==============

/**
 * Retorna uma cópia do projeto SEM as coleções normalizadas, para reduzir o
 * payload de `data_json`. As coleções continuam vivas em memória.
 */
export function stripNormalizedCollections(project: Project): Project {
  const next: Project = { ...project };
  if (project.warehouse) {
    next.warehouse = {
      ...project.warehouse,
      movements: [],
      requisitions: [],
      custodyTerms: [],
    };
  }
  next.dailyReports = [];
  next.measurements = [];
  next.additives = [];
  next.auditLogs = [];
  next.stockMovements = [];
  next.materialPriceHistory = [];
  next.budgetItems = [];
  next.materialComparisons = [];
  next.analyticCompositions = [];
  // Contratos terceirizados também ficam no data_json como cópia de segurança.
  // O volume é pequeno e evita perder um pacote se a tabela normalizada falhar.
  next.subcontracts = project.subcontracts ?? [];
  // EAP normalizada em eap_chapters/tasks — não persistir mais em data_json.
  next.phases = [];
  return next;
}

function changedRows<T>(previous: Map<string, T>, current: Map<string, T>) {
  const upserts: Array<{ id: string; row: T }> = [];
  const deletes: string[] = [];
  for (const [id, row] of current) {
    if (!previous.has(id) || !shallowEqualJSON(previous.get(id), row)) upserts.push({ id, row });
  }
  for (const id of previous.keys()) if (!current.has(id)) deletes.push(id);
  return { upserts, deletes };
}

function changedMetadataFields(before: Project | null, next: Project) {
  const previous = (before ?? {}) as unknown as Record<string, unknown>;
  const proposed = next as unknown as Record<string, unknown>;
  const keys = [...new Set([...Object.keys(previous), ...Object.keys(proposed)])]
    .filter(key => key !== 'warehouse' && !shallowEqualJSON(previous[key], proposed[key]));
  if (!keys.length) return undefined;
  return { expected: Object.fromEntries(keys.filter(key => key in previous).map(key => [key, previous[key]])),
    next: Object.fromEntries(keys.filter(key => key in proposed).map(key => [key, proposed[key]])) };
}

function assertProductionLogIntent(
  previous: Snapshot,
  next: Snapshot,
  changes: ReturnType<typeof changedRows<{ taskId: string; log: DailyProductionLog }>>,
  audit: ReturnType<typeof changedRows<AuditLog>>,
): void {
  const events = audit.upserts.map(({ row }) => row);
  const matches = (id: string, taskId: string, action: string) => events.some(event =>
    event.entityType === 'task' && event.entityId === taskId && event.action === action
    && (event.metadata as { logId?: string } | undefined)?.logId === id);
  for (const [id, row] of next.taskLogs) {
    if (!next.tasks.has(row.taskId)) throw new Error(`O apontamento ${id} perdeu o vínculo com a tarefa. A gravação foi interrompida.`);
  }
  for (const { id, row } of changes.upserts) {
    const before = previous.taskLogs.get(id);
    if (before && before.taskId !== row.taskId) {
      throw new Error(`O apontamento ${id} mudou de tarefa sem reconciliação explícita.`);
    }
    if (!matches(id, row.taskId, before ? 'updated' : 'created')) {
      throw new Error(`O apontamento ${id} mudou sem ação auditada. A gravação foi interrompida.`);
    }
  }
  for (const id of changes.deletes) {
    const before = previous.taskLogs.get(id)!;
    if (!matches(id, before.taskId, 'deleted')) {
      throw new Error(`A exclusão do apontamento ${id} não foi autorizada por ação auditada.`);
    }
  }
}

function assertMeasurementIntent(
  previous: Snapshot,
  changes: ReturnType<typeof changedRows<SavedMeasurement>>,
  audit: ReturnType<typeof changedRows<AuditLog>>,
): void {
  const events = audit.upserts.map(({ row }) => row);
  const allowedUpdates = new Set<AuditLog['action']>(['updated', 'approved', 'rejected', 'submitted_for_review']);
  for (const { id } of changes.upserts) {
    const before = previous.measurements.has(id);
    if (!events.some(event => event.entityType === 'measurement' && event.entityId === id
      && (before ? allowedUpdates.has(event.action) : event.action === 'created'))) {
      throw new Error(`A medição ${id} mudou sem ação auditada. A gravação foi interrompida.`);
    }
  }
  for (const id of changes.deletes) {
    if (!events.some(event => event.entityType === 'measurement' && event.entityId === id && event.action === 'deleted')) {
      throw new Error(`A exclusão da medição ${id} não foi autorizada por ação auditada.`);
    }
  }
}

/** Unloaded history remains append-only: keep acknowledged IDs without claiming a full read. */
function buildSaveSnapshot(project: Project, previous: Snapshot): Snapshot {
  const next = buildSnapshot(project, [...previous.loadedCollections]);
  next.auditLogs = new Map(previous.auditLogs);
  for (const log of project.auditLogs ?? []) if (!next.auditLogs.has(log.id)) next.auditLogs.set(log.id, log);
  return next;
}

/** A recovered draft may contain already confirmed audits. Read IDs only,
 * never their historical payload or permission to reuse an old deletion intent. */
export async function acknowledgeExistingProjectAudits(project: Project): Promise<void> {
  const previous = snapshots.get(project.id);
  if (!previous) return;
  const candidates = (project.auditLogs ?? []).filter(log => !previous.auditLogs.has(log.id));
  for (let offset = 0; offset < candidates.length; offset += 200) {
    const batch = candidates.slice(offset, offset + 200);
    const { data, error } = await withReadDeadline(supabase.from('audit_logs').select('id')
      .eq('project_id', project.id).in('id', batch.map(log => log.id)));
    if (error) throw error;
    const confirmed = new Set((data ?? []).map(row => row.id));
    // A project switch/hydration invalidating this baseline cannot acknowledge another one.
    if (snapshots.get(project.id) !== previous) throw new Error('A fotografia da obra mudou antes da conferência da auditoria.');
    for (const log of batch) if (confirmed.has(log.id)) previous.auditLogs.set(log.id, log);
  }
}

/**
 * Confirma a Produção em uma única transação quando ela é o único domínio
 * normalizado alterado. `null` sinaliza que o save geral deve seguir o caminho
 * de compatibilidade apenas para alterações sem dados críticos. Uma RPC
 * ausente nunca autoriza salvar quantitativos em etapas separadas.
 */
export async function syncProductionAtomically(
  project: Project,
  slim: Project,
  organizationId: string,
  expectedUpdatedAt: string,
  capture?: ProductionCaptureChange,
  onPrepared?: (args: Record<string, unknown>) => Promise<void>,
  concurrent?: ConcurrentProjectSave,
): Promise<string | null> {
  assertProjectDeletionSafety(project);
  const previous = snapshots.get(project.id);
  if (!previous?.loadedCollections.has('eapChapters') || !previous.loadedCollections.has('tasks')) return null;
  const next = buildSaveSnapshot(project, previous);
  const deleting = hasProductionDeletions(project);
  const productionKeys = new Set(['chapters', 'tasks', 'taskLogs', 'auditLogs']);
  for (const key of Object.values(SNAPSHOT_MAP_BY_COLLECTION)) {
    if (productionKeys.has(key)) continue;
    const before = previous[key];
    const after = next[key];
    const changes = changedRows(before as Map<string, unknown>, after as Map<string, unknown>);
    if (changes.upserts.length > 0 || changes.deletes.length > 0) {
      if (deleting) throw new Error('Confirme as alterações desta área antes de excluir uma tarefa ou capítulo.');
      return null;
    }
  }
  const chapters = changedRows(previous.chapters, next.chapters);
  const tasks = changedRows(previous.tasks, next.tasks);
  const logs = changedRows(previous.taskLogs, next.taskLogs);
  const audit = changedRows(previous.auditLogs, next.auditLogs);
  assertProductionLogIntent(previous, next, logs, audit);
  const metadataChanged = !shallowEqualJSON(previous.projectData, slim);
  if (audit.deletes.length > 0 || audit.upserts.some(({ id, row }) => previous.auditLogs.has(id) || !['task', 'project'].includes(row.entityType))) {
    if (deleting) throw new Error('A exclusão precisa de uma auditoria nova da operação.');
    return null;
  }
  if (chapters.upserts.length + chapters.deletes.length + tasks.upserts.length + tasks.deletes.length
    + logs.upserts.length + logs.deletes.length + audit.upserts.length === 0 && !capture
    && !(metadataChanged && projectWriteOrigin(project) === 'gantt')) return null;

  const startedAt = Date.now();
  const recordCount = chapters.upserts.length + chapters.deletes.length + tasks.upserts.length
    + tasks.deletes.length + logs.upserts.length + logs.deletes.length + audit.upserts.length;
  if (recordCount > 500 && !deleting && !concurrent) return null;
  if (concurrent) {
    const rows = <T,>(table: string, before: Map<string, T>, diff: ReturnType<typeof changedRows<T>>,
      convert: (id: string, row: T) => Record<string, unknown>): ProjectFieldBatch => ({ table,
      upserts: diff.upserts.map(({ id, row }) => ({ id, row: convert(id, row),
        expected: before.has(id) ? convert(id, before.get(id)!) : null })),
      deletes: diff.deletes.map(id => ({ id, expected: convert(id, before.get(id)!) })),
    });
    let request: ProjectFieldRequest = { domain: 'production',
      ...(projectWriteOrigin(project) === 'gantt' ? { origin: 'gantt' } : {}),
      ...(metadataChanged ? { metadata: changedMetadataFields(previous.projectData, slim) } : {}),
      changes: [rows('eap_chapters', previous.chapters, chapters, (id, row) => ({ id, ...row })),
        rows('tasks', previous.tasks, tasks, (id, row) => ({ id, ...row })),
        rows('task_daily_logs', previous.taskLogs, logs, (id, row) => ({ id, task_id: row.taskId,
          log_date: row.log.measurementPeriod ? null : row.log.date, data: row.log }))],
      audits: audit.upserts.map(({ id, row }) => ({ id, data: row })),
    };
    if (capture) {
      request = capture.recovering && capture.rpcArgs?.p_field_request
        ? capture.rpcArgs.p_field_request as ProjectFieldRequest
        : { ...request, capture: { planId: capture.before.id, captureId: capture.captureId,
          expected: { measures: capture.before.measures, scales: capture.before.scales },
          next: { measures: capture.after.measures, scales: capture.after.scales } } };
      await onPrepared?.({ p_field_request: request });
      return saveConcurrentProject(project, organizationId, request, { ...concurrent, onReceipt: receipt => {
        if (!receipt.capture || receipt.capture.planId !== capture.before.id || !Number.isSafeInteger(receipt.capture.revision)) {
          throw new Error('A nuvem não confirmou a planta. A tentativa continua preservada.');
        }
        capture.after.measures = receipt.capture.measures as typeof capture.after.measures;
        capture.after.scales = receipt.capture.scales as typeof capture.after.scales;
        capture.after.cloudRevision = receipt.capture.revision;
      } }, previous.loadedCollections);
    }
    return saveConcurrentProject(project, organizationId, request, concurrent, previous.loadedCollections);
  }
  const args = capture?.recovering && capture.rpcArgs ? capture.rpcArgs : {
    p_project_id: project.id,
    p_organization_id: organizationId,
    p_expected_updated_at: expectedUpdatedAt,
    p_name: slim.name,
    p_data: metadataChanged ? slim as unknown as Json : null,
    p_chapters_upsert: chapters.upserts.map(({ id, row }) => ({ id, ...row })) as unknown as Json,
    p_chapters_delete: chapters.deletes as unknown as Json,
    p_tasks_upsert: tasks.upserts.map(({ id, row }) => ({ id, ...row })) as unknown as Json,
    p_tasks_delete: tasks.deletes as unknown as Json,
    p_logs_upsert: logs.upserts.map(({ id, row }) => ({ id, task_id: row.taskId, log_date: row.log.measurementPeriod ? null : row.log.date, data: row.log })) as unknown as Json,
    p_logs_delete: logs.deletes as unknown as Json,
    p_audit_insert: audit.upserts.map(({ id, row }) => ({ id, data: row })) as unknown as Json,
  };
  if (capture && onPrepared) await onPrepared(args);
  const response = capture
    ? await supabase.rpc('commit_production_capture' as never, {
        ...args, p_capture_id: capture.captureId, p_plan_id: capture.before.id, p_plan_revision: capture.before.cloudRevision,
        p_measures: capture.after.measures, p_scales: capture.after.scales,
      } as never)
    : await supabase.rpc((projectWriteOrigin(project) === 'gantt' ? 'save_planning_domain' : 'save_production_domain') as never, args as never);
  const { data, error } = response;
  if (error) {
    recordSyncDiagnostic({ area: 'production', operation: 'save', outcome: error.code === 'P0002' ? 'conflict' : 'failed', durationMs: Date.now() - startedAt, recordCount });
    if (error.code === 'PGRST202' || error.code === '42883') throw Object.assign(new Error('A proteção de exclusão e gravação ainda não está disponível no servidor. Nenhum registro foi removido.'), { code: error.code });
    throw error;
  }
  const confirmed = capture ? (data as unknown as { updatedAt?: string; revision?: number })?.updatedAt : data;
  if (typeof confirmed !== 'string' || !confirmed) throw new Error('A transação da Produção não confirmou a versão salva.');
  if (capture) {
    const revision = (data as unknown as { revision?: number })?.revision;
    if (!Number.isSafeInteger(revision) || revision !== capture.before.cloudRevision! + 1) throw new Error('A revisão da planta não foi confirmada.');
    capture.after.cloudRevision = revision;
  }
  recordSyncDiagnostic({ area: 'production', operation: 'save', outcome: 'confirmed',
    durationMs: Date.now() - startedAt, recordCount });
  snapshots.set(project.id, next);
  return confirmed;
}

type NormalizedDomain = 'measurement' | 'additive' | 'materials' | 'costs';
export interface ConcurrentProjectSave {
  actorId: string;
  onReceipt?: (receipt: ProjectFieldReceipt) => void;
  onConfirmed: (project: Project) => void;
}

/** Apply only returned records; untouched rows retain their object identities. */
export function applyProjectFieldReceipt(project: Project, receipt: ProjectFieldReceipt): Project {
  let result = mergeProjectMetadata(project, receipt.metadata as Project);
  const batches = new Map(receipt.changes.map(batch => [batch.table, batch]));
  const replace = <T extends { id: string }>(table: string, current: T[]): T[] => {
    const batch = batches.get(table);
    if (!batch || !batch.upserts.length && !batch.deletes.length) return current;
    const deleted = new Set(batch.deletes), rows = new Map(batch.upserts.map(row => [String(row.id), row.data as T]));
    const updated = current.flatMap(row => deleted.has(row.id) ? [] : [rows.get(row.id) ?? row]);
    const ids = new Set(updated.map(row => row.id));
    for (const [id, row] of rows) if (!ids.has(id)) updated.push(row);
    return updated;
  };
  result = { ...result, measurements: replace('measurements', project.measurements ?? []),
    additives: replace('additives', project.additives ?? []), budgetItems: replace('budget_items', project.budgetItems ?? []),
    materialComparisons: replace('material_comparisons', project.materialComparisons ?? []),
    analyticCompositions: replace('analytic_compositions', project.analyticCompositions ?? []),
    materialPriceHistory: replace('material_price_history', project.materialPriceHistory ?? []),
    subcontracts: replace('subcontracts', project.subcontracts ?? []) };
  if (['eap_chapters', 'tasks', 'task_daily_logs'].some(table => batches.has(table))) {
    const originalTasks = new Map<string, Task>();
    const remember = (tasks: Task[]) => tasks.forEach(task => { originalTasks.set(task.id, task); remember(task.children ?? []); });
    project.phases.forEach(phase => remember(phase.tasks));
    const snapshot = buildSnapshot(project, ['eapChapters', 'tasks', 'taskDailyLogs']);
    for (const [table, map] of [['eap_chapters', snapshot.chapters], ['tasks', snapshot.tasks]] as const) {
      const batch = batches.get(table);
      if (!batch) continue;
      batch.deletes.forEach(id => map.delete(id));
      for (const row of batch.upserts) (map as Map<string, unknown>).set(String(row.id), row);
    }
    const logs = batches.get('task_daily_logs');
    logs?.deletes.forEach(id => snapshot.taskLogs.delete(id));
    logs?.upserts.forEach(row => snapshot.taskLogs.set(String(row.id), { taskId: String(row.task_id), log: row.data as DailyProductionLog }));
    const children = (parentId: string | null, chapterId: string, ancestors = new Set<string>()): Task[] => [...snapshot.tasks]
      .filter(([, row]) => row.chapter_id === chapterId && row.parent_task_id === parentId)
      .sort((a, b) => a[1].order_index - b[1].order_index).map(([id, row]) => {
        if (ancestors.has(id)) throw new Error('A nuvem retornou uma hierarquia inválida.');
        const descendants = children(id, chapterId, new Set(ancestors).add(id));
        const task = { ...(row.data as Task), id,
          dailyLogs: [...snapshot.taskLogs.values()].filter(log => log.taskId === id).map(log => log.log) };
        if (descendants.length) task.children = descendants; else delete task.children;
        const original = originalTasks.get(id);
        return original && shallowEqualJSON(original, task) ? original : task;
      });
    result.phases = [...snapshot.chapters].sort((a, b) => a[1].order_index - b[1].order_index).map(([id, row]) => {
      const phase = { ...(row.data as Phase), id, order: row.order_index, parentId: row.parent_id ?? undefined, tasks: children(null, id) };
      const original = project.phases.find(value => value.id === id);
      return original && shallowEqualJSON(original, phase) ? original : phase;
    });
  }
  return inheritProjectWriteOrigin(project, result);
}

async function saveConcurrentProject(project: Project, organizationId: string, request: ProjectFieldRequest,
  options: ConcurrentProjectSave, loaded: Set<ProjectCollectionKey>): Promise<string> {
  const receipt = await commitProjectFields(project.id, organizationId, options.actorId, request, received => {
    options.onReceipt?.(received);
    const accepted = applyProjectFieldReceipt(project, received);
    snapshots.set(project.id, buildSnapshot(accepted, [...loaded]));
    options.onConfirmed(accepted);
  }, project);
  return receipt.updatedAt;
}

export async function syncProjectMetadataAtomically(project: Project, organizationId: string,
  options: ConcurrentProjectSave & { expectedUpdatedAt: string }): Promise<string> {
  const before = snapshots.get(project.id);
  if (!before?.projectData) throw new ProjectSnapshotUnavailableError();
  const after = buildSaveSnapshot(project, before);
  let changed = false;
  for (const key of Object.values(SNAPSHOT_MAP_BY_COLLECTION)) {
    const diff = changedRows(before[key] as Map<string, unknown>, after[key] as Map<string, unknown>);
    if (diff.upserts.length || diff.deletes.length) changed = true;
  }
  if (changed) return syncCombinedFields(project, organizationId, options, before, after);
  const metadata = changedMetadataFields(before.projectData, stripNormalizedCollections(project));
  if (!metadata) return options.expectedUpdatedAt;
  return saveConcurrentProject(project, organizationId, { domain: 'metadata', changes: [], audits: [], metadata },
    options, before.loadedCollections);
}

async function syncCombinedFields(project: Project, organizationId: string, options: ConcurrentProjectSave,
  before: ReturnType<typeof buildSnapshot>, after: ReturnType<typeof buildSnapshot>): Promise<string> {
  if (['gantt','additiveSchedule'].includes(projectWriteOrigin(project) ?? '')) throw new Error('Confirme a alteração de planejamento antes de operar outra área.');
  const operations = new Map<string, ProjectFieldRequest>();
  const operation = (domain: string) => {
    if (!operations.has(domain)) operations.set(domain, { domain, changes: [], audits: [] });
    return operations.get(domain)!;
  };
  const logs = changedRows(before.taskLogs, after.taskLogs), audits = changedRows(before.auditLogs, after.auditLogs);
  assertProductionLogIntent(before, after, logs, audits);
  if (audits.deletes.length || audits.upserts.some(({ id }) => before.auditLogs.has(id))) throw new Error('O histórico confirmado não pode ser substituído.');
  const additive = changedRows(before.additives, after.additives);
  for (const collection of new Set<ProjectCollectionKey>([...before.loadedCollections, 'auditLogs'])) {
    if (collection === 'auditLogs') continue;
    const key = SNAPSHOT_MAP_BY_COLLECTION[collection];
    const diff = changedRows(before[key] as Map<string, unknown>, after[key] as Map<string, unknown>);
    if (!diff.upserts.length && !diff.deletes.length) continue;
    const productionTable = ({ eapChapters: 'eap_chapters', tasks: 'tasks', taskDailyLogs: 'task_daily_logs' } as Partial<Record<ProjectCollectionKey, string>>)[collection];
    const normalized = collection as DomainCollection;
    const table = productionTable ?? DOMAIN_TABLES[normalized];
    if (!table) throw new Error('Esta área exige uma operação própria. A tentativa foi preservada.');
    const domain = productionTable ? 'production' : normalized === 'measurements' ? 'measurement'
      : normalized === 'subcontracts' ? 'costs' : normalized === 'additives' || (additive.upserts.length + additive.deletes.length > 0 && normalized !== 'materialComparisons') ? 'additive' : 'materials';
    const convert = (id: string, value: unknown): Record<string, unknown> => {
      if (collection === 'taskDailyLogs') {
        const row = value as { taskId: string; log: DailyProductionLog };
        return { id, task_id: row.taskId, log_date: row.log.measurementPeriod ? null : row.log.date, data: row.log };
      }
      return productionTable ? { id, ...(value as Record<string, unknown>) } : domainRow(normalized, id, value);
    };
    operation(domain).changes.push({ table,
      upserts: diff.upserts.map(({ id, row }) => ({ id, row: convert(id, row), expected: before[key].has(id) ? convert(id, before[key].get(id)) : null })),
      deletes: diff.deletes.map(id => ({ id, expected: convert(id, before[key].get(id)) })),
    });
  }
  for (const { id, row } of audits.upserts) {
    const domain = row.entityType === 'task' ? 'production' : row.entityType === 'measurement' ? 'measurement'
      : row.entityType === 'additive' ? 'additive' : row.entityType === 'subcontract' ? 'costs'
        : row.entityType === 'project' ? (operations.has('production') ? 'production' : 'materials') : null;
    if (!domain) throw new Error('A auditoria exige a operação específica da área.');
    operation(domain).audits.push({ id, data: row });
  }
  if (operations.has('measurement')) assertMeasurementIntent(before, changedRows(before.measurements, after.measurements), audits);
  const metadata = changedMetadataFields(before.projectData, stripNormalizedCollections(project));
  if (metadata) operation('metadata').metadata = metadata;
  const order = ['production','additive','materials','measurement','costs','metadata'];
  return saveConcurrentProject(project, organizationId, { domain: 'combined', changes: [], audits: [],
    operations: order.flatMap(domain => operations.has(domain) ? [operations.get(domain)!] : []) }, options, before.loadedCollections);
}

type DomainCollection = 'measurements' | 'additives' | 'budgetItems' | 'materialComparisons'
  | 'analyticCompositions' | 'materialPriceHistory' | 'subcontracts';

const DOMAIN_TABLES: Record<DomainCollection, string> = {
  measurements: 'measurements', additives: 'additives', budgetItems: 'budget_items',
  materialComparisons: 'material_comparisons', analyticCompositions: 'analytic_compositions',
  materialPriceHistory: 'material_price_history', subcontracts: 'subcontracts',
};
const DOMAIN_COLLECTIONS: Record<NormalizedDomain, readonly DomainCollection[]> = {
  measurement: ['measurements'],
  additive: ['additives', 'budgetItems', 'analyticCompositions', 'materialPriceHistory'],
  materials: ['budgetItems', 'materialComparisons', 'analyticCompositions', 'materialPriceHistory'],
  costs: ['subcontracts'],
};
const DOMAIN_AUDIT_TYPE: Record<NormalizedDomain, AuditLog['entityType']> = {
  measurement: 'measurement', additive: 'additive', materials: 'project', costs: 'subcontract',
};

function domainRow(collection: DomainCollection, id: string, value: unknown): Record<string, unknown> {
  const data = value as Record<string, unknown>;
  const common = { id, data };
  switch (collection) {
    case 'measurements': return { ...common, number: data.number ?? null, status: data.status ?? null,
      start_date: data.startDate ?? null, end_date: data.endDate ?? null, issue_date: data.issueDate ?? null };
    case 'additives': return { ...common, name: data.name ?? null, status: data.status ?? null,
      version: data.version ?? null, imported_at: data.importedAt ?? null };
    case 'budgetItems': return { ...common, item: data.item ?? null, code: data.code ?? null,
      source: data.source ?? null, task_id: data.taskId ?? null, additive_id: data.additiveId ?? null };
    case 'materialComparisons': return { ...common, name: data.name ?? null, status: data.status ?? null };
    case 'analyticCompositions': return { ...common, code: data.code ?? null };
    case 'materialPriceHistory': return { ...common, item_key: data.itemCode ?? null };
    case 'subcontracts': return { ...common, name: data.name ?? null, contractor_name: data.contractorName ?? null,
      status: data.status ?? 'draft', contract_date: data.contractDate ?? null,
      contracted_value: data.contractedValue ?? null };
  }
}

/** Confirma Medição, Aditivo, Materiais ou Custos sem salvar outras coleções. */
export async function syncNormalizedDomainAtomically(
  project: Project, slim: Project, organizationId: string, expectedUpdatedAt: string,
  concurrent?: ConcurrentProjectSave,
): Promise<string | null> {
  assertProjectDeletionSafety(project);
  const previous = snapshots.get(project.id);
  if (!previous) return null;
  const next = buildSaveSnapshot(project, previous);
  const changes = new Map<ProjectCollectionKey, ReturnType<typeof changedRows<unknown>>>();
  for (const collection of new Set<ProjectCollectionKey>([...previous.loadedCollections, 'auditLogs'])) {
    const key = SNAPSHOT_MAP_BY_COLLECTION[collection];
    const diff = changedRows(previous[key] as Map<string, unknown>, next[key] as Map<string, unknown>);
    if (diff.upserts.length || diff.deletes.length) changes.set(collection, diff);
  }
  const audit = changes.get('auditLogs');
  const changedDomainCollections = [...changes.keys()].filter(key => key !== 'auditLogs');
  const newAuditTypes = new Set((audit?.upserts ?? []).map(({ row }) => (row as AuditLog).entityType));
  const domain: NormalizedDomain | null = changedDomainCollections.includes('measurements') || newAuditTypes.has('measurement') || !shallowEqualJSON(previous.projectData?.measurementDraft, slim.measurementDraft) || !shallowEqualJSON(previous.projectData?.contractInfo, slim.contractInfo)
    ? 'measurement'
    : changedDomainCollections.includes('subcontracts') || newAuditTypes.has('subcontract')
      ? 'costs'
      : changedDomainCollections.includes('additives') || newAuditTypes.has('additive')
        ? 'additive'
        : changedDomainCollections.some(key => ['budgetItems', 'materialComparisons', 'analyticCompositions', 'materialPriceHistory'].includes(key))
          ? 'materials' : null;
  if (!domain || audit?.deletes.length) return null;
  const allowed = new Set<ProjectCollectionKey>(DOMAIN_COLLECTIONS[domain]);
  if (changedDomainCollections.some(collection => !allowed.has(collection))) return null;
  if (audit?.upserts.some(({ id, row }) => previous.auditLogs.has(id)
    || (row as AuditLog).entityType !== DOMAIN_AUDIT_TYPE[domain])) return null;
  const batches = DOMAIN_COLLECTIONS[domain].flatMap(collection => {
    const diff = changes.get(collection);
    return diff ? [{ table: DOMAIN_TABLES[collection],
      upserts: diff.upserts.map(({ id, row }) => domainRow(collection, id, row)), deletes: diff.deletes }] : [];
  });
  const recordCount = batches.reduce((sum, batch) => sum + batch.upserts.length + batch.deletes.length, 0)
    + (audit?.upserts.length ?? 0);
  if ((recordCount === 0 && shallowEqualJSON(previous.projectData, slim)) || (recordCount > 500 && !concurrent)) return null;

  if (domain === 'measurement') assertMeasurementIntent(previous, changedRows(previous.measurements, next.measurements), changedRows(previous.auditLogs, next.auditLogs));
  if (concurrent) {
    return saveConcurrentProject(project, organizationId, { domain,
      ...(projectWriteOrigin(project) === 'additiveSchedule' ? { origin: 'additiveSchedule' } : {}),
      ...(!shallowEqualJSON(previous.projectData, slim) ? { metadata: changedMetadataFields(previous.projectData, slim) } : {}),
      changes: DOMAIN_COLLECTIONS[domain].flatMap(collection => {
        const diff = changes.get(collection);
        const before = previous[SNAPSHOT_MAP_BY_COLLECTION[collection]] as Map<string, unknown>;
        return diff ? [{ table: DOMAIN_TABLES[collection],
          upserts: diff.upserts.map(({ id, row }) => {
            const prior = before.get(id);
            const patch = collection === 'additives' && domain === 'additive'
              && projectWriteOrigin(project) === 'additiveSchedule' && before.has(id)
              ? additivePlanningPatch(prior, row) : null;
            return { id, row: patch ? { id, data: patch.row } : domainRow(collection, id, row),
              expected: patch ? { id, data: patch.expected }
                : before.has(id) ? domainRow(collection, id, prior) : null };
          }),
          deletes: diff.deletes.map(id => ({ id, expected: domainRow(collection, id, before.get(id)) })),
        }] : [];
      }), audits: (audit?.upserts ?? []).map(({ id, row }) => ({ id, data: row })),
    }, concurrent, previous.loadedCollections);
  }
  const startedAt = Date.now();
  const { data, error } = await supabase.rpc((projectWriteOrigin(project) === 'additiveSchedule' ? 'save_additive_planning_domain' : 'save_normalized_domain') as never, {
    p_project_id: project.id, p_organization_id: organizationId, p_expected_updated_at: expectedUpdatedAt,
    p_domain: domain, p_name: slim.name,
    p_data: shallowEqualJSON(previous.projectData, slim) ? null : slim as unknown as Json,
    p_changes: batches as unknown as Json,
    p_audit_insert: (audit?.upserts ?? []).map(({ id, row }) => ({ id, data: row })) as unknown as Json,
  } as never);
  if (error) {
    if ((error.code === 'PGRST202' || error.code === '42883') && domain !== 'measurement' && projectWriteOrigin(project) !== 'additiveSchedule') return null;
    recordSyncDiagnostic({ area: domain, operation: 'save', outcome: error.code === 'P0002' ? 'conflict' : 'failed',
      durationMs: Date.now() - startedAt, recordCount });
    throw error;
  }
  if (typeof data !== 'string' || !data) throw new Error(`A transação de ${domain} não confirmou a versão salva.`);
  recordSyncDiagnostic({ area: domain, operation: 'save', outcome: 'confirmed',
    durationMs: Date.now() - startedAt, recordCount });
  snapshots.set(project.id, next);
  return data;
}

/**
 * Faz diff entre o snapshot salvo e o projeto atual, e aplica
 * upsert/delete por linha nas tabelas normalizadas.
 *
 * A sincronização é estrita: qualquer falha impede o snapshot de avançar.
 */
export interface ProjectCollectionSyncOptions {
  /** Exclusivo para a criação inicial, quando o objeto em memória é a fonte completa. */
  allowCompleteWithoutSnapshot?: boolean;
}

type CloudOperation = () => Promise<unknown>;

function batches<T>(rows: T[], batchSize = 200): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < rows.length; index += batchSize) {
    result.push(rows.slice(index, index + batchSize));
  }
  return result;
}

async function runCloudOperations(operations: CloudOperation[], concurrency = 4): Promise<PromiseSettledResult<unknown>[]> {
  const results: PromiseSettledResult<unknown>[] = new Array(operations.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, operations.length) }, async () => {
    while (cursor < operations.length) {
      const index = cursor++;
      try {
        results[index] = { status: 'fulfilled', value: await operations[index]() };
      } catch (reason) {
        results[index] = { status: 'rejected', reason };
      }
    }
  }));
  return results;
}

export async function syncCollectionsToCloud(
  project: Project,
  userId?: string,
  options: ProjectCollectionSyncOptions = {},
): Promise<void> {
  assertNoUnsafeCriticalCollectionChanges(project);
  assertProjectDeletionSafety(project);
  if (hasProductionDeletions(project)) throw new Error('Exclusões da Produção precisam de confirmação atômica com a auditoria.');
  const projectId = project.id;
  const existingSnapshot = snapshots.get(projectId);
  if (!options.allowCompleteWithoutSnapshot) assertProjectSnapshotAvailable(projectId);
  const trackedCollections = existingSnapshot?.loadedCollections.size
    ? [...existingSnapshot.loadedCollections]
    : [...PROJECT_COLLECTION_KEYS];
  const prev = existingSnapshot ?? emptySnapshot();
  const next = existingSnapshot ? buildSaveSnapshot(project, existingSnapshot) : buildSnapshot(project, trackedCollections);
  const tracks = (collection: ProjectCollectionKey) => next.loadedCollections.has(collection);

  const ops: CloudOperation[] = [];

  if (tracks('warehouseMovements')) {
    ops.push(...diffAndSync('warehouse_movements', prev.movements, next.movements, projectId, userId, m => ({
      occurred_at: (m as WarehouseMovement).date ?? null,
    }), movement => normalizedDeletePolicy('warehouse_movements', movement)));
  }
  // Retiradas nunca são excluídas porque desapareceram de um snapshot local.
  // A exclusão administrativa usa uma RPC explícita, autenticada e auditada.
  if (tracks('warehouseRequisitions')) ops.push(...diffAndSync('warehouse_requisitions', prev.requisitions, next.requisitions, projectId, userId, undefined, () => false));
  if (tracks('warehouseCustody')) ops.push(...diffAndSync('warehouse_custody', prev.custody, next.custody, projectId, userId));
  if (tracks('dailyReports')) {
    ops.push(...diffAndSync('daily_reports', prev.dailyReports, next.dailyReports, projectId, userId, d => ({
      report_date: (d as DailyReport).date,
    }), () => false));
  }
  if (tracks('measurements')) {
    ops.push(...diffAndSync('measurements', prev.measurements, next.measurements, projectId, userId, m => {
      const meas = m as SavedMeasurement;
      return {
        number: meas.number ?? null,
        status: meas.status ?? null,
        start_date: meas.startDate ?? null,
        end_date: meas.endDate ?? null,
        issue_date: meas.issueDate ?? null,
      };
    }));
  }
  if (tracks('additives')) {
    ops.push(...diffAndSync('additives', prev.additives, next.additives, projectId, userId, a => {
      const add = a as Additive;
      return {
        name: add.name ?? null,
        status: add.status ?? null,
        version: add.version ?? null,
        imported_at: add.importedAt ?? null,
      };
    }));
  }
  if (tracks('auditLogs') || next.auditLogs.size > 0) {
    ops.push(...diffAndSync('audit_logs', prev.auditLogs, next.auditLogs, projectId, userId, l => {
      const log = l as AuditLog;
      return {
        entity_type: log.entityType ?? null,
        entity_id: log.entityId ?? null,
        action: log.action ?? null,
        occurred_at: log.at ?? null,
        user_id: log.userId ?? null,
      };
    }, () => false));
  }
  if (tracks('stockMovements')) {
    ops.push(...diffAndSync('stock_movements', prev.stockMovements, next.stockMovements, projectId, userId, s => {
      const stk = s as StockMovement;
      return {
        item_key: stk.itemKey ?? null,
        occurred_at: stk.date ? stk.date.slice(0, 10) : null,
        movement_type: stk.type ?? null,
      };
    }));
  }
  if (tracks('materialPriceHistory')) {
    ops.push(...diffAndSync('material_price_history', prev.priceHistory, next.priceHistory, projectId, userId, h => ({
      item_key: (h as PriceHistoryEntry).itemCode ?? null,
    })));
  }
  if (tracks('budgetItems')) {
    ops.push(...diffAndSync('budget_items', prev.budgetItems, next.budgetItems, projectId, userId, b => {
      const bi = b as BudgetItem;
      return {
        item: bi.item ?? null,
        code: bi.code ?? null,
        source: bi.source ?? null,
        task_id: bi.taskId ?? null,
        additive_id: bi.additiveId ?? null,
      };
    }));
  }
  if (tracks('materialComparisons')) {
    ops.push(...diffAndSync('material_comparisons', prev.materialComparisons, next.materialComparisons, projectId, userId, c => {
      const mc = c as MaterialComparison;
      return { name: mc.name ?? null, status: mc.status ?? null };
    }));
  }
  if (tracks('analyticCompositions')) {
    ops.push(...diffAndSync('analytic_compositions', prev.analyticCompositions, next.analyticCompositions, projectId, userId, a => ({
      code: (a as AdditiveComposition).code ?? null,
    })));
  }
  if (tracks('subcontracts')) {
    ops.push(...diffAndSync('subcontracts', prev.subcontracts, next.subcontracts, projectId, userId, s => {
      const subcontract = s as Subcontract;
      return { name: subcontract.name, contractor_name: subcontract.contractorName, status: subcontract.status, contract_date: subcontract.contractDate, contracted_value: subcontract.contractedValue };
    }));
  }
  if (tracks('taskDailyLogs')) ops.push(...diffAndSyncTaskLogs(prev.taskLogs, next.taskLogs, projectId, userId));
  if (tracks('eapChapters')) ops.push(...diffAndSyncEAP('eap_chapters', prev.chapters, next.chapters, projectId, userId));
  if (tracks('tasks')) ops.push(...diffAndSyncEAP('tasks', prev.tasks, next.tasks, projectId, userId));


  const startedAt = Date.now();
  const results = await runCloudOperations(ops);
  const failed = results.filter(r => r.status === 'rejected');
  if (ops.length > 0) recordSyncDiagnostic({ area: 'collections', operation: 'save',
    outcome: failed.length > 0 ? 'failed' : 'confirmed', durationMs: Date.now() - startedAt,
    operationCount: ops.length });
  if (failed.length > 0) {
    const reasons = failed
      .slice(0, 3)
      .map(result => result.status === 'rejected'
        ? String(result.reason instanceof Error ? result.reason.message : result.reason)
        : '')
      .filter(Boolean)
      .join('; ');
    console.warn(`[projectSync] ${failed.length}/${results.length} operações normalizadas falharam: ${reasons || 'motivo não informado'}`);
    throw Object.assign(new Error(`Falha ao persistir a estrutura normalizada da obra${reasons ? `: ${reasons}` : '.'}`), {
      cause: failed[0].status === 'rejected' ? failed[0].reason : undefined,
    });
  }

  snapshots.set(projectId, next);
}

/** Deve rodar antes do PATCH da obra, nunca após uma gravação parcial. */
export function assertNoUnsafeCriticalCollectionChanges(project: Project): void {
  const previous = snapshots.get(project.id);
  if (!previous) {
    const initial = buildSnapshot(project, ['taskDailyLogs', 'measurements']);
    if (initial.taskLogs.size || initial.measurements.size) {
      throw new Error('Importação com histórico de Produção ou Medição exige transação própria antes de criar a obra.');
    }
    return;
  }
  const next = buildSnapshot(project, [...previous.loadedCollections]);
  if (previous.loadedCollections.has('taskDailyLogs') && previous.loadedCollections.has('tasks')) {
    for (const [id, row] of previous.taskLogs) {
      if (!next.tasks.has(row.taskId)) {
        throw new Error(`A tarefa original do apontamento ${id} desapareceu. A gravação foi interrompida.`);
      }
    }
  }
  if ((previous.loadedCollections.has('taskDailyLogs') && (changedRows(previous.taskLogs, next.taskLogs).upserts.length + changedRows(previous.taskLogs, next.taskLogs).deletes.length > 0))
    || (previous.loadedCollections.has('measurements') && (changedRows(previous.measurements, next.measurements).upserts.length + changedRows(previous.measurements, next.measurements).deletes.length > 0))) {
    throw new Error('Produção diária ou Medição alterada fora da transação específica. Os dados anteriores foram preservados.');
  }
}

function diffAndSync<T extends { id: string }>(
  table: 'warehouse_movements' | 'warehouse_requisitions' | 'warehouse_custody' | 'daily_reports' | 'measurements' | 'additives' | 'audit_logs' | 'stock_movements' | 'material_price_history' | 'budget_items' | 'material_comparisons' | 'analytic_compositions' | 'subcontracts',
  prev: Map<string, T>,
  next: Map<string, T>,
  projectId: string,
  userId?: string,
  extraCols?: (item: T) => Record<string, unknown>,
  allowDelete?: (item: T) => boolean,
): CloudOperation[] {
  const ops: CloudOperation[] = [];

  // upserts (novos ou modificados)
  const upserts: Record<string, unknown>[] = [];
  for (const [id, item] of next) {
    const before = prev.get(id);
    if (!before || !shallowEqualJSON(before, item)) {
      upserts.push({
        id,
        project_id: projectId,
        data: item as unknown as Json,
        ...(extraCols ? extraCols(item) : {}),
        ...(before || table === 'audit_logs' ? {} : { created_by: userId ?? null }),
      });
    }
  }
  for (const batch of batches(upserts)) {
    ops.push(async () => {
      const r = await supabase.from(table).upsert(batch as never, { onConflict: 'id' });
      if (r.error) throw Object.assign(new Error(`${table} upsert: ${r.error.message}`), { cause: r.error });
    });
  }

  // deletes (presentes antes, ausentes agora)
  const toDelete: string[] = [];
  for (const [id, item] of prev) {
    if (!next.has(id) && (allowDelete?.(item) ?? true)) toDelete.push(id);
  }
  for (const batch of batches(toDelete)) {
    ops.push(async () => {
      const r = await supabase.from(table).delete().in('id', batch).eq('project_id', projectId);
      if (r.error) throw Object.assign(new Error(`${table} delete: ${r.error.message}`), { cause: r.error });
    });
  }

  return ops;
}

/**
 * Exclusões inferidas continuam válidas para ajustes administrativos que não
 * pertencem a uma retirada. Movimentos vinculados a retirada/devolução só
 * saem pela RPC explícita, evitando que outra tela apague estoque confirmado.
 */
export function normalizedDeletePolicy(
  table: 'warehouse_movements' | 'warehouse_requisitions' | 'daily_reports' | 'audit_logs',
  item: { originType?: WarehouseMovement['originType'] },
): boolean {
  if (table === 'warehouse_requisitions' || table === 'daily_reports' || table === 'audit_logs') return false;
  return item.originType !== 'withdrawal' && item.originType !== 'return';
}

function diffAndSyncTaskLogs(
  prev: Map<string, { taskId: string; log: DailyProductionLog }>,
  next: Map<string, { taskId: string; log: DailyProductionLog }>,
  projectId: string,
  userId?: string,
): CloudOperation[] {
  const ops: CloudOperation[] = [];
  const upserts: Record<string, unknown>[] = [];
  for (const [id, { taskId, log }] of next) {
    const before = prev.get(id);
    if (!before || before.taskId !== taskId || !shallowEqualJSON(before.log, log)) {
      upserts.push({
        id,
        project_id: projectId,
        task_id: taskId,
        log_date: log.measurementPeriod ? null : log.date,
        data: log as unknown as Json,
        ...(before ? {} : { created_by: userId ?? null }),
      });
    }
  }
  for (const batch of batches(upserts)) {
    ops.push(async () => {
      const r = await supabase.from('task_daily_logs').upsert(batch as never, { onConflict: 'id' });
      if (r.error) throw Object.assign(new Error(`task_daily_logs upsert: ${r.error.message}`), { cause: r.error });
    });
  }
  const toDelete: string[] = [];
  for (const id of prev.keys()) if (!next.has(id)) toDelete.push(id);
  for (const batch of batches(toDelete)) {
    ops.push(async () => {
      const r = await supabase.from('task_daily_logs').delete().in('id', batch).eq('project_id', projectId);
      if (r.error) throw Object.assign(new Error(`task_daily_logs delete: ${r.error.message}`), { cause: r.error });
    });
  }
  return ops;
}

function shallowEqualJSON(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b)
      && a.length === b.length
      && a.every((value, index) => shallowEqualJSON(value, b[index]));
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  // Campos undefined não existem no JSON enviado ao Supabase.
  const leftKeys = Object.keys(left).filter(key => left[key] !== undefined);
  const rightKeys = Object.keys(right).filter(key => right[key] !== undefined);
  return leftKeys.length === rightKeys.length
    && leftKeys.every(key => Object.prototype.hasOwnProperty.call(right, key)
      && shallowEqualJSON(left[key], right[key]));
}

function diffAndSyncEAP(
  table: 'eap_chapters' | 'tasks',
  prev: Map<string, ChapterRow | TaskRow>,
  next: Map<string, ChapterRow | TaskRow>,
  projectId: string,
  userId?: string,
): CloudOperation[] {
  const ops: CloudOperation[] = [];
  const upserts: Record<string, unknown>[] = [];
  for (const [id, row] of next) {
    const before = prev.get(id);
    if (!before || !shallowEqualJSON(before, row)) {
      const r = row as unknown as Record<string, unknown>;
      upserts.push({
        id,
        project_id: projectId,
        ...r,
        ...(before ? {} : { created_by: userId ?? null }),
      });
    }
  }
  for (const batch of batches(upserts)) {
    ops.push(async () => {
      const r = await supabase.from(table).upsert(batch as never, { onConflict: 'project_id,id' });
      if (r.error) throw Object.assign(new Error(`${table} upsert: ${r.error.message}`), { cause: r.error });
    });
  }
  const toDelete: string[] = [];
  for (const id of prev.keys()) if (!next.has(id)) toDelete.push(id);
  for (const batch of batches(toDelete)) {
    ops.push(async () => {
      const r = await supabase.from(table).delete().in('id', batch).eq('project_id', projectId);
      if (r.error) throw Object.assign(new Error(`${table} delete: ${r.error.message}`), { cause: r.error });
    });
  }
  return ops;
}

