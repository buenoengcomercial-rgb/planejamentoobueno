import { isContractedAdditive } from '@/lib/contractedAdditiveSchedule';
import { registerPendingCloudSave } from '@/lib/pendingCloudSaves';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FileCheck2, Plus } from 'lucide-react';
import ProductionQuantityDetails, { QuantityEntryInput } from '@/components/ProductionQuantityDetails';
import { Dialog, DialogContent, DialogTitle, DialogDescription } from '@/components/ui/dialog';
import { addMeasuredPeriod, captureMeasurement, deleteMeasuredRow, editMeasuredRow, editMeasuredBulletin, entryFor, fiscalSubmissionCurrent, isPeriodLocked, fiscalAdjustmentLabel, fiscalTotalLabel, measurementBulletin, measurementFiscalTotals, monthlyLines, newMeasuredRow, pasteMeasuredRow, sourceFields, transactMeasurement, undoMeasuredOperation, freezeMeasuredPeriod, type Destination, type MeasurementActor, type MeasurementClipboard, type MeasurementWorkspace as Workspace } from '@/lib/measurementWorkspace';
import { MeasurementCommitRejectedError, type MeasurementRepository, type WorkspaceDraft } from '@/lib/measurementWorkspaceStore';
import type { IncorporationBackup } from '@/lib/measurementIncorporation';
import { prepareIncorporation, incorporateApprovedAdditive, additiveIncorporationPeriodBlock, pendingAdditiveIncorporationCount } from '@/lib/measurementIncorporation';
import type { Additive, Project } from '@/types/project';
import { resolveAnalyticComposition, type AnalyticProject } from '@/lib/analyticLinks';
import { detailTotal, formulaFields, isBlankDetailRow, roundMeasurementQuantity } from '@/lib/productionQuantityDetails';
import { AnalyticView, type MeasurementDetailSelection } from './MeasurementDetailFooter';
import type { TakeoffCatalogPlan, TakeoffMeasure, TakeoffRepository, TakeoffDraft } from '@/lib/planTakeoff';
import { reconcileDrawingCatalog } from '@/lib/measurementDrawingCatalog';
import { exportMonthlyMeasurement } from '@/lib/measurementMonthlyExport';
import { fmtBRL, fmtDateBR } from './measurementFormat';
const PlanTakeoff = lazy(() => import('@/components/planTakeoff/PlanTakeoff'));
import MeasurementHeader from './MeasurementHeader';
import MeasurementBulletin, { bulletinDraftKey } from './MeasurementBulletin';
import MeasurementFilters from './MeasurementFilters';
import MeasurementTable from './MeasurementTable';
import MeasurementTotals from './MeasurementTotals';
import MeasurementSummaryCards from './MeasurementSummaryCards';
import { measurementChapterOverrides, measurementPresentation } from './measurementWorkspacePresentation';
import { withMeasurementAdditiveReferences } from '@/lib/measurementAdditiveReferences';
import { measurementStatusLabels as states } from '@/lib/measurementWorkspace';
import { nextMeasurementPeriod } from '@/lib/measurementPeriodSequence';
import { splitDecemberMeasurement } from '@/lib/measurementFiscalSplit';
import { applyFiscalDistribution, proposeFiscalDistribution, type FiscalDistribution } from '@/lib/measurementFiscalDistribution';
import { applyDatedMeasurementDistribution, previewDatedMeasurementDistribution } from '@/lib/measurementDatedDistribution';
import { fiscalReviewIssuesForWorkspace } from '@/lib/measurementFiscalReview';
import { collapsedMeasurementGroups, rememberCollapsedMeasurementGroups, rememberMeasurement, selectedMeasurement } from '@/lib/measurementSelection';
import MeasurementLifecycleDialog, { type LifecycleSelection } from './MeasurementLifecycleDialog';
import { periodDeletionBlock, periodRestorationBlock } from '@/lib/measurementLifecycle';
import { useMeasurementRealtime } from './useMeasurementRealtime';
import SaveStatusIndicator, { type SaveStatus } from '@/components/SaveStatusIndicator';
import { withReadDeadline } from '@/lib/readDeadline';
const button = 'inline-flex h-8 items-center gap-1.5 rounded border border-slate-200 bg-white px-2.5 text-xs hover:bg-slate-50 disabled:opacity-40';

const numericDraftFields = new Set(['multiplier', 'measuredQuantity', 'dimensionC', 'dimensionD']);

function matchesRowDraftValue(field: string, saved: unknown, value: unknown): boolean {
  if (numericDraftFields.has(field) && typeof value === 'string' && value.trim() !== '') {
    const number = Number(value.replace(',', '.'));
    return Number.isFinite(number) && saved === number;
  }
  // Optional fields written as undefined in IndexedDB are omitted by JSON.
  return JSON.stringify(saved) === JSON.stringify(value);
}

/** A response can be lost after the row is committed but before its draft is cleared. */
function confirmedRowDraft(workspace: Workspace, draft: WorkspaceDraft): boolean {
  if (draft.projectId !== workspace.projectId) return false;
  if (draft.serviceId === bulletinDraftKey) {
    const period = workspace.periods.find(value => value.id === draft.measurementId);
    if (!period || !Object.prototype.hasOwnProperty.call(draft.changes, 'value')) return false;
    if (draft.rowId === 'number') return String(period.number) === String(draft.changes.value);
    const bulletin = measurementBulletin(workspace, draft.measurementId);
    const saved = draft.rowId === 'projectName' ? bulletin.projectName
      : draft.rowId === 'fiscalAdjustmentCents' ? bulletin.fiscalAdjustmentCents ?? 0
        : draft.rowId === 'bdiPercent' ? bulletin.contract.bdiPercent
        : bulletin.contract[draft.rowId as keyof typeof bulletin.contract];
    return saved !== undefined && String(saved) === String(draft.changes.value);
  }
  if (draft.rowId === '__manual__') {
    const quantity = Number(draft.changes.multiplier);
    if (!Number.isFinite(quantity) || quantity < 0) return false;
    const rows = entryFor(workspace, draft.measurementId, draft.serviceId).rows;
    return rows.length === 1 && rows[0].origin?.kind === 'manual'
      && rows[0].multiplier === (rows[0].quantityDecimals === 2 ? roundMeasurementQuantity(quantity) : quantity);
  }
  const rowId = draft.rowId === '__new__' ? draft.changes.createdRowId : draft.rowId;
  if (typeof rowId !== 'string' || rowId.startsWith('__')) return false;
  const row = workspace.entries.find(entry => entry.measurementId === draft.measurementId && entry.serviceId === draft.serviceId)?.rows.find(item => item.id === rowId);
  const changes = Object.entries(draft.changes).filter(([key]) => key !== 'createdRowId');
  if (!row || !changes.length) return false;
  const directQuantity = row.quantityDecimals === 2 && row.formula === 'STANDARD'
    && !sourceFields.some(field => row[field]);
  return changes.every(([key, value]) => {
    const confirmed = row[key as keyof typeof row];
    if (matchesRowDraftValue(key, confirmed, value)) return true;
    if (!directQuantity || !numericDraftFields.has(key)) return false;
    const quantity = typeof value === 'string' || typeof value === 'number' ? Number(String(value).replace(',', '.')) : NaN;
    return Number.isFinite(quantity) && quantity >= 0 && confirmed === roundMeasurementQuantity(quantity)
      && formulaFields('STANDARD').every(field => field === key ||
        !(Object.prototype.hasOwnProperty.call(draft.changes, field) ? Number(String(draft.changes[field]).replace(',', '.')) : row[field]));
  });
}

/** Real workspace UI, with an explicitly injected persistence boundary. No Project setter. */
export interface MeasurementForecast { number: number; startDate: string; endDate: string; value: number }
export interface MeasurementWorkspaceProps { repository: MeasurementRepository; actor: MeasurementActor; incorporationBackup?: IncorporationBackup; approvedAdditives?: Additive[]; analyticProject?: AnalyticProject; planningProject?: Project; onRegisterScheduleExtension?: () => void; forecastByPeriod?: MeasurementForecast[] }
async function confirmedCommitResponse(repository: MeasurementRepository, candidate: Workspace, saved: Workspace): Promise<boolean> {
  if (saved.projectId !== candidate.projectId || saved.revision < candidate.revision) return false;
  if (saved.revision === candidate.revision) return true;
  const operationId = candidate.audit.at(-1)?.id;
  return !!operationId && await repository.confirmedOperation?.(operationId, candidate.revision) === true;
}
/** A lost response may hide a confirmed write. Rebase queued cells only if the
 * loaded workspace still contains exactly that write's operational state. */
function sameCommittedCore(left: Workspace, right: Workspace): boolean {
  const core = (workspace: Workspace) => {
    const { audit: _audit, revision: _revision, ...data } = workspace;
    return JSON.stringify(data, (_key, value) => value instanceof Blob ? undefined
      : value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
  };
  return core(left) === core(right);
}
type DetailEdit = (workspace: Workspace) => Workspace;
interface BufferedDetail {
  measurementId: string;
  serviceIds: Set<string>;
  startedAt: number;
  base: Workspace;
  preview: Workspace;
  edits: DetailEdit[];
  after: Array<() => void>;
  operationId: string;
  createdAt: string;
  stagedCandidate?: Workspace;
  durable?: Promise<void>;
  timer?: ReturnType<typeof setTimeout>;
}
function isEntryConfirmationNotice(message: string): boolean {
  return message === 'Banco demorou a responder. Gravação ainda não confirmada.'
    || message === 'Gravação confirmada na nuvem. Conferindo os dados mais recentes.';
}

const CLOUD_DETAIL_IDLE_MS = 600;
const CLOUD_DETAIL_MAX_WAIT_MS = 1000;

function overlayDetailEntries(base: Workspace, source: Workspace, measurementId: string, serviceIds: ReadonlySet<string>): Workspace {
  const matches = (entry: Workspace['entries'][number]) => entry.measurementId === measurementId && serviceIds.has(entry.serviceId);
  const replacements = new Map(source.entries.filter(matches).map(entry => [entry.serviceId, entry]));
  const entries = base.entries.flatMap(entry => {
    if (!matches(entry)) return [entry];
    const replacement = replacements.get(entry.serviceId);
    replacements.delete(entry.serviceId);
    return replacement ? [replacement] : [];
  });
  return { ...base, entries: [...entries, ...replacements.values()] };
}

interface DetailOperation {
  edit: DetailEdit;
  after?: () => void;
  base?: Workspace;
  candidate?: Workspace;
  durable?: Promise<void>;
  originalRevision?: number;
  attempted?: boolean;
}
interface FailedTaskEdit {
  operation: DetailOperation;
  deferred: DetailOperation[];
  previewEntry?: Workspace['entries'][number];
  measurementId: string;
  serviceId: string;
  message: string;
  requiresReview?: boolean;
  resolved?: Set<string>;
}
const quantityFields = ['multiplier', 'measuredQuantity', 'dimensionC', 'dimensionD'] as const;
type QuantityField = typeof quantityFields[number];
type QuantityProposal = { rowId: string; field: QuantityField; value: number; manual: boolean };

function detailTaskKeys(operation: DetailOperation): string[] {
  return operation.candidate?.audit.at(-1)?.affected.map(item => `${item.measurementId}:${item.serviceId}`) ?? [];
}

function quantityProposals(failed: FailedTaskEdit): QuantityProposal[] {
  const event = failed.operation.candidate?.audit.at(-1);
  const before = event?.before.find(entry => entry.measurementId === failed.measurementId && entry.serviceId === failed.serviceId);
  const wasChanged = (rowId: string, field: QuantityField) => [failed.operation, ...failed.deferred].some(operation => {
    const audit = operation.candidate?.audit.at(-1);
    const matchingRow = (entries: Workspace['entries']) => entries
      .find(entry => entry.measurementId === failed.measurementId && entry.serviceId === failed.serviceId)
      ?.rows.find(row => row.id === rowId);
    return !!audit && (matchingRow(audit.before)?.[field] ?? 0) !== (matchingRow(audit.after)?.[field] ?? 0);
  });
  return (failed.previewEntry?.rows ?? []).flatMap(row => {
    const original = before?.rows.find(value => value.id === row.id);
    return quantityFields.flatMap(field => typeof row[field] === 'number'
      && (row[field] !== (original?.[field] ?? 0) || wasChanged(row.id, field))
      ? [{ rowId: row.id, field, value: row[field], manual: row.origin?.kind === 'manual' && failed.previewEntry?.rows.length === 1 }]
      : []);
  }).filter(item => !failed.resolved?.has(`${item.rowId}:${item.field}`));
}

function cloudProposalRow(workspace: Workspace, failed: FailedTaskEdit, proposal: QuantityProposal) {
  const rows = entryFor(workspace, failed.measurementId, failed.serviceId).rows;
  return rows.find(row => row.id === proposal.rowId)
    ?? (proposal.manual && rows.length === 1 && rows[0].origin?.kind === 'manual' ? rows[0] : undefined);
}

/** Keep consecutive DXF captures below the clicked cell without overwriting
 * an existing quantity. Reuse the immediate next row only if it is empty. */
function nextCaptureRow(workspace: Workspace, target: Destination, preferredRowId?: string): Destination {
  const entry = entryFor(workspace, target.measurementId, target.serviceId);
  const index = entry.rows.findIndex(row => row.id === target.rowId);
  if (index < 0) throw new Error('A linha de captura não está disponível. Confira o lançamento pendente desta tarefa.');
  const available = (row: Workspace['entries'][number]['rows'][number]) => isBlankDetailRow(row)
    && (!row.formula || row.formula === 'STANDARD') && !row.sharedRecordId && !row.origin;
  const following = entry.rows[index + 1];
  if (preferredRowId) {
    const preferred = entry.rows.find(row => row.id === preferredRowId);
    if (preferred) {
      if (!available(preferred)) throw new Error('A próxima linha da captura foi alterada. Confira esta tarefa antes de continuar.');
      return { ...target, rowId: preferred.id };
    }
  } else if (following && available(following)) return { ...target, rowId: following.id };
  const row = newMeasuredRow(preferredRowId);
  entry.rows.splice(index + 1, 0, row);
  const audit = workspace.audit.at(-1)!;
  audit.after = audit.after.map(after => after.measurementId === entry.measurementId && after.serviceId === entry.serviceId
    ? structuredClone(entry) : after);
  return { ...target, rowId: row.id };
}
function captureCellFingerprint(workspace: Workspace, target: Destination): string {
  const row = entryFor(workspace, target.measurementId, target.serviceId).rows.find(value => value.id === target.rowId);
  if (!row) return 'missing';
  const source = row[sourceFields[['multiplier', 'measuredQuantity', 'dimensionC', 'dimensionD'].indexOf(target.field)]];
  return JSON.stringify([row[target.field] ?? 0, source ? [source.planId, source.measureId, source.page,
    source.kind, source.heightMeters, source.points.map(point => [point.x, point.y])] : null]);
}
/** Several validated cell edits become one auditable task operation. */
function coalesceTaskEdits(base: Workspace, edits: DetailEdit[], actor: MeasurementActor, operationId: string, createdAt: string): Workspace {
  const final = edits.reduce((state, edit) => edit(state), base);
  const original = new Map(base.entries.map(entry => [`${entry.measurementId}:${entry.serviceId}`, entry]));
  const changed = final.entries.filter(entry => {
    const before = original.get(`${entry.measurementId}:${entry.serviceId}`)
      ?? entryFor(base, entry.measurementId, entry.serviceId);
    return entry !== before && JSON.stringify(entry) !== JSON.stringify(before);
  });
  const plansChanged = base.plans !== final.plans && JSON.stringify(base.plans) !== JSON.stringify(final.plans);
  if (!changed.length && !plansChanged) return base;
  const event: Workspace['audit'][number] = {
    id: operationId, at: createdAt, actor: { id: actor.id, name: actor.name }, action: 'Editar detalhe',
    affected: changed.map(entry => ({ measurementId: entry.measurementId, serviceId: entry.serviceId })),
    before: changed.map(entry => structuredClone(entryFor(base, entry.measurementId, entry.serviceId))),
    after: structuredClone(changed),
    ...(plansChanged ? { beforePlans: base.plans, afterPlans: final.plans } : {}),
  };
  return { ...final, revision: base.revision + 1, audit: [...base.audit, event] };
}
const NO_APPROVED_ADDITIVES: Additive[] = [];

export default function MeasurementWorkspace({ repository, actor, incorporationBackup, approvedAdditives = NO_APPROVED_ADDITIVES, analyticProject, planningProject, onRegisterScheduleExtension, forecastByPeriod = [] }: MeasurementWorkspaceProps) {
  const [workspace, setWorkspace] = useState<Workspace | null>(null), current = useRef<Workspace | null>(null);
  const [active, setActive] = useState(''), [expanded, setExpanded] = useState<MeasurementDetailSelection | null>(null);
  const [saving, setSaving] = useState(false), busy = useRef(false);
  const bulletinFlush = useRef<() => Promise<boolean>>(() => Promise.resolve(true));
  const registerBulletinFlush = useCallback((flush: () => Promise<boolean>) => {
    bulletinFlush.current = flush;
    return () => { if (bulletinFlush.current === flush) bulletinFlush.current = () => Promise.resolve(true); };
  }, []);
  const [error, setError] = useState(''), [status, setStatus] = useState('Carregando…');
  const [confirmedAt, setConfirmedAt] = useState<string | null>(null);
  const [online, setOnline] = useState(() => navigator.onLine);
  useEffect(() => {
    const update = () => setOnline(navigator.onLine);
    window.addEventListener('online', update); window.addEventListener('offline', update);
    return () => { window.removeEventListener('online', update); window.removeEventListener('offline', update); };
  }, []);
  const [destination, setDestination] = useState<Destination | null>(null), destinationRef = useRef<Destination | null>(null);
  const [clipboard, setClipboard] = useState<MeasurementClipboard | null>(null);
  const [datedOpen, setDatedOpen] = useState(false);
  const [datedInput, setDatedInput] = useState('');
  const [datedPreview, setDatedPreview] = useState<ReturnType<typeof previewDatedMeasurementDistribution> | null>(null);
  const [periodOpen, setPeriodOpen] = useState(false), [fiscalOpen, setFiscalOpen] = useState(false);
  const [fiscalSplitOpen, setFiscalSplitOpen] = useState(false);
  const [distribution, setDistribution] = useState<FiscalDistribution | null>(null);
  const [targetPeriodNumber, setTargetPeriodNumber] = useState<number | null>(null);
  const [incorporationId, setIncorporationId] = useState<string | null>(null);
  const [lifecycle, setLifecycle] = useState<LifecycleSelection | null>(null);
  const [drafts, setDrafts] = useState<WorkspaceDraft[]>([]), [recovery, setRecovery] = useState(false);
  const [resolvingDraft, setResolvingDraft] = useState<string | null>(null);
  const [legacyRemaining, setLegacyRemaining] = useState<string[]>([]);
  const [, markDraftChange] = useState(0);
  const captureDraftWrite = useRef<Promise<boolean>>(Promise.resolve(true));
  const latestCaptureDraft = useRef<TakeoffDraft | null>(null);
  const pendingOperation = useRef<Promise<boolean>>(Promise.resolve(true));
  const uncertainCommit = useRef<Workspace | null>(null);
  const uncertainAfter = useRef<{ operationId: string; callback: () => void } | null>(null);
  const uncertainCommand = useRef<{ key: string; operationId: string } | null>(null);
  const lastSaveFailure = useRef('');
  const recoveryRef = useRef(recovery);
  recoveryRef.current = recovery;
  const detailDrain = useRef<Promise<boolean>>(Promise.resolve(true));
  const drainDetailQueueRef = useRef<() => Promise<boolean>>(() => Promise.resolve(false));
  const retryPendingSaveRef = useRef<() => Promise<boolean>>(() => Promise.resolve(false));
  const retryFailedTaskRef = useRef<(key: string) => Promise<boolean>>(() => Promise.resolve(false));
  const recoveryAction = useRef(false);
  const automaticRecoveryAttempted = useRef(false);
  const detailQueue = useRef<DetailOperation[]>([]);
  const failedTaskEdits = useRef(new Map<string, FailedTaskEdit>());
  const retryingFailedTask = useRef<string | null>(null);
  const [retryingFailedKey, setRetryingFailedKey] = useState<string | null>(null);
  const captureOpenRequest = useRef(0);
  const [, markFailedTaskChange] = useState(0);
  const latestLocalStage = useRef<Promise<void>>(Promise.resolve());
  const localStagePending = useRef(0);
  const localStageFailed = useRef(false);
  const selectionRequest = useRef(0);
  const detailPreview = useRef<Workspace | null>(null);
  const bufferedDetail = useRef<BufferedDetail | null>(null);
  const flushBufferedDetailRef = useRef<() => boolean>(() => true);
  const rebaseBufferedDetailRef = useRef<(base: Workspace) => Workspace>(base => base);
  useEffect(() => () => { if (bufferedDetail.current?.timer) clearTimeout(bufferedDetail.current.timer); }, []);
  const draftWrites = useRef(new Map<string, Promise<void>>());
  const failedDraftWrites = useRef(new Set<string>());
  const failedCaptureDraft = useRef(false);
  const draftVersions = useRef(new Map<string, number>());
  const draftChanges = useRef(new Map<string, Record<string, unknown>>());
  const draftBases = useRef(new Map<string, Workspace>());
  const writingDrafts = useRef(0);
  const closingCapture = useRef(false);
  const [loading, setLoading] = useState(true);
  const commandInFlightRef = useRef<string | null>(null);
  const [commandInFlight, setCommandInFlight] = useState<string | null>(null);
  const [collapsedPreference, setCollapsedPreference] = useState<{ scope: string; groups: Set<string> } | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [search, setSearch] = useState(''), [chapterFilter, setChapterFilter] = useState('all');
  const collapseProjectId = workspace?.projectId;
  const collapseScope = collapseProjectId ? JSON.stringify([actor.id, collapseProjectId]) : '';
  const collapsed = useMemo(() => {
    if (!collapseProjectId) return new Set<string>();
    return collapsedPreference?.scope === collapseScope ? collapsedPreference.groups : collapsedMeasurementGroups(actor.id, collapseProjectId);
  }, [actor.id, collapseScope, collapsedPreference, collapseProjectId]);
  const toggleCollapsed = (id: string) => {
    if (!collapseProjectId) return;
    const next = new Set(collapsed);
    if (next.has(id)) next.delete(id); else next.add(id);
    setCollapsedPreference({ scope: collapseScope, groups: next });
    rememberCollapsedMeasurementGroups(actor.id, collapseProjectId, next);
  };
  const plan = useMemo(() => incorporationBackup ? prepareIncorporation(incorporationBackup) : null, [incorporationBackup]);
  const displayWithFailedTasks = useCallback((base: Workspace) => {
    let entries = base.entries;
    for (const failed of failedTaskEdits.current.values()) {
      const entry = failed.previewEntry ?? failed.operation.candidate?.entries.find(value => value.measurementId === failed.measurementId && value.serviceId === failed.serviceId);
      if (!entry) continue;
      entries = entries.filter(value => value.measurementId !== failed.measurementId || value.serviceId !== failed.serviceId).concat(entry);
    }
    return entries === base.entries ? base : { ...base, entries };
  }, []);
  const adopt = useCallback((w: Workspace) => { current.current = w; setWorkspace(displayWithFailedTasks(rebaseBufferedDetailRef.current(w))); }, [displayWithFailedTasks]);
  const realtime = useMeasurementRealtime({ repository, projectId: workspace?.projectId, revision: current.current?.revision,
    canRefresh: () => !busy.current && !recovery && !detailQueue.current.length && !destinationRef.current && !lifecycle && !periodOpen
      && !writingDrafts.current && (repository.concurrentEntries || !bufferedDetail.current && !draftChanges.current.size && !drafts.length
        && !document.activeElement?.closest('.measurement-workspace input, .measurement-workspace textarea, .measurement-workspace select')),
    onRefresh: next => {
      adopt(next);
      for (const draft of drafts) {
        if (!draftChanges.current.has(draftKey(draft.measurementId, draft.serviceId, draft.rowId))
          && !bufferedDetail.current?.serviceIds.has(draft.serviceId)
          && confirmedRowDraft(next, draft)) clearDraft(draft.measurementId, draft.serviceId, draft.rowId);
      }
      setActive(previous => {
        if (bufferedDetail.current) return previous;
        if (next.periods.some(p => p.id === previous)) return previous;
        const remaining = next.periods.at(-1)?.id ?? '';
        if (remaining) rememberMeasurement(actor.id, next.projectId, remaining);
        return remaining;
      });
      setExpanded(previous => bufferedDetail.current || previous && next.services.some(s => s.id === previous.taskId) ? previous : null);
      setStatus(bufferedDetail.current || draftChanges.current.size || drafts.length || failedTaskEdits.current.size ? 'Aguardando nuvem' : 'Confirmado');
      if (repository.savedLabel === 'Salvo na nuvem') setConfirmedAt(new Date().toISOString());
    },
  });
  useEffect(() => {
    let alive = true;
    const initialRead = Promise.all([repository.load(), repository.drafts()]);
    // The cloud repository bounds its read and then recovers its confirmed cache.
    // A second deadline at the same instant would discard that safe fallback.
    void (repository.loadState ? initialRead : withReadDeadline(initialRead)).then(async ([w, d]) => {
      if (!alive) return;
      let queued: Awaited<ReturnType<NonNullable<typeof repository.queued>>> = [];
      let pendingError = '';
      try { queued = await repository.queued?.(w) ?? []; }
      catch (cause) { pendingError = cause instanceof Error ? cause.message : String(cause); }
      if (!alive) return;
      const initialLoadState = repository.loadState?.();
      if (w && repository.concurrentEntries && !repository.loadedOffline?.() && (!initialLoadState || initialLoadState.source === 'cloud' && !initialLoadState.error) && !queued.length && !pendingError) {
        const remaining: WorkspaceDraft[] = [];
        for (const draft of d) {
          if (!confirmedRowDraft(w, draft)) { remaining.push(draft); continue; }
          try { await repository.clearDraft(draft.measurementId, draft.serviceId, draft.rowId); }
          catch (cause) { remaining.push(draft); pendingError = cause instanceof Error ? cause.message : String(cause); }
        }
        d = remaining;
        if (!alive) return;
      }
      if (w) {
        if (repository.savedLabel === 'Salvo na nuvem' && !repository.stage && !repository.loadedOffline?.() && repository.discardLegacyTask) {
          // This previously authorized local maintenance is independent of the
          // confirmed sheet. Await its writes, without holding the opening UI.
          void repository.discardLegacyTask(w, '4.3.2').then(legacy => { if (alive) setLegacyRemaining(legacy.remaining); })
            .catch(cause => { if (alive) setError(`Não foi possível conferir o registro antigo 4.3.2: ${cause instanceof Error ? cause.message : String(cause)}`); });
        }
        current.current = w;
        for (const draft of d) if (draft.expectedEntry && draft.baseRevision !== undefined) {
          draftBases.current.set(JSON.stringify([draft.measurementId, draft.serviceId, draft.rowId]), {
            ...w, revision: draft.baseRevision, entries: w.entries.filter(entry => entry.measurementId !== draft.measurementId || entry.serviceId !== draft.serviceId).concat(draft.expectedEntry),
          });
        }
        if (queued.length) {
          let previous = w;
          detailQueue.current = queued.map(({ candidate }) => {
            const operation = { base: previous, candidate, edit: () => candidate, durable: Promise.resolve(), attempted: true,
            // A recovered operation may share a task with an unfinished field.
            // Keep its draft until the exact cell can be reconciled.
            after: undefined,
            }; previous = candidate; return operation;
          });
          detailPreview.current = queued.at(-1)!.candidate;
          setWorkspace(detailPreview.current);
          if (!repository.loadedOffline?.()) window.setTimeout(() => { if (alive) { detailDrain.current = drainDetailQueueRef.current(); pendingOperation.current = detailDrain.current; } }, 0);
        } else adopt(w);
        setActive(selectedMeasurement(actor.id, w.projectId, w.periods)); setExpanded(null);
      }
      const legacyPending = repository.savedLabel === 'Salvo na nuvem' || queued.length || pendingError ? null : await repository.pending();
      if (!alive) return;
      const offline = repository.loadedOffline?.() ?? false;
      setDrafts(d); setRecovery(!!legacyPending || !!pendingError);
      if (pendingError) setError(pendingError);
      setStatus(pendingError ? 'Precisa resolver conflito' : queued.length || legacyPending || offline ? 'Aguardando nuvem' : w ? 'Confirmado' : 'Aguardando incorporação');
      if (w && !offline && repository.savedLabel === 'Salvo na nuvem') setConfirmedAt(new Date().toISOString());
    }).catch(e => { if (alive) { setError(String(e.message)); setStatus('Carga não confirmada'); } }).finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [repository, adopt, actor.id, loadAttempt]);
  const selectPeriod = (id: string) => {
    const w = current.current;
    if (!w?.periods.some(p => p.id === id)) return;
    if (!flushBufferedDetailRef.current()) return;
    const commitSelection = () => { setActive(id); rememberMeasurement(actor.id, w.projectId, id); };
    if (repository.savedLabel === 'Salvo na nuvem' || !localStagePending.current && !localStageFailed.current) { commitSelection(); return; }
    void latestLocalStage.current.then(commitSelection).catch(cause => {
      setError(`O lançamento ainda não foi guardado neste navegador: ${cause instanceof Error ? cause.message : String(cause)}`);
    });
  };
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => { if (bufferedDetail.current || detailQueue.current.length || failedTaskEdits.current.size || draftChanges.current.size || latestCaptureDraft.current || busy.current || localStagePending.current || localStageFailed.current || writingDrafts.current || failedDraftWrites.current.size || failedCaptureDraft.current || uncertainCommit.current) { e.preventDefault(); e.returnValue = ''; } };
    window.addEventListener('beforeunload', warn); return () => window.removeEventListener('beforeunload', warn);
  }, []);
  const persist = useCallback(async (candidate: Workspace): Promise<boolean> => {
    if (!current.current || busy.current) return false;
    if (candidate === current.current) return true;
    const base = current.current; busy.current = true; setSaving(true); setError(''); setStatus('Sincronizando'); lastSaveFailure.current = '';
    let resumeQueue = false;
    try {
      await repository.stage?.(candidate, base);
      const saved = await repository.commit(candidate, base.revision);
      if (!await confirmedCommitResponse(repository, candidate, saved)) throw new Error('Resposta de salvamento inválida.');
      adopt(saved);
      setActive(previous => {
        if (saved.periods.some(p => p.id === previous)) return previous;
        const remaining = saved.periods.at(-1)?.id ?? '';
        if (remaining) rememberMeasurement(actor.id, saved.projectId, remaining);
        return remaining;
      });
      setStatus('Confirmado');
      if (repository.savedLabel === 'Salvo na nuvem') setConfirmedAt(new Date().toISOString());
      uncertainCommit.current = null;
      resumeQueue = true;
      return true;
    } catch (cause) {
      lastSaveFailure.current = cause instanceof Error ? cause.message : String(cause);
      if (cause instanceof MeasurementCommitRejectedError) {
        // A server-side rejection cannot become a pending operation: its ID
        // will never appear in the cloud. Keep the last confirmed state usable.
        uncertainCommit.current = null;
        uncertainAfter.current = null;
        setRecovery(false);
        setError(`${lastSaveFailure.current} Esta operação não foi gravada na nuvem.`);
        setStatus('Falha no salvamento');
        try {
          const latest = await repository.load();
          if (latest && !repository.loadedOffline?.()) {
            adopt(latest);
            setActive(previous => {
              if (latest.periods.some(period => period.id === previous)) return previous;
              const remaining = latest.periods.at(-1)?.id ?? '';
              if (remaining) rememberMeasurement(actor.id, latest.projectId, remaining);
              return remaining;
            });
          }
        } catch { /* The prior confirmed view remains available for another try. */ }
        resumeQueue = true;
        return false;
      }
      uncertainCommit.current = candidate;
      setError(`${lastSaveFailure.current} A alteração ainda está somente nesta página; não feche nem recarregue até conferir a nuvem.`);
      setStatus('Precisa resolver conflito'); setRecovery(true); return false;
    }
    finally {
      busy.current = false; setSaving(false);
      if (resumeQueue && detailQueue.current.length && current.current) {
        try {
          detailQueue.current[0].candidate = undefined;
          let preview = current.current;
          for (const queued of detailQueue.current) preview = queued.edit(preview);
          detailPreview.current = preview; setWorkspace(displayWithFailedTasks(rebaseBufferedDetailRef.current(preview)));
          detailDrain.current = drainDetailQueueRef.current();
          pendingOperation.current = detailDrain.current;
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : String(cause));
          setRecovery(true);
        }
      }
    }
  }, [repository, adopt, actor.id, displayWithFailedTasks]);
  const apply = (edit: (w: Workspace) => Workspace, after?: () => void): boolean => {
    if (!current.current) return false;
    if (!flushBufferedDetailRef.current()) return false;
    // New cloud-only edits never consume legacy browser operations from other
    // tasks. Those records remain visible for separate, explicit recovery.
    const relevantPending = async () => repository.savedLabel !== 'Salvo na nuvem' && !!await repository.pending();
    if (busy.current || recovery || detailQueue.current.length) {
      pendingOperation.current = pendingOperation.current.catch(() => false).then(async () => {
        for (let attempt = 0; attempt < 16; attempt++) {
          await detailDrain.current.catch(() => false);
          if (recovery || detailQueue.current.length || await relevantPending()) {
            if (!await retryPendingSave()) return false;
          }
          if (busy.current || detailQueue.current.length) {
            await detailDrain.current.catch(() => false);
            continue;
          }
          if (await relevantPending() || !current.current) break;
          if (busy.current || detailQueue.current.length) continue;
          try {
            const candidate = edit(current.current);
            const ok = await persist(candidate);
            if (ok) after?.();
            else if (after && uncertainCommit.current?.audit.at(-1)?.id === candidate.audit.at(-1)?.id)
              uncertainAfter.current = { operationId: candidate.audit.at(-1)!.id, callback: after };
            if (ok || !busy.current) return ok;
          } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); return false; }
        }
        setError(repository.savedLabel === 'Salvo na nuvem'
          ? 'Não foi possível confirmar a alteração. Ela permanece somente nesta página; não feche nem recarregue.'
          : 'Não foi possível confirmar a alteração. Confira os lançamentos guardados neste navegador.');
        return false;
      });
      return true;
    }
    try { const candidate = edit(current.current); pendingOperation.current = persist(candidate).then(ok => {
      if (ok) after?.();
      else if (after && uncertainCommit.current?.audit.at(-1)?.id === candidate.audit.at(-1)?.id)
        uncertainAfter.current = { operationId: candidate.audit.at(-1)!.id, callback: after };
      return ok;
    }); return true; }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); return false; }
  };
  const beginCommand = (key: string): boolean => {
    if (commandInFlightRef.current) return false;
    commandInFlightRef.current = key; setCommandInFlight(key);
    return true;
  };
  const finishCommand = (key: string) => {
    if (commandInFlightRef.current !== key) return;
    commandInFlightRef.current = null; setCommandInFlight(null);
  };
  const queueCommand = (key: string, edit: (w: Workspace) => Workspace, after?: () => void, started = false): boolean => {
    if (!started && !beginCommand(key)) return false;
    let commandOperationId: string | undefined;
    if (!apply(w => {
      const candidate = edit(w);
      commandOperationId = candidate.audit.at(-1)?.id;
      return candidate;
    }, after)) { finishCommand(key); return false; }
    const result = pendingOperation.current;
    void result.then(() => {
      // A previous task save may still be uncertain when this command could
      // not run. Only keep the command locked for its own submitted operation.
      if (commandOperationId && uncertainCommit.current?.audit.at(-1)?.id === commandOperationId)
        uncertainCommand.current = { key, operationId: commandOperationId };
      else finishCommand(key);
    }, () => finishCommand(key));
    return true;
  };
  const finishUncertainCommand = (operationId: string) => {
    const pending = uncertainAfter.current;
    if (pending?.operationId === operationId) {
      uncertainAfter.current = null;
      try { pending.callback(); }
      catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    }
    if (uncertainCommand.current?.operationId === operationId) {
      finishCommand(uncertainCommand.current.key);
      uncertainCommand.current = null;
    }
  };
  const drainDetailQueue = async (): Promise<boolean> => {
    if (busy.current || !detailQueue.current.length) return false;
    busy.current = true; setSaving(true); setError('');
    try {
      while (detailQueue.current.length) {
        const operation = detailQueue.current[0], confirmed = current.current!;
        try {
          await operation.durable;
          setStatus('Sincronizando');
          let candidate = operation.candidate ??= operation.edit(confirmed);
          if (repository.concurrentEntries && !operation.attempted && operation.base && candidate.revision > confirmed.revision + 1
            && candidate.audit.at(-1)?.action === 'Editar detalhe' && !candidate.audit.at(-1)?.beforePlans) {
            // A rejected predecessor did not advance the server. Fix only the
            // revision of this unsent batch, keeping the original field values.
            const revision = Math.min(operation.originalRevision ?? confirmed.revision, confirmed.revision);
            operation.base = { ...operation.base, revision };
            operation.candidate = candidate = { ...candidate, revision: revision + 1 };
            await repository.stage?.(candidate, operation.base);
          }
          operation.attempted = true;
          const saved = candidate === confirmed ? confirmed : await repository.commit(candidate, repository.concurrentEntries ? candidate.revision - 1 : confirmed.revision);
          if (!await confirmedCommitResponse(repository, candidate, saved)) throw new Error('Resposta de salvamento inválida.');
          current.current = saved; detailQueue.current.shift();
          let next = saved;
          for (const queued of detailQueue.current) {
            const candidate = queued.candidate;
            const event = candidate?.audit.at(-1);
            if (repository.concurrentEntries && candidate && event?.action === 'Editar detalhe' && !event.afterPlans) {
              for (const measurementId of new Set(event.affected.map(item => item.measurementId))) {
                next = overlayDetailEntries(next, candidate, measurementId, new Set(event.affected
                  .filter(item => item.measurementId === measurementId).map(item => item.serviceId)));
              }
            } else next = candidate ?? queued.edit(next);
          }
          detailPreview.current = detailQueue.current.length ? next : null; setWorkspace(displayWithFailedTasks(rebaseBufferedDetailRef.current(next)));
          operation.after?.();
        } catch (cause) {
          const affected = operation.candidate?.audit.at(-1)?.affected;
          if (cause instanceof Error && isEntryConfirmationNotice(cause.message)) throw cause;
          if (repository.savedLabel !== 'Salvo na nuvem' || !affected?.length) throw cause;
          detailQueue.current.shift();
          // A later edit of the same task depends on this failed edit. Hold it
          // for an ordered retry while independent tasks continue to save.
          const message = cause instanceof Error ? cause.message : String(cause);
          const requiresReview = !!repository.concurrentEntries && /conflito|mudou em outro/i.test(message);
          const blocked = new Set(detailTaskKeys(operation));
          const deferred: DetailOperation[] = [];
          if (repository.concurrentEntries) {
            detailQueue.current = detailQueue.current.filter(queued => {
              const keys = detailTaskKeys(queued);
              if (!keys.some(key => blocked.has(key))) return true;
              keys.forEach(key => blocked.add(key));
              deferred.push(queued);
              return false;
            });
          } else if (blocked.size === 1) {
            detailQueue.current = detailQueue.current.filter(queued => {
              const keys = detailTaskKeys(queued);
              if (keys.length !== 1 || !blocked.has(keys[0])) return true;
              deferred.push(queued);
              return false;
            });
          }
          const held = [operation, ...deferred];
          for (const key of blocked) {
            const touching = held.filter(item => detailTaskKeys(item).includes(key));
            const first = touching[0], last = touching.at(-1);
            const task = first.candidate!.audit.at(-1)!.affected.find(item => `${item.measurementId}:${item.serviceId}` === key)!;
            failedTaskEdits.current.set(key, {
              operation: first, deferred: touching.slice(1),
              previewEntry: last?.candidate?.entries.find(entry => entry.measurementId === task.measurementId && entry.serviceId === task.serviceId),
              measurementId: task.measurementId, serviceId: task.serviceId, message,
              requiresReview: requiresReview || !!repository.concurrentEntries && deferred.length > 0,
            });
          }
          if (requiresReview) {
            let inputsRetained = true;
            // Once a real conflict is found, retain its input before archiving
            // the attempted command. Ordinary edits need only the queue.
            if (confirmed.operational) {
              const writes = [...draftChanges.current].flatMap(([key, changes]) => {
                const [measurementId, serviceId, rowId] = JSON.parse(key) as string[];
                if (!blocked.has(`${measurementId}:${serviceId}`)) return [];
                const base = draftBases.current.get(key);
                return [writeInputDraft(key, {
                  projectId: confirmed.projectId, measurementId, serviceId, rowId, changes,
                  baseRevision: base?.revision, expectedEntry: base && entryFor(base, measurementId, serviceId),
                })];
              });
              inputsRetained = (await Promise.allSettled(writes)).every(write => write.status === 'fulfilled');
            }
            for (const item of inputsRetained ? held : []) {
              const id = item.candidate?.audit.at(-1)?.id;
              if (!id) continue;
              try { await item.durable; await repository.archivePending(id); }
              catch { setError('Não foi possível preservar a revisão do lote neste navegador. Mantenha esta página aberta.'); }
            }
          }
          markFailedTaskChange(value => value + 1);
          try {
            const latest = await (repository.loadForRetry?.() ?? repository.load());
            if (latest && !repository.loadedOffline?.()) current.current = latest;
          } catch { /* The original field expectations remain valid for retry. */ }
          if (!repository.concurrentEntries)
            for (const queued of detailQueue.current) queued.candidate = undefined;
          detailPreview.current = null;
          setWorkspace(displayWithFailedTasks(rebaseBufferedDetailRef.current(current.current!)));
          setStatus('Aguardando nuvem');
        }
      }
      setRecovery(false);
      automaticRecoveryAttempted.current = false;
      setStatus(failedTaskEdits.current.size ? 'Falha no salvamento' : bufferedDetail.current ? 'Aguardando nuvem' : 'Confirmado');
      if (repository.savedLabel === 'Salvo na nuvem') setConfirmedAt(new Date().toISOString());
      return failedTaskEdits.current.size === 0;
    } catch (cause) {
      // Keep the optimistic edit visible in memory. A cloud error never claims
      // the edit was saved, and retry uses the same audit ID.
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(message);
      setStatus(isEntryConfirmationNotice(message) ? 'Aguardando nuvem' : 'Precisa resolver conflito');
      setRecovery(true);
      await Promise.allSettled(draftWrites.current.values());
      try { setDrafts(await repository.drafts()); } catch { setError(previous => `${previous} · Não foi possível ler os rascunhos locais.`); }
      return false;
    } finally { busy.current = false; setSaving(false); }
  };
  drainDetailQueueRef.current = drainDetailQueue;
  const rebaseFailedTask = (failed: FailedTaskEdit, base: Workspace, includeFirst: boolean) => {
    const queued: DetailOperation[] = [];
    let preview = base;
    for (const operation of [...(includeFirst ? [failed.operation] : []), ...failed.deferred]) {
      const candidate = operation.edit(preview);
      if (candidate !== preview) queued.push({ ...operation, base: preview, candidate });
      preview = candidate;
    }
    return { queued, preview };
  };
  const applyDetail = (edit: (w: Workspace) => Workspace, after?: () => void, alreadyDurable?: Promise<void>): boolean => {
    if (!current.current) return false;
    try {
      const base = detailPreview.current ?? current.current;
      const preview = edit(base); // Run all permission, period and balance checks before displaying.
      if (preview === base) { after?.(); return true; }
      const durable = alreadyDurable ?? (repository.stage ? latestLocalStage.current.catch(() => undefined).then(() => repository.stage!(preview, base)) : Promise.resolve());
      if (repository.stage && !alreadyDurable) {
        localStagePending.current++;
        void durable.then(() => { localStagePending.current--; localStageFailed.current = false; }, () => {
          localStagePending.current--; localStageFailed.current = true;
        });
      }
      latestLocalStage.current = durable;
      detailQueue.current.push({ edit, after, base, candidate: preview, durable, originalRevision: current.current.revision });
      detailPreview.current = preview; setWorkspace(displayWithFailedTasks(preview));
      setStatus('Aguardando nuvem');
      if (!busy.current) {
        detailDrain.current = recovery && repository.savedLabel !== 'Salvo na nuvem' ? retryPendingSave() : drainDetailQueue();
        pendingOperation.current = detailDrain.current;
      }
      return true;
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); return false; }
  };
  const stageBufferedDetail = (buffered: BufferedDetail) => {
    if (!repository.stage) return;
    const candidate = coalesceTaskEdits(buffered.base, buffered.edits, actor, buffered.operationId, buffered.createdAt);
    buffered.stagedCandidate = candidate;
    localStagePending.current++;
    const durable = latestLocalStage.current.catch(() => undefined).then(() => candidate === buffered.base
      ? repository.removePending?.(buffered.operationId)
      : repository.stage!(candidate, buffered.base));
    latestLocalStage.current = durable.then(() => { localStagePending.current--; localStageFailed.current = false; }, cause => {
      localStagePending.current--; localStageFailed.current = true;
      setError(`O lançamento ainda não foi guardado neste navegador: ${cause instanceof Error ? cause.message : String(cause)}`);
      throw cause;
    });
    buffered.durable = latestLocalStage.current;
    void latestLocalStage.current.catch(() => undefined);
  };
  const flushBufferedDetail = (): boolean => {
    const buffered = bufferedDetail.current;
    if (!buffered) return true;
    if (buffered.timer) clearTimeout(buffered.timer);
    bufferedDetail.current = null;
    const build = (base: Workspace) => coalesceTaskEdits(base, buffered.edits, actor, buffered.operationId, buffered.createdAt);
    const candidate = buffered.stagedCandidate ?? build(buffered.base);
    const after = () => buffered.after.forEach(callback => callback());
    if (candidate === buffered.base) {
      detailPreview.current = buffered.base;
      setWorkspace(displayWithFailedTasks(buffered.base));
      void latestLocalStage.current.then(() => {
        after();
        if (!detailQueue.current.length && !bufferedDetail.current) setStatus('Confirmado');
      }).catch(cause => {
        setError(`O lançamento ainda não foi guardado neste navegador: ${cause instanceof Error ? cause.message : String(cause)}`);
      });
      return true;
    }
    detailPreview.current = buffered.base;
    if (applyDetail(base => base === buffered.base ? candidate : build(base), after, buffered.durable)) return true;
    bufferedDetail.current = buffered;
    detailPreview.current = buffered.preview;
    setWorkspace(displayWithFailedTasks(buffered.preview));
    scheduleBufferedDetail(buffered);
    return false;
  };
  flushBufferedDetailRef.current = flushBufferedDetail;
  const scheduleBufferedDetail = (buffered: BufferedDetail) => {
    if (buffered.timer) clearTimeout(buffered.timer);
    buffered.timer = setTimeout(() => {
      if (bufferedDetail.current === buffered) flushBufferedDetail();
    }, repository.concurrentEntries
      ? Math.min(CLOUD_DETAIL_IDLE_MS, Math.max(0, CLOUD_DETAIL_MAX_WAIT_MS - (Date.now() - buffered.startedAt)))
      : 2000);
  };
  const resumeFailedTaskEdit = (serviceId: string): boolean => {
    if (!current.current) return false;
    const failed = failedTaskEdits.current.get(`${active}:${serviceId}`);
    if (!failed) return true;
    if (failed.requiresReview) return false;
    try {
      const base = detailPreview.current ?? current.current;
      const { preview, queued } = rebaseFailedTask(failed, base, true);
      for (const task of failed.operation.candidate?.audit.at(-1)?.affected ?? []) failedTaskEdits.current.delete(`${task.measurementId}:${task.serviceId}`);
      detailQueue.current.push(...queued);
      detailPreview.current = preview;
      setWorkspace(displayWithFailedTasks(preview));
      markFailedTaskChange(value => value + 1);
      if (!busy.current && queued.length) { detailDrain.current = drainDetailQueue(); pendingOperation.current = detailDrain.current; }
      return true;
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); return false; }
  };
  const bufferDetail = (serviceId: string, edit: DetailEdit, after?: () => void, rowId?: string): boolean => {
    if (!current.current) return false;
    const failed = failedTaskEdits.current.get(`${active}:${serviceId}`);
    if (failed?.requiresReview) {
      if (!failed.previewEntry) return false;
      try {
        const withProposal = displayWithFailedTasks(current.current);
        const proposed = edit(withProposal);
        const event = proposed.audit.at(-1);
        if (proposed !== withProposal && (event?.action !== 'Editar detalhe' || event.beforePlans
          || event.affected.some(item => item.measurementId !== active || item.serviceId !== serviceId))) {
          setError('Confira o conflito antes de alterar a estrutura ou os vínculos da linha.');
          return false;
        }
        failed.previewEntry = entryFor(proposed, active, serviceId);
        if (rowId) {
          const target = rowId === '__manual__' ? failed.previewEntry.rows[0]?.id : rowId;
          for (const field of quantityFields) {
            const before = entryFor(withProposal, active, serviceId).rows.find(row => row.id === target);
            const after = failed.previewEntry.rows.find(row => row.id === target);
            if (before?.[field] !== after?.[field]) failed.resolved?.delete(`${target}:${field}`);
          }
        }
        markFailedTaskChange(value => value + 1);
        setWorkspace(displayWithFailedTasks(detailPreview.current ?? current.current));
        return true;
      } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); return false; }
    }
    if (!resumeFailedTaskEdit(serviceId)) return false;
    if (bufferedDetail.current && (bufferedDetail.current.measurementId !== active
      || !repository.concurrentEntries && !bufferedDetail.current.serviceIds.has(serviceId))
      && !flushBufferedDetail()) return false;
    const prior = bufferedDetail.current;
    const original = repository.concurrentEntries && [...draftBases.current].find(([key]) => {
      const [mid, sid, rid] = JSON.parse(key); return mid === active && sid === serviceId && (rowId === undefined || rid === rowId);
    })?.[1];
    const pendingSameService = detailQueue.current.some(operation => operation.candidate?.audit.at(-1)?.affected
      .some(item => item.measurementId === active && item.serviceId === serviceId));
    let base = prior?.base ?? detailPreview.current ?? current.current;
    let previous = prior?.preview ?? base;
    if (original && !prior?.serviceIds.has(serviceId) && !pendingSameService && original.revision < base.revision) {
      const serviceIds = new Set([serviceId]);
      base = { ...overlayDetailEntries(base, original, active, serviceIds), revision: original.revision };
      previous = overlayDetailEntries(previous, original, active, serviceIds);
    }
    try {
      const updated = edit(previous);
      if (updated === previous) { after?.(); return true; }
      const event = updated.audit.at(-1);
      if (repository.concurrentEntries && event && (event.action !== 'Editar detalhe'
        || event.beforePlans || event.afterPlans
        || event.affected.some(item => item.measurementId !== active || item.serviceId !== serviceId))) {
        return flushBufferedDetail() && applyDetail(edit, after);
      }
      const preview = { ...updated, revision: base.revision, audit: base.audit };
      const buffered: BufferedDetail = prior ?? { measurementId: active, serviceIds: new Set(), startedAt: Date.now(),
        base, preview, edits: [], after: [], operationId: crypto.randomUUID(), createdAt: new Date().toISOString() };
      buffered.base = base;
      buffered.serviceIds.add(serviceId);
      buffered.edits.push(edit);
      if (after) buffered.after.push(after);
      buffered.preview = preview;
      bufferedDetail.current = buffered;
      detailPreview.current = preview;
      setWorkspace(displayWithFailedTasks(preview));
      setStatus('Aguardando nuvem');
      stageBufferedDetail(buffered);
      scheduleBufferedDetail(buffered);
      return true;
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); return false; }
  };
  rebaseBufferedDetailRef.current = (base: Workspace) => {
    const buffered = bufferedDetail.current;
    if (!buffered) return base;
    if (!repository.concurrentEntries) {
      try {
        let preview = base;
        for (const edit of buffered.edits) preview = { ...edit(preview), revision: base.revision, audit: base.audit };
        buffered.base = base; buffered.preview = preview; detailPreview.current = preview;
        stageBufferedDetail(buffered);
        return preview;
      } catch (cause) {
        setError(`A medição mudou durante a edição: ${cause instanceof Error ? cause.message : String(cause)}`);
        setRecovery(true); return buffered.preview;
      }
    }
    // Overlay every touched entry for display, leaving the write's expectations intact.
    const preview = overlayDetailEntries(base, buffered.preview, buffered.measurementId, buffered.serviceIds);
    detailPreview.current = preview;
    return preview;
  };
  const selectDetailAfterLocalSave = (selection: MeasurementDetailSelection | null) => {
    if (!repository.concurrentEntries && bufferedDetail.current
      && (!selection || !bufferedDetail.current.serviceIds.has(selection.taskId) || selection.mode !== 'quantity')
      && !flushBufferedDetail()) return;
    const request = ++selectionRequest.current;
    if (repository.savedLabel === 'Salvo na nuvem' || !localStagePending.current && !localStageFailed.current) { setExpanded(selection); return; }
    void latestLocalStage.current.then(() => {
      if (request === selectionRequest.current) setExpanded(selection);
    }).catch(cause => {
      setError(`O lançamento ainda não foi guardado neste navegador: ${cause instanceof Error ? cause.message : String(cause)}`);
      setStatus('Precisa resolver conflito');
    });
  };
  const planRepository = useMemo<TakeoffRepository<TakeoffCatalogPlan>>(() => ({
    storage: repository.savedLabel === 'Salvo na nuvem' ? 'cloud' : 'local',
    load: async () => structuredClone((detailPreview.current ?? current.current)?.plans ?? []),
    resolveFile: repository.resolvePlanFile ? plan => {
      if (!plan.storagePath) throw new Error('Arquivo da planta sem vínculo confirmado com a nuvem.');
      return repository.resolvePlanFile!(plan.id, plan.storagePath);
    } : undefined,
    save: async (next, previous) => {
      const w = current.current; if (!w || busy.current || detailQueue.current.length || recoveryRef.current) throw new Error('Há um salvamento pendente na Medição. Confirme-o antes de cadastrar outra planta.');
      const reconciled = reconcileDrawingCatalog(w.plans, previous, next);
      if (reconciled === w.plans) return structuredClone(w.plans);
      const candidate = transactMeasurement(w, actor, 'Gerir desenhos', draft => {
        for (const p of w.plans) if (!reconciled.some(n => n.id === p.id) && p.measures.length) throw new Error('Desenho com quantitativos vinculados não pode ser apagado.');
        draft.plans = reconciled;
      });
      if (!await persist(candidate)) {
        const firstFailure = lastSaveFailure.current;
        // Retry the same durable operation ID. The first response may have been
        // lost after upload or commit; creating a new plan would risk a duplicate.
        if (repository.savedLabel === 'Salvo na nuvem' && await retryPendingSaveRef.current()) {
          const confirmed = current.current?.plans;
          if (confirmed && reconciled.every(plan => confirmed.some(saved => saved.id === plan.id))) return structuredClone(confirmed);
        }
        const cause = firstFailure || lastSaveFailure.current || 'a nuvem não confirmou o cadastro.';
        const followUp = lastSaveFailure.current && lastSaveFailure.current !== cause ? ` Nova conferência: ${lastSaveFailure.current}` : '';
        throw new Error(`Planta não salva: ${cause}.${followUp}`);
      }
      // The cloud may add a storage path to the uploaded file. Reuse the
      // confirmed catalog when another drawing is selected in this dialog.
      return structuredClone(current.current?.plans ?? next);
    },
  }), [actor, persist, repository]);
  const draftKey = (mid: string, sid: string, rid: string) => JSON.stringify([mid, sid, rid]);
  const resolveLocalDraft = async (draft: WorkspaceDraft, choice: 'cloud' | 'local') => {
    const key = draftKey(draft.measurementId, draft.serviceId, draft.rowId);
    const version = draftVersions.current.get(key) ?? 0;
    const latest = current.current;
    if (!latest || resolvingDraft || !repository.concurrentEntries) return;
    if (busy.current || detailQueue.current.length || bufferedDetail.current || draftChanges.current.size) {
      setError('Aguarde os lançamentos em andamento antes de conferir o rascunho.'); return;
    }
    const period = latest.periods.find(value => value.id === draft.measurementId);
    const service = latest.services.find(value => value.id === draft.serviceId);
    if (!period || !service) { setError('O item deste rascunho não está mais disponível.'); return; }
    if (choice === 'local' && (!actor.canEdit || isPeriodLocked(period))) {
      setError('Esta medição está bloqueada para alterar o quantitativo.'); return;
    }
    const label = `${period.number}ª medição · item ${service.item}`;
    const linkedRow = entryFor(latest, draft.measurementId, draft.serviceId).rows.find(row => row.id === draft.rowId);
    const detachesDrawing = choice === 'local' && !!linkedRow && ([
      ['multiplier', 'multiplierSource'], ['measuredQuantity', 'source'],
      ['dimensionC', 'dimensionCSource'], ['dimensionD', 'dimensionDSource'],
    ] as const).some(([quantity, source]) => !!linkedRow[source] && quantity in draft.changes
      && Number(String(draft.changes[quantity]).replace(',', '.')) !== linkedRow[quantity]);
    if (!window.confirm(choice === 'cloud'
      ? `Manter o valor confirmado na nuvem para ${label} e remover apenas este rascunho deste navegador?`
      : `Enviar o valor deste rascunho para a nuvem em ${label}? Confira os dois valores exibidos antes de confirmar.${detachesDrawing ? ' A marcação vinculada também será desvinculada na mesma gravação.' : ''}`)) return;
    setResolvingDraft(key); setError('');
    try {
      // Recheck the confirmed sheet after confirmation; another editor may have changed it.
      const remote = await (repository.loadForDraftResolution?.() ?? repository.load());
      if (!remote || repository.loadedOffline?.()) throw new Error('Não foi possível conferir a versão atual da nuvem. O rascunho foi preservado.');
      const before = entryFor(latest, draft.measurementId, draft.serviceId);
      const now = entryFor(remote, draft.measurementId, draft.serviceId);
      if (JSON.stringify(before) !== JSON.stringify(now)) throw new Error('Este item mudou na nuvem. Reabra a Medição e confira os valores antes de decidir.');
      if (choice === 'local') {
        const fields = Object.entries(draft.changes).filter(([field]) => field !== 'createdRowId');
        if (!fields.length || fields.some(([field]) => !numericDraftFields.has(field))) throw new Error('Este rascunho exige conferência manual no detalhe do item.');
        const changes = Object.fromEntries(fields.map(([field, value]) => {
          const parsed = typeof value === 'number' ? value : Number(String(value).replace(',', '.'));
          if (!Number.isFinite(parsed) || parsed < 0) throw new Error('O valor local não é um quantitativo válido.');
          return [field, parsed];
        }));
        let row;
        if (draft.rowId === '__manual__') {
          const existing = now.rows[0];
          if (now.rows.length > 1 || existing && existing.origin?.kind !== 'manual') throw new Error('O detalhe deste item mudou. Confira a linha manual antes de aplicar.');
          row = { ...newMeasuredRow(existing?.id), ...existing, origin: existing?.origin ?? { kind: 'manual' as const }, ...changes };
        } else if (draft.rowId === '__new__') {
          const id = draft.changes.createdRowId;
          if (typeof id !== 'string' || now.rows.some(value => value.id === id)) throw new Error('A nova linha mudou. Confira o detalhe antes de aplicar.');
          row = { ...newMeasuredRow(id), ...changes };
        } else {
          const existing = now.rows.find(value => value.id === draft.rowId);
          if (!existing) throw new Error('A linha deste rascunho não existe mais na nuvem.');
          row = { ...existing, ...changes };
          // A recovered numeric draft may predate a failed drawing unlink. A
          // quantity cannot disagree with the geometry still linked to it.
          for (const [quantity, source] of [
            ['multiplier', 'multiplierSource'], ['measuredQuantity', 'source'],
            ['dimensionC', 'dimensionCSource'], ['dimensionD', 'dimensionDSource'],
          ] as const) {
            if (quantity in changes && existing[source] && row[quantity] !== existing[quantity]) delete row[source];
          }
        }
        const saved = await repository.commit(editMeasuredRow(remote, actor, draft.measurementId, draft.serviceId, row), remote.revision);
        if (!confirmedRowDraft(saved, draft)) throw new Error('A nuvem não confirmou o valor local. O rascunho foi preservado.');
        adopt(saved);
        setConfirmedAt(new Date().toISOString());
      } else adopt(remote);
      await repository.clearDraft(draft.measurementId, draft.serviceId, draft.rowId);
      // This proposal has been explicitly resolved. A future edit must capture
      // the newly confirmed base, including after an operational format cutover.
      // Do not reset the baseline of a newer edit made while resolution awaited.
      if ((draftVersions.current.get(key) ?? 0) === version) {
        draftBases.current.delete(key);
        failedDraftWrites.current.delete(key);
      }
      setDrafts(await repository.drafts());
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setResolvingDraft(null); }
  };
  const hasPendingFiscalDraft = (measurementId: string) => drafts.some(d => d.measurementId === measurementId && !(d.serviceId === bulletinDraftKey && d.rowId === 'number'))
    || [...draftChanges.current.keys()].some(key => key.startsWith(`[${JSON.stringify(measurementId)},`));
  const operationalCloud = repository.savedLabel === 'Salvo na nuvem' && !!current.current?.operational;
  const clearDraft = (mid: string, sid: string, rid?: string, expectedVersion?: number, inputOnly = false) => {
    const key = draftKey(mid, sid, rid ?? ''), version = expectedVersion ?? draftVersions.current.get(key) ?? 0;
    if (inputOnly || repository.savedLabel === 'Salvo na nuvem' && !repository.stage) {
      if ((draftVersions.current.get(key) ?? 0) === version) {
        draftChanges.current.delete(key);
        draftBases.current.delete(key);
        markDraftChange(value => value + 1);
      }
      return;
    }
    const write = (draftWrites.current.get(key) ?? Promise.resolve()).catch(() => undefined).then(async () => {
      if ((draftVersions.current.get(key) ?? 0) !== version) return;
      await repository.clearDraft(mid, sid, rid);
      // A new edit may have arrived while clearDraft was awaiting IndexedDB.
      if ((draftVersions.current.get(key) ?? 0) === version) { draftChanges.current.delete(key); draftBases.current.delete(key); failedDraftWrites.current.delete(key); markDraftChange(value => value + 1); }
      setDrafts(previous => previous.some(d => d.measurementId === mid && d.serviceId === sid && (rid === undefined || d.rowId === rid)) ? previous.filter(d => !(d.measurementId === mid && d.serviceId === sid && (rid === undefined || d.rowId === rid))) : previous);
    }).catch(e => setError(`Falha ao finalizar rascunho: ${e.message}`));
    draftWrites.current.set(key, write);
  };
  const clearCommittedDraft = (mid: string, sid: string, rid: string) => {
    const version = draftVersions.current.get(draftKey(mid, sid, rid)) ?? 0;
    return () => clearDraft(mid, sid, rid, version, operationalCloud);
  };
  const writeInputDraft = (key: string, draft: WorkspaceDraft) => {
    writingDrafts.current++;
    const write = (draftWrites.current.get(key) ?? Promise.resolve()).catch(() => undefined).then(async () => {
      await repository.writeDraft(draft);
      failedDraftWrites.current.delete(key);
    }).catch(e => { failedDraftWrites.current.add(key); setError(`Falha ao preservar rascunho: ${e.message}`); throw e; }).finally(() => { writingDrafts.current--; });
    draftWrites.current.set(key, write);
    return write;
  };
  const saveDraft = (mid: string, sid: string, rid: string, changes: Record<string, unknown>) => {
    if (!current.current) return;
    const d: WorkspaceDraft = { projectId: current.current.projectId, measurementId: mid, serviceId: sid, rowId: rid, changes };
    const key = draftKey(mid, sid, rid);
    const merged = { ...draftChanges.current.get(key), ...changes };
    if (operationalCloud && !('createdRowId' in changes)) {
      const rows = entryFor(detailPreview.current ?? current.current, mid, sid).rows;
      const row = rid === '__new__' ? newMeasuredRow(rid)
        : rid === '__manual__' ? rows[0] ?? newMeasuredRow(rid) : rows.find(item => item.id === rid);
      // A field restored to the displayed value has no edit to send.
      for (const [field, value] of Object.entries(changes)) {
        if (row && matchesRowDraftValue(field, row[field as keyof typeof row], value)) delete merged[field];
      }
      if (!Object.keys(merged).length) {
        if (draftChanges.current.has(key)) clearDraft(mid, sid, rid, undefined, true);
        return;
      }
    }
    if (!draftBases.current.has(key)) {
      let base = current.current;
      const preview = detailPreview.current;
      if (repository.concurrentEntries && preview) {
        const expected = entryFor(base, mid, sid);
        const newRow = entryFor(preview, mid, sid).rows.find(row => row.id === rid);
        if (newRow && !expected.rows.some(row => row.id === rid)) {
          // The next cell can start while the creation is in flight and blur
          // after it confirms. Keep the locally created row as its expectation
          // so a rebase preserves the row and still detects a remote field edit.
          const entries = base.entries.filter(entry => entry.measurementId !== mid || entry.serviceId !== sid);
          base = { ...base, entries: [...entries, { ...expected, rows: [...expected.rows, newRow] }] };
        }
      }
      draftBases.current.set(key, base);
    }
    const base = draftBases.current.get(key)!;
    d.baseRevision = base.revision;
    d.expectedEntry = entryFor(base, mid, sid);
    const wasEmpty = draftChanges.current.size === 0;
    draftChanges.current.set(key, merged); d.changes = merged;
    if (wasEmpty) markDraftChange(value => value + 1);
    if (bufferedDetail.current?.measurementId === mid && bufferedDetail.current.serviceIds.has(sid))
      scheduleBufferedDetail(bufferedDetail.current);
    draftVersions.current.set(key, (draftVersions.current.get(key) ?? 0) + 1);
    // The operational queue already persists completed cell edits via stage.
    // Keep keystrokes in memory instead of duplicating that queue in drafts.
    if (operationalCloud || repository.savedLabel === 'Salvo na nuvem' && !repository.stage) return;
    void writeInputDraft(key, d).catch(() => undefined);
  };
  const captureDraftFor = (target: Destination) => drafts.find(d => d.measurementId === target.measurementId && d.serviceId === target.serviceId &&
    (d.rowId === `__capture__${target.rowId}:${target.field}` || d.rowId === `__capture__${target.rowId}` && d.changes.field === target.field))?.changes.takeoffDraft as TakeoffDraft | undefined;
  const saveCaptureDraft = useCallback((draft: TakeoffDraft | null) => {
    latestCaptureDraft.current = draft;
    if (repository.savedLabel === 'Salvo na nuvem') return;
    const d = destinationRef.current, w = current.current;
    if (!d || !w) return;
    // Serialize writes: an older point list must not replace the final draft.
    captureDraftWrite.current = captureDraftWrite.current.then(async () => {
      try {
        const key = `__capture__${d.rowId}:${d.field}`;
        if (draft) await repository.writeDraft({ projectId: w.projectId, measurementId: d.measurementId, serviceId: d.serviceId, rowId: key, changes: { takeoffDraft: draft, field: d.field } });
        else await repository.clearDraft(d.measurementId, d.serviceId, key);
        setDrafts(await repository.drafts()); failedCaptureDraft.current = false; return true;
      } catch (e) { failedCaptureDraft.current = true; setError(`Rascunho do traçado não salvo: ${e instanceof Error ? e.message : String(e)}`); return false; }
    });
  }, [repository]);
  const closeCapture = async () => {
    if (closingCapture.current) return;
    closingCapture.current = true;
    try {
      if (repository.savedLabel === 'Salvo na nuvem') {
        latestCaptureDraft.current = null;
        setDestination(null); destinationRef.current = null;
        return;
      }
      await latestLocalStage.current;
      // Retry a failed durable write, then drain any points added while it was pending.
      saveCaptureDraft(latestCaptureDraft.current);
      let written: Promise<boolean>;
      do { written = captureDraftWrite.current; if (!await written) return; } while (written !== captureDraftWrite.current);
      setDestination(null); destinationRef.current = null;
    } catch (cause) { setError(`A captura ainda não foi guardada neste navegador: ${cause instanceof Error ? cause.message : String(cause)}`); }
    finally { closingCapture.current = false; }
  };
  const capture = async (_plan: TakeoffCatalogPlan, mark: TakeoffMeasure, _result: number, nextPlan?: TakeoffCatalogPlan, remove = false) => {
    const target = destinationRef.current;
    if (!target || !nextPlan) return false;
    // A failed capture can leave the next row visible only in the failed task.
    // Rebase that task before resolving its destination ID in the workspace.
    if (failedTaskEdits.current.has(`${target.measurementId}:${target.serviceId}`)
      && !resumeFailedTaskEdit(target.serviceId)) return false;
    const w = detailPreview.current ?? current.current;
    if (!w) return false;
    try {
      const wasLinked = w.entries.some(e => e.rows.some(r => sourceFields.some(f => r[f]?.measureId === mark.id)));
      const candidate = captureMeasurement(w, actor, target, nextPlan, mark, remove);
      // The next row and the mark belong to the same atomic operation.
      const nextTarget = !remove && !wasLinked ? nextCaptureRow(candidate, target) : target;
      const event = candidate.audit.at(-1)!;
      const edit: DetailEdit = base => {
        if (base === w) return candidate;
        const actualCell = captureCellFingerprint(base, target);
        if (actualCell !== captureCellFingerprint(w, target) && actualCell !== captureCellFingerprint(candidate, target))
          throw new Error('A célula escolhida mudou em outro computador. Confira este quantitativo antes de repetir a captura.');
        const rebased = captureMeasurement(base, actor, target, nextPlan, mark, remove);
        if (rebased === base) return base;
        if (!remove && !wasLinked) nextCaptureRow(rebased, target, nextTarget.rowId);
        rebased.audit.at(-1)!.id = event.id;
        rebased.audit.at(-1)!.at = event.at;
        return rebased;
      };
      if (!applyDetail(edit)) return false;
      await latestLocalStage.current;
      saveCaptureDraft(null);
      destinationRef.current = nextTarget; setDestination(nextTarget); clearDraft(target.measurementId, target.serviceId, target.rowId); clearDraft(target.measurementId, target.serviceId, `__capture__${target.rowId}`); return true;
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); return false; }
  };
  const initialize = async () => {
    if (!incorporationBackup) return; setSaving(true);
    try { const w = await repository.initialize(incorporationBackup); adopt(w); setActive(w.periods[0]?.id ?? ''); setStatus('Backup verificado · base incorporada'); if (repository.savedLabel === 'Salvo na nuvem') setConfirmedAt(new Date().toISOString()); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); } finally { setSaving(false); }
  };
  const calculatedLines = useMemo(() => workspace && workspace.periods.some(p => p.id === active) ? monthlyLines(workspace, active) : [], [workspace, active]);
  const displayLines = useMemo(() => withMeasurementAdditiveReferences(calculatedLines, approvedAdditives), [calculatedLines, approvedAdditives]);
  const activeNumber = workspace?.periods.find(p => p.id === active)?.number ?? 0;
  const additiveExcesses = useMemo(() => calculatedLines.filter(line => line.service.additiveAdjustments?.some(adjustment => adjustment.firstNumber <= activeNumber)
    && line.accumulated > line.service.contracted + 1e-8), [calculatedLines, activeNumber]);
  const fiscalCurrent = useMemo(() => !!workspace && !!active && fiscalSubmissionCurrent(workspace, active), [workspace, active]);
  const fiscalIssues = useMemo(() => fiscalOpen && workspace && workspace.periods.some(p => p.id === active)
    ? fiscalReviewIssuesForWorkspace(workspace, active) : [], [fiscalOpen, workspace, active]);
  const fiscalErrors = fiscalIssues.filter(issue => issue.level === 'error');
  const fiscalWarnings = fiscalIssues.filter(issue => issue.level !== 'error');
  const lineByTaskId = useMemo(() => new Map(calculatedLines.map(line => [line.service.id, line])), [calculatedLines]);
  const entryByTaskId = useMemo(() => new Map(workspace?.entries.filter(entry => entry.measurementId === active).map(entry => [entry.serviceId, entry]) ?? []), [workspace, active]);
  const chapterOverrides = useMemo(() => measurementChapterOverrides(calculatedLines), [calculatedLines]);
  const calculatedPresentation = useMemo(() => {
    const normalize = (value: string) => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    const term = normalize(search);
    const visible = displayLines.filter(({ service }) => {
      const override = chapterOverrides.get(service.id);
      return (chapterFilter === 'all' || (override?.id ?? service.chapterId) === chapterFilter)
        && normalize([service.item, service.code, service.bank, service.description, override?.path ?? service.path].join(' ')).includes(term);
    });
    const presentation = measurementPresentation(visible, chapterOverrides);
    return { presentation, allTotals: visible.length === displayLines.length ? presentation.totals : measurementPresentation(displayLines, chapterOverrides).totals };
  }, [displayLines, chapterOverrides, chapterFilter, search]);
  const retryPendingSave = async (): Promise<boolean> => {
    if (busy.current || recoveryAction.current || !current.current) return false;
    recoveryAction.current = true;
    let latest: Workspace | null = null;
    try {
      if (repository.concurrentEntries && detailQueue.current[0]?.candidate?.audit.at(-1)?.action === 'Editar detalhe') {
        // The repository confirms/retries the frozen operation without fetching the sheet.
        detailDrain.current = drainDetailQueue();
        pendingOperation.current = detailDrain.current;
        return await detailDrain.current;
      }
      const previousRevision = current.current.revision;
      latest = await (repository.loadForRetry?.() ?? repository.load());
      if (!latest) throw new Error('Não foi possível conferir a medição salva na nuvem.');
      if (repository.loadedOffline?.()) {
        setError(repository.savedLabel === 'Salvo na nuvem'
          ? navigator.onLine ? 'Banco demorou a responder. Gravação ainda não confirmada.'
            : 'Sem conexão com a nuvem. A alteração não confirmada está somente nesta página; não feche nem recarregue.'
          : 'Sem conexão com a nuvem. Os lançamentos locais permanecem guardados e serão enviados ao reconectar.');
        setStatus('Aguardando nuvem');
        return false;
      }
      if (detailQueue.current.length && repository.queued) {
        for (const operation of detailQueue.current) {
          try { await operation.durable; }
          catch {
            if (!operation.base || !operation.candidate || !repository.stage) throw new Error('Não foi possível guardar o lançamento no navegador.');
            operation.durable = repository.stage(operation.candidate, operation.base);
            await operation.durable;
          }
        }
        latestLocalStage.current = Promise.resolve();
        localStageFailed.current = false;
        let staged: Awaited<ReturnType<NonNullable<typeof repository.queued>>> | null = null;
        for (let attempt = 0; attempt < 8; attempt++) {
          const localStage = latestLocalStage.current;
          await localStage;
          const candidate = await repository.queued(latest);
          if (localStage === latestLocalStage.current) { staged = candidate; break; }
        }
        if (!staged) throw new Error('Ainda há lançamentos locais em andamento. Aguarde a gravação no navegador e tente novamente.');
        const remaining = new Set(staged.map(({ candidate }) => candidate.audit.at(-1)?.id));
        for (const operation of detailQueue.current) {
          const id = operation.candidate?.audit.at(-1)?.id;
          if (id && !remaining.has(id) && (latest.audit.some(event => event.id === id)
            || await repository.confirmedOperation?.(id, operation.candidate!.revision))) operation.after?.();
        }
        const existing = new Map(detailQueue.current.map(operation => [operation.candidate?.audit.at(-1)?.id, operation]));
        let base = latest;
        detailQueue.current = staged.map(({ candidate }) => {
          const prior = existing.get(candidate.audit.at(-1)?.id);
          const operation = { base, candidate, edit: prior?.edit ?? (() => candidate), after: prior?.after, durable: Promise.resolve(), attempted: true };
          base = candidate;
          return operation;
        });
        current.current = latest;
        detailPreview.current = staged.at(-1)?.candidate ?? null;
        setWorkspace(displayWithFailedTasks(rebaseBufferedDetailRef.current(detailPreview.current ?? latest)));
        setRecovery(false); setError('');
        if (detailQueue.current.length) { detailDrain.current = drainDetailQueue(); pendingOperation.current = detailDrain.current; return await detailDrain.current; }
        setStatus('Confirmado');
        if (repository.savedLabel === 'Salvo na nuvem') setConfirmedAt(new Date().toISOString());
        return true;
      }
      const pending = repository.savedLabel === 'Salvo na nuvem' ? null : await repository.pending();
      if (pending) {
        const operationId = pending.candidate.audit.at(-1)?.id;
        if (operationId && latest.audit.some(event => event.id === operationId)) {
          try { await repository.removePending?.(operationId); } catch { /* Confirmed in cloud; local cleanup is best effort. */ }
        } else {
          if (latest.revision !== pending.baseRevision) throw new Error('A medição mudou em outro computador. Os lançamentos locais permanecem preservados para conferência.');
          latest = await repository.commit(pending.candidate, pending.baseRevision);
        }
      }
      if (detailQueue.current.length) {
        const first = detailQueue.current[0], attempted = first.candidate;
        const operationId = attempted?.audit.at(-1)?.id;
        const alreadySaved = !!operationId && (latest.audit.some(event => event.id === operationId)
          || await repository.confirmedOperation?.(operationId, attempted!.revision) === true);
        const prior = uncertainCommit.current;
        const priorId = prior?.audit.at(-1)?.id;
        const priorConfirmed = !pending && latest.revision > previousRevision && !!prior && !!priorId
          && (latest.audit.some(event => event.id === priorId)
            || await repository.confirmedOperation?.(priorId, prior.revision) === true)
          && sameCommittedCore(latest, prior);
        if (!alreadySaved && latest.revision !== previousRevision && !pending && !priorConfirmed) {
          throw new Error('A medição mudou em outro computador. Os lançamentos locais permanecem preservados para conferência.');
        }
        if (alreadySaved) {
          detailQueue.current.shift();
          try { await repository.removePending?.(operationId!); } catch { /* Confirmed in cloud; local cleanup is best effort. */ }
          first.after?.();
        } else if ((pending || priorConfirmed) && latest.revision !== previousRevision) {
          // The preceding non-detail save has just been confirmed. Rebase the
          // first queued cell on it instead of writing an obsolete revision.
          first.candidate = undefined;
        }
        current.current = latest;
        setActive(previous => {
          if (latest.periods.some(period => period.id === previous)) return previous;
          const remaining = latest.periods.at(-1)?.id ?? '';
          if (remaining) rememberMeasurement(actor.id, latest.projectId, remaining);
          return remaining;
        });
        let preview = latest;
        for (const queued of detailQueue.current) preview = queued.candidate ?? queued.edit(preview);
        detailPreview.current = detailQueue.current.length ? preview : null;
        setWorkspace(displayWithFailedTasks(rebaseBufferedDetailRef.current(preview)));
        uncertainCommit.current = null;
        if (priorConfirmed && priorId) finishUncertainCommand(priorId);
        setRecovery(false); setError('');
        if (detailQueue.current.length) { detailDrain.current = drainDetailQueue(); return await detailDrain.current; }
        else { setStatus('Confirmado'); if (repository.savedLabel === 'Salvo na nuvem') setConfirmedAt(new Date().toISOString()); }
        return true;
      }
      const unresolved = uncertainCommit.current;
      if (!pending && unresolved) {
        const operationId = unresolved.audit.at(-1)?.id;
        const confirmed = !!operationId && (latest.audit.some(event => event.id === operationId)
          || await repository.confirmedOperation?.(operationId, unresolved.revision) === true);
        if (!confirmed) {
          if (repository.savedLabel === 'Salvo na nuvem' && latest.revision === unresolved.revision - 1) {
            // Retry exactly the same immutable operation ID. A response may
            // have been lost even though the first request reached PostgreSQL.
            const saved = await repository.commit(unresolved, latest.revision);
            if (!await confirmedCommitResponse(repository, unresolved, saved)) throw new Error('A nuvem não confirmou esta operação. Mantenha a página aberta.');
            latest = saved;
          } else if (repository.savedLabel === 'Salvo na nuvem' && latest.revision >= unresolved.revision) {
            throw new MeasurementCommitRejectedError('Outra alteração foi confirmada na nuvem e o recibo desta operação não consta nela. Confira os dados e tente novamente.');
          } else {
            throw new Error(repository.savedLabel === 'Salvo na nuvem'
              ? 'Ainda não foi possível confirmar a operação. A alteração está somente nesta página; não feche nem recarregue.'
              : 'Não foi possível confirmar o último salvamento local.');
          }
        }
      }
      if (unresolved && bufferedDetail.current && latest.revision > previousRevision && !sameCommittedCore(latest, unresolved)) {
        throw new Error('A medição mudou em outro computador. Os lançamentos locais permanecem preservados para conferência.');
      }
      adopt(latest);
      uncertainCommit.current = null;
      setActive(previous => {
        if (latest.periods.some(period => period.id === previous)) return previous;
        const remaining = latest.periods.at(-1)?.id ?? '';
        if (remaining) rememberMeasurement(actor.id, latest.projectId, remaining);
        return remaining;
      });
      setRecovery(false); setError(''); setStatus('Confirmado');
      if (repository.savedLabel === 'Salvo na nuvem') setConfirmedAt(new Date().toISOString());
      if (unresolved?.audit.at(-1)?.id) finishUncertainCommand(unresolved.audit.at(-1)!.id);
      // Completing a confirmed command can switch the period and flush the
      // buffered cell. A recursive retry is still locked by recoveryAction;
      // drain that newly queued cell here against the confirmed revision.
      if (detailQueue.current.length) {
        detailDrain.current = drainDetailQueueRef.current();
        pendingOperation.current = detailDrain.current;
        return await detailDrain.current;
      }
      return true;
    } catch (cause) {
      lastSaveFailure.current = cause instanceof Error ? cause.message : String(cause);
      if (cause instanceof MeasurementCommitRejectedError) {
        uncertainCommit.current = null; uncertainAfter.current = null;
        if (uncertainCommand.current) { finishCommand(uncertainCommand.current.key); uncertainCommand.current = null; }
        if (latest && !repository.loadedOffline?.()) {
          adopt(latest);
          setActive(previous => {
            if (latest.periods.some(period => period.id === previous)) return previous;
            const remaining = latest.periods.at(-1)?.id ?? '';
            if (remaining) rememberMeasurement(actor.id, latest.projectId, remaining);
            return remaining;
          });
        }
        setRecovery(false); setStatus('Falha no salvamento');
        setError(`${lastSaveFailure.current} Esta operação não foi gravada na nuvem.`);
        return false;
      }
      setError(lastSaveFailure.current); setStatus('Precisa resolver conflito'); return false;
    }
    finally { recoveryAction.current = false; }
  };
  retryPendingSaveRef.current = retryPendingSave;
  const archiveUnconfirmedFiscalProposal = async () => {
    if (busy.current || recoveryAction.current || !repository.storedPendingSaves || !repository.archivePending) return;
    recoveryAction.current = true;
    try {
      const pending = (await repository.storedPendingSaves()).filter(value => !value.archivedAt);
      if (pending.length !== 1 || !('candidate' in pending[0])
        || pending[0].candidate.audit.at(-1)?.action !== 'Distribuir saldo fiscal proposto')
        throw Error('Há outras alterações locais. Confira-as antes de arquivar a proposta fiscal.');
      const attempt = pending[0];
      const operationId = attempt.candidate.audit.at(-1)?.id;
      if (!operationId) throw Error('A proposta fiscal pendente não tem identificador verificável.');
      const latest = await (repository.loadForRetry?.() ?? repository.load());
      if (!latest || repository.loadedOffline?.() || latest.revision !== attempt.baseRevision
        || await repository.remoteRevision?.() !== latest.revision)
        throw Error('Não foi possível confirmar a revisão da Medição no Cloud. A proposta permanece preservada.');
      if (await repository.confirmedOperation?.(operationId, attempt.candidate.revision))
        throw Error('A proposta já foi confirmada na nuvem. Recarregue a Medição antes de continuar.');
      await repository.archivePending(operationId);
      detailQueue.current = []; detailPreview.current = null;
      uncertainCommit.current = null; uncertainAfter.current = null;
      if (uncertainCommand.current) { finishCommand(uncertainCommand.current.key); uncertainCommand.current = null; }
      adopt(latest); setRecovery(false); setError(''); setStatus('Confirmado');
      setConfirmedAt(new Date().toISOString());
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { recoveryAction.current = false; }
  };
  useEffect(() => {
    if (!recovery || loading || automaticRecoveryAttempted.current || repository.loadedOffline?.()) return;
    // A fiscal distribution may be an unconfirmed, very large cloud operation.
    // Keep its receipt/revision review available instead of immediately
    // resending it and hiding the archive action behind another long save.
    if (repository.savedLabel === 'Salvo na nuvem'
      && (uncertainCommit.current?.audit.at(-1)?.action === 'Distribuir saldo fiscal proposto'
        || detailQueue.current.some(item => item.candidate?.audit.at(-1)?.action === 'Distribuir saldo fiscal proposto'))) return;
    automaticRecoveryAttempted.current = true;
    const timer = window.setTimeout(() => { void retryPendingSaveRef.current(); }, 500);
    return () => window.clearTimeout(timer);
  }, [loading, recovery, repository]);
  useEffect(() => {
    if (!recovery) return;
    const retryOnline = () => { void retryPendingSaveRef.current(); };
    window.addEventListener('online', retryOnline);
    return () => window.removeEventListener('online', retryOnline);
  }, [recovery]);
  useEffect(() => { if (!recovery) automaticRecoveryAttempted.current = false; }, [recovery]);
  const flushConfirmedEdits = async (): Promise<boolean> => {
    if (!flushBufferedDetail()) return false;
    // A non-detail commit can start draining queued cells in its finally block.
    // Follow the replacement promise too, rather than treating the first
    // completed commit as proof that every task edit was saved.
    for (let attempt = 0; attempt < 16; attempt++) {
      const inFlight = pendingOperation.current;
      await inFlight.catch(() => false);
      if (inFlight === pendingOperation.current && !busy.current) break;
    }
    await Promise.allSettled(draftWrites.current.values());
    const legacyPending = repository.savedLabel === 'Salvo na nuvem' ? null : await repository.pending();
    if (busy.current || detailQueue.current.length || legacyPending || uncertainCommit.current) {
      if (!await retryPendingSave()) return false;
    }
    if (busy.current || detailQueue.current.length || uncertainCommit.current || repository.savedLabel !== 'Salvo na nuvem' && await repository.pending()) {
      setError('Não foi possível confirmar os lançamentos desta medição na nuvem.');
      return false;
    }
    return true;
  };
  const flushOnExit = useRef<() => Promise<boolean>>(() => Promise.resolve(true));
  flushOnExit.current = async () => {
    if (!await bulletinFlush.current()) return false;
    if (!await flushConfirmedEdits()) return false;
    if (failedTaskEdits.current.size || draftChanges.current.size || latestCaptureDraft.current) {
      setError('Confira as alterações ainda pendentes antes de sair da Medição.');
      return false;
    }
    return true;
  };
  useEffect(() => registerPendingCloudSave(
    `measurement:${actor.id}:${workspace?.projectId ?? ''}`, () => flushOnExit.current(),
  ), [actor.id, workspace?.projectId]);
  const resolveQuantityProposal = async (key: string, proposal: QuantityProposal, useLocal: boolean) => {
    const failed = failedTaskEdits.current.get(key);
    const shown = current.current;
    if (!failed?.requiresReview || !shown || busy.current || retryingFailedTask.current
      || detailQueue.current.length || bufferedDetail.current) return;
    const shownRow = cloudProposalRow(shown, failed, proposal);
    const shownValue = shownRow?.[proposal.field];
    retryingFailedTask.current = key;
    setRetryingFailedKey(key);
    setError('');
    try {
      const latest = await (repository.loadForDraftResolution?.() ?? repository.loadForRetry?.() ?? repository.load());
      if (!latest || repository.loadedOffline?.()) throw new Error('Não foi possível conferir o valor atual da nuvem.');
      const stillCurrent = () => failedTaskEdits.current.get(key) === failed && quantityProposals(failed).some(item =>
        item.rowId === proposal.rowId && item.field === proposal.field && item.value === proposal.value);
      if (!stillCurrent()) return;
      const row = cloudProposalRow(latest, failed, proposal);
      adopt(latest);
      if (row?.id !== shownRow?.id || row?.[proposal.field] !== shownValue)
        throw new Error('O valor na nuvem mudou. Confira os valores atualizados antes de decidir.');
      const finish = () => {
        if (!stillCurrent()) return;
        (failed.resolved ??= new Set()).add(`${proposal.rowId}:${proposal.field}`);
        if (failed.previewEntry) failed.previewEntry = { ...failed.previewEntry,
          rows: failed.previewEntry.rows.map(item => item.id === proposal.rowId ? {
            ...item, [proposal.field]: useLocal ? proposal.value : shownValue ?? 0,
          } : item) };
        if (!quantityProposals(failed).length) failedTaskEdits.current.delete(key);
        const draftRowId = proposal.manual ? '__manual__' : proposal.rowId;
        const storageKey = draftKey(failed.measurementId, failed.serviceId, draftRowId);
        const changes = draftChanges.current.get(storageKey);
        if (changes) {
          const remaining = { ...changes };
          delete remaining[proposal.field];
          if (Object.keys(remaining).length) draftChanges.current.set(storageKey, remaining);
          else draftChanges.current.delete(storageKey);
        }
        const previousWrite = draftWrites.current.get(storageKey) ?? Promise.resolve();
        const cleanup = previousWrite.catch(() => undefined).then(async () => {
          await repository.clearDraftField?.(failed.measurementId, failed.serviceId, draftRowId, proposal.field, proposal.value);
          if (repository.clearDraftField) setDrafts(await repository.drafts());
        }).catch(() => setError('Não foi possível limpar o valor já conferido deste navegador.'));
        draftWrites.current.set(storageKey, cleanup);
        markFailedTaskChange(value => value + 1);
        if (current.current) setWorkspace(displayWithFailedTasks(rebaseBufferedDetailRef.current(current.current)));
        if (!failedTaskEdits.current.size && !detailQueue.current.length) setStatus('Confirmado');
      };
      if (!useLocal || shownValue === proposal.value) { finish(); return; }
      const period = latest.periods.find(item => item.id === failed.measurementId);
      const source = sourceFields[quantityFields.indexOf(proposal.field)];
      if (!row || row.sharedRecordId || row[source] || !period || isPeriodLocked(period) || !actor.canEdit)
        throw new Error('Este campo precisa ser conferido no detalhe da Medição, incluindo seus vínculos.');
      detailPreview.current = null;
      if (!applyDetail(base => {
        const previous = cloudProposalRow(base, failed, proposal);
        if (!previous || previous.id !== row.id || previous[proposal.field] !== shownValue)
          throw new Error('O valor na nuvem mudou. Confira o campo antes de aplicar.');
        return editMeasuredRow(base, actor, failed.measurementId, failed.serviceId, { ...previous, [proposal.field]: proposal.value });
      }, finish)) return;
      await detailDrain.current;
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { retryingFailedTask.current = null; setRetryingFailedKey(null); }
  };
  const retryFailedTask = async (key: string): Promise<boolean> => {
    const failed = failedTaskEdits.current.get(key);
    if (!failed || failed.requiresReview) return false;
    if (busy.current || retryingFailedTask.current) {
      setError('Aguarde a gravação em andamento antes de reenviar esta tarefa.');
      return false;
    }
    retryingFailedTask.current = key;
    setRetryingFailedKey(key);
    const affected = failed.operation.candidate?.audit.at(-1)?.affected ?? [];
    const groupKeys = affected.map(task => `${task.measurementId}:${task.serviceId}`);
    try {
      const latest = await (repository.loadForRetry?.() ?? repository.load());
      if (!latest || repository.loadedOffline?.()) throw new Error('Sem conexão com a nuvem. Tente novamente quando ela voltar.');
      const priorEvent = failed.operation.candidate?.audit.at(-1);
      const firstConfirmed = !!priorEvent && !!await repository.confirmedOperation?.(priorEvent.id, failed.operation.candidate!.revision);
      if (!firstConfirmed) {
        for (const task of affected) {
          const before = priorEvent?.before.find(entry => entry.measurementId === task.measurementId && entry.serviceId === task.serviceId);
          if (before && JSON.stringify(entryFor(latest, task.measurementId, task.serviceId)) !== JSON.stringify(before))
            throw new Error('Esta tarefa mudou em outro computador. Confira os dois valores antes de repetir o lançamento.');
        }
      }
      const { queued, preview } = rebaseFailedTask(failed, latest, !firstConfirmed);
      for (const taskKey of groupKeys) failedTaskEdits.current.delete(taskKey);
      if (firstConfirmed) failed.operation.after?.();
      markFailedTaskChange(value => value + 1);
      current.current = latest;
      detailQueue.current.push(...queued);
      detailPreview.current = queued.length ? preview : null;
      setWorkspace(displayWithFailedTasks(rebaseBufferedDetailRef.current(preview)));
      if (!queued.length) {
        setStatus(failedTaskEdits.current.size ? 'Aguardando nuvem' : 'Confirmado');
        if (!failedTaskEdits.current.size && repository.savedLabel === 'Salvo na nuvem') setConfirmedAt(new Date().toISOString());
        return true;
      }
      detailDrain.current = drainDetailQueue(); pendingOperation.current = detailDrain.current;
      await detailDrain.current;
      return !failedTaskEdits.current.has(key);
    } catch (cause) {
      setStatus('Falha no salvamento');
      setError(cause instanceof Error ? cause.message : String(cause));
      for (const task of affected) failedTaskEdits.current.set(`${task.measurementId}:${task.serviceId}`, {
        ...failed, measurementId: task.measurementId, serviceId: task.serviceId,
        message: cause instanceof Error ? cause.message : String(cause),
      });
      markFailedTaskChange(value => value + 1);
      return false;
    } finally {
      retryingFailedTask.current = null;
      setRetryingFailedKey(null);
    }
  };
  retryFailedTaskRef.current = retryFailedTask;
  useEffect(() => {
    const retryTransient = () => {
      if (busy.current || retryingFailedTask.current || !navigator.onLine) return;
      const pending = [...failedTaskEdits.current].find(([, failed]) =>
        /Sem conexão|versão reconciliada não pôde ser conferida|versão mais recente não pôde ser carregada/i.test(failed.message));
      if (pending) void retryFailedTaskRef.current(pending[0]);
    };
    window.addEventListener('online', retryTransient);
    const timer = window.setInterval(retryTransient, 15_000);
    return () => { window.removeEventListener('online', retryTransient); window.clearInterval(timer); };
  }, []);
  if (loading) return <p className="p-6">Carregando a base de Medição…</p>;
  if (!workspace && error) return <section className="mx-auto max-w-5xl rounded-lg border border-red-200 bg-white p-6" role="alert">
    <h1 className="text-xl font-semibold">Não foi possível carregar a Medição</h1>
    <p className="my-3 text-sm text-red-700">{error}</p>
    <p className="mb-4 text-sm text-slate-600">A carga não foi confirmada. Tente novamente e confira a versão salva antes de fazer lançamentos.</p>
    <button className={button} onClick={() => { setError(''); setLoading(true); setLoadAttempt(attempt => attempt + 1); }}>Tentar carregar novamente</button>
  </section>;
  if (!workspace) return <section className="mx-auto max-w-5xl rounded-lg border bg-white p-6"><h1 className="text-xl font-semibold">Incorporar a base de Medição</h1><p className="my-3 text-sm text-slate-600">Confira o inventário antes de iniciar. O backup preserva os registros originais e os arquivos das plantas.</p>
    {plan && <><dl className="grid grid-cols-3 gap-3 text-sm"><div>Serviços: <b>{plan.inventory.services}</b></div><div>Lançamentos antigos: <b>{plan.inventory.dailyLogs + plan.inventory.periodLogs}</b></div><div>Medições: <b>{plan.inventory.periods}</b></div><div>Plantas: <b>{plan.inventory.plans}</b></div><div>Marcações: <b>{plan.inventory.marks}</b></div><div>Divergências: <b>{plan.issues.length}</b></div></dl><div className="my-4 max-h-72 overflow-auto text-sm">{plan.issues.length ? plan.issues.map((i, n) => <p key={n} className="mb-1 text-amber-800">{i.message}</p>) : <p className="text-emerald-700">Quantidades conciliadas. Nenhuma diferença encontrada.</p>}</div><button className={button} disabled={saving || !actor.canEdit || plan.issues.length > 0} onClick={() => void initialize()}>Confirmar incorporação</button></>}
    {!plan && <p>Ativação aguardando inventário, backup e validação do servidor. Nenhum dado operacional foi migrado.</p>}{error && <p role="alert" className="mt-3 text-red-700">{error}</p>}</section>;
  const period = workspace.periods.find(p => p.id === active);
  const failedVisible = [...failedTaskEdits.current].filter(([, failed]) => failed.measurementId === active);
  const hasFiscalDrafts = hasPendingFiscalDraft(active);
  const fiscalPending = saving || recovery || detailQueue.current.length > 0 || !!bufferedDetail.current || failedVisible.length > 0 || hasFiscalDrafts;
  const deletionBlock = period ? periodDeletionBlock(workspace, period) : 'Selecione uma medição.';
  const lastDeleted = [...workspace.audit].reverse().find(event => event.lifecycle?.kind === 'delete'
    && !periodRestorationBlock(workspace, event.id));
  const locked = !actor.canEdit || !period || isPeriodLocked(period);
  const quantityLocked = locked;
  const { presentation, allTotals } = calculatedPresentation;
  const fiscalTotals = period && measurementFiscalTotals(workspace, period.id, allTotals.period);
  const percentage = (value: number) => allTotals.contracted > 0 ? value / allTotals.contracted * 100 : 0;
  const summaryTotals = { ...allTotals, pctPeriod: percentage(allTotals.period), pctAccum: percentage(allTotals.accum), pctBalance: percentage(allTotals.balance) };
  const summaryBdi = workspace.contract?.bdiPercent ?? period?.originalSnapshot?.bdiPercent ?? (allTotals.contractedNoBDI > 0 ? (allTotals.contracted / allTotals.contractedNoBDI - 1) * 100 : 0);
  const forecast = forecastByPeriod.find(p => p.number === period?.number && p.startDate === period.startDate && p.endDate === period.endDate);
  const chapters = [...new Map(calculatedLines.map(({ service }) => {
    const chapter = chapterOverrides.get(service.id) ?? { id: service.chapterId, name: service.chapter };
    return [chapter.id, chapter];
  })).values()];
  const numbering = new Map(calculatedLines.map(({ service }) => [
    chapterOverrides.get(service.id)?.id ?? service.chapterId, service.item.split('.')[0],
  ]));
  const targetService = workspace.services.find(s => s.id === destination?.serviceId);
  const targetEntry = destination ? entryFor(workspace, destination.measurementId, destination.serviceId) : null;
  const marks = targetEntry?.rows.flatMap(r => sourceFields.flatMap(f => r[f] ? [r[f]!.measureId] : [])) ?? [];
  const rowIndex = targetEntry?.rows.findIndex(r => r.id === destination?.rowId) ?? -1;
  const nextPeriod = nextMeasurementPeriod(workspace.periods);
  const localPending = !!bufferedDetail.current || localStagePending.current > 0 || localStageFailed.current || detailQueue.current.length > 0 || failedTaskEdits.current.size > 0 || drafts.length > 0
    || draftChanges.current.size > 0 || writingDrafts.current > 0;
  const readState = repository.loadState?.();
  const cachedBase = readState?.source === 'cache' || !readState && !!repository.loadedOffline?.();
  const readFailed = realtime.failed || !!readState?.error;
  const cloudStatus: SaveStatus = !online ? 'offline'
    : recovery && isEntryConfirmationNotice(error) ? 'pending'
    : recovery || status === 'Precisa resolver conflito' ? 'conflict'
      : status === 'Falha no salvamento' ? 'error'
      : localPending && !saving ? 'pending'
        : saving ? 'saving'
          : readFailed ? 'error'
            : realtime.pending ? 'updating'
            : confirmedAt ? 'saved' : 'idle';
  const cloudReadStatus = online && !recovery && status !== 'Precisa resolver conflito' && status !== 'Falha no salvamento' && !localPending && !saving
    ? realtime.checking || readState?.checking ? 'checking' as const
      : readFailed ? 'failed' as const
        : cachedBase ? 'cached' as const : undefined
    : undefined;
  const cloudReadFailure = readState?.error?.message || realtime.failure;
  const recoverableFiscalProposal = recovery && repository.savedLabel === 'Salvo na nuvem'
    && (uncertainCommit.current?.audit.at(-1)?.action === 'Distribuir saldo fiscal proposto'
      || detailQueue.current.some(item => item.candidate?.audit.at(-1)?.action === 'Distribuir saldo fiscal proposto'));
  const pendingAdditives = approvedAdditives
    .filter(additive => isContractedAdditive(additive) && !additive.editUnlocked)
    .map(additive => ({ additive, count: pendingAdditiveIncorporationCount(workspace, additive) }))
    .filter(({ count }) => count > 0);
  const incorporation = pendingAdditives.find(({ additive }) => additive.id === incorporationId);
  const targetPeriod = workspace.periods.find(p => p.number === targetPeriodNumber);
  const incorporationBlock = targetPeriod
    ? additiveIncorporationPeriodBlock(workspace, targetPeriod.number)
    : 'Nenhuma medição disponível para iniciar a vigência do aditivo.';
  const openIncorporation = (additiveId: string) => {
    const eligible = workspace.periods.filter(p => !additiveIncorporationPeriodBlock(workspace, p.number));
    const preferred = eligible.find(p => p.id === period?.id) ?? eligible.find(p => p.number === 3) ?? eligible[0];
    setTargetPeriodNumber(preferred?.number ?? null);
    setError('');
    setIncorporationId(additiveId);
  };
  const confirmIncorporation = (additive: Additive, targetPeriod: NonNullable<typeof period>) => {
    const key = `incorporate:${additive.id}`;
    if (!beginCommand(key)) return;
    void (async () => {
      let queued = false;
      try {
        if (uncertainCommit.current || recovery) {
          setError('Confira a gravação pendente antes de iniciar outra incorporação.');
          return;
        }
        if (!await flushConfirmedEdits()) return;
        const latest = await (repository.loadForRetry?.() ?? repository.load());
        if (!latest || repository.loadedOffline?.()) throw new Error('Não foi possível conferir o catálogo da Medição na nuvem.');
        const confirmedPeriod = latest.periods.find(item => item.id === targetPeriod.id);
        if (!confirmedPeriod || confirmedPeriod.number !== targetPeriod.number) throw new Error('O período da Medição mudou. Confira antes de incorporar.');
        if (busy.current || detailQueue.current.length || bufferedDetail.current) throw new Error('Confirme os lançamentos em andamento antes de incorporar.');
        adopt(latest);
        queued = queueCommand(key, w => incorporateApprovedAdditive(w, actor, additive, targetPeriod.number).workspace, () => setIncorporationId(null), true);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        if (!queued) finishCommand(key);
      }
    })();
  };
  const pageHeader = <>
    <MeasurementHeader compact onExportXLSX={() => { void (async () => { if (await flushConfirmedEdits() && current.current) await exportMonthlyMeasurement(current.current, active, 'xlsx', { forecastTotal: forecast?.value ?? null, approvedAdditives }); })().catch(e => setError(e.message)); }} onPrint={() => { void (async () => { if (await flushConfirmedEdits() && current.current) await exportMonthlyMeasurement(current.current, active, 'pdf', { forecastTotal: forecast?.value ?? null, approvedAdditives }); })().catch(e => setError(e.message)); }} showHistory={false} onOpenHistory={() => undefined}/>
    <section className="rounded border border-border bg-card p-2">
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px]"><strong>{workspace.projectName}</strong><div className="flex flex-wrap items-center gap-4"><span>{fiscalTotals?.adjustment ? fiscalTotalLabel : 'Valor desta medição'}: <strong data-testid="monthly-value">{fiscalTotals ? fmtBRL(fiscalTotals.fiscalTotal) : '—'}</strong>
        {fiscalTotals?.adjustment ? <small className="block text-muted-foreground">Itens {fmtBRL(fiscalTotals.itemsTotal)} · {fiscalAdjustmentLabel} {fmtBRL(fiscalTotals.adjustment)}</small> : null}
      </span><div className="flex flex-col items-end">{repository.savedLabel === 'Salvo na nuvem'
        ? <div role="status"><SaveStatusIndicator status={cloudStatus} cloudReadStatus={cloudReadStatus} confirmedAt={confirmedAt} lastCheckedAt={realtime.lastCheckedAt} projectId={workspace.projectId} live={online && !readFailed && !cachedBase && realtime.connected}/>{online && (readFailed || cachedBase) && !saving && <div className="mt-1 text-[10px] text-amber-800">{cachedBase && <span>Cópia local preservada. </span>}{cloudReadFailure && <span>{cloudReadFailure} </span>}<button disabled={recovery || realtime.checking || !!bufferedDetail.current || detailQueue.current.length > 0 || writingDrafts.current > 0} className="underline disabled:opacity-50" onClick={() => realtime.available ? realtime.retry() : (setLoading(true), setLoadAttempt(attempt => attempt + 1))}>Tentar consultar novamente</button></div>}</div>
        : <span role="status" className={recovery || saving || status !== 'Confirmado' ? 'text-amber-700' : 'text-emerald-700'}>{status === 'Confirmado' ? 'Salvo neste navegador' : status}</span>}{recovery && <button className="text-[10px] text-amber-800 underline" onClick={() => void retryPendingSave()}>Tentar salvar</button>}{recoverableFiscalProposal && <button disabled={saving} className="text-[10px] text-amber-800 underline disabled:opacity-50" onClick={() => void archiveUnconfirmedFiscalProposal()}>Arquivar proposta fiscal não confirmada</button>}</div></div></div>
      <div className="flex flex-wrap items-center gap-2"><label className="text-[11px] font-semibold uppercase text-muted-foreground" htmlFor="measurement-period">Medições</label><select id="measurement-period" aria-label="Medição selecionada" value={active} className="h-8 rounded-md border border-primary bg-primary px-2.5 text-xs font-medium text-primary-foreground" disabled={!!destination} onChange={e => {
        selectPeriod(e.target.value); setExpanded(null); setError('');
      }}>{workspace.periods.map(p => <option key={p.id} value={p.id}>{p.number}ª medição</option>)}</select>
        <span className="text-xs text-muted-foreground">{period && `${fmtDateBR(period.startDate)} a ${fmtDateBR(period.endDate)}`}</span><span className="rounded border border-blue-200 bg-blue-50 px-2 py-1 text-[10px]">{period && states[period.status]}</span>
        <button className={button} disabled={!actor.canEdit || !!commandInFlight} onClick={() => setPeriodOpen(true)}><Plus className="h-3.5 w-3.5"/>Nova medição</button>
        {workspace.periods.length === 10 && workspace.periods.some(p => p.number === 4 && p.endDate === '2026-12-28') &&
          <button className={button} disabled={!actor.canEdit || !!commandInFlight || localPending || cachedBase || readFailed}
            onClick={() => { setError(''); setFiscalSplitOpen(true); }}>Ajustar fechamento fiscal</button>}
        {planningProject?.uiState?.ganttMeasurementCutoff === 4 && <button className={button}
          disabled={!actor.canEdit || !!commandInFlight || localPending || cachedBase || readFailed}
          onClick={() => { setError(''); setDatedOpen(true); }}>Programar da 5ª medição em diante</button>}
        {planningProject && planningProject.uiState?.ganttMeasurementCutoff !== 4 && workspace.periods.length === 11 &&
          <button className={button} disabled={!actor.canEdit || !!commandInFlight || localPending || cachedBase || readFailed}
            onClick={() => { try { setError(''); setDistribution(proposeFiscalDistribution(current.current!, planningProject)); }
              catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); } }}>Distribuir saldos propostos</button>}
        {onRegisterScheduleExtension && planningProject?.endDate !== '2027-06-26' &&
          <button className={button} disabled={!actor.canEdit || localPending || !!commandInFlight}
            onClick={() => { try { onRegisterScheduleExtension(); setError(''); }
              catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); } }}>Registrar prazo proposto: 26/06/2027</button>}
        {planningProject?.scheduleExtensionProposal?.status === 'requested' &&
          <span className="text-xs text-amber-800">Dilação solicitada: 120 dias · término operacional proposto em 26/06/2027</span>}
        <button className={button} disabled={!actor.canEdit || !!deletionBlock || !!commandInFlight} title={deletionBlock ?? 'Excluir a última medição'} onClick={() => { setError(''); setLifecycle({ kind: 'delete', id: active }); }}>Excluir medição</button>
        {lastDeleted && <button className={button} disabled={!actor.canEdit || !!commandInFlight} onClick={() => { setError(''); setLifecycle({ kind: 'restore', id: lastDeleted.id }); }}>Restaurar medição excluída</button>}

        <button className={`${button} ml-auto`} disabled={locked || !actor.canReview || !!commandInFlight || fiscalCurrent && !fiscalPending} title={fiscalCurrent && !fiscalPending ? 'Nenhuma alteração desde o último envio à fiscalização' : undefined} onClick={() => { setError(''); setFiscalOpen(true); }}><FileCheck2 className="h-3.5 w-3.5"/>{period?.status === 'in_review' ? 'Reenviar para fiscalização' : 'Enviar para fiscalização'}</button>
        {period?.status === 'in_review' && <button className={button} disabled={locked || !actor.canReview || !!commandInFlight || fiscalPending} title={fiscalPending ? 'Confirme todos os lançamentos desta medição na nuvem antes da aprovação' : undefined} onClick={() => { setError(''); setLifecycle({ kind: 'approve', id: active }); }}>Aprovado pela fiscalização</button>}
      </div>
    </section>
    {pendingAdditives.length > 0 && <section aria-label="Aditivos contratados pendentes" className="rounded border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950">
      <h2 className="font-semibold">Aditivo contratado pendente de incorporação</h2>
      <ul className="mt-2 space-y-2">
        {pendingAdditives.map(({ additive, count }) => <li key={additive.id} className="flex flex-wrap items-center justify-between gap-2">
          <span>{additive.name} · {count} {count === 1 ? 'item a incorporar' : 'itens a incorporar'}</span>
          {actor.canEdit && <button type="button" className={`${button} bg-primary text-primary-foreground`}
            disabled={!!commandInFlight}
            onClick={() => openIncorporation(additive.id)}>
            Incorporar aditivo…
          </button>}
        </li>)}
      </ul>
    </section>}
    <Dialog open={!!incorporation} onOpenChange={open => { if (!open) setIncorporationId(null); }}>
      {incorporation && <DialogContent>
        <DialogTitle>Incorporar aditivo na Medição</DialogTitle>
        <DialogDescription>{incorporation.additive.name} · {incorporation.count} {incorporation.count === 1 ? 'item' : 'itens'}. As medições anteriores ao início da vigência serão preservadas.</DialogDescription>
        <div className="space-y-1.5">
          <label htmlFor="target-period-select" className="text-xs font-semibold">Medição de início da vigência do aditivo</label>
          <select id="target-period-select" value={targetPeriodNumber ?? ''} disabled={!!commandInFlight}
            onChange={event => { setError(''); setTargetPeriodNumber(Number(event.target.value)); }}
            className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm">
            <option value="" disabled>Selecione uma medição</option>
            {workspace.periods.map(p => {
              const blocked = additiveIncorporationPeriodBlock(workspace, p.number);
              return <option key={p.id} value={p.number} disabled={!!blocked}>
                {p.number}ª medição ({fmtDateBR(p.startDate)} a {fmtDateBR(p.endDate)}) — {states[p.status]}{blocked ? ' · Bloqueada' : ''}
              </option>;
            })}
          </select>
          {incorporationBlock && <p className="text-xs text-muted-foreground">{incorporationBlock}</p>}
        </div>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" className={button} onClick={() => setIncorporationId(null)}>Fechar</button>
          <button type="button" className={`${button} bg-primary text-primary-foreground`}
            disabled={!actor.canEdit || !!incorporationBlock || !!commandInFlight}
            onClick={() => { if (targetPeriod) confirmIncorporation(incorporation.additive, targetPeriod); }}>Confirmar incorporação</button>
        </div>
      </DialogContent>}
    </Dialog>
    {error && (isEntryConfirmationNotice(error)
      ? <div className="rounded border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950">{error}</div>
      : <div role="alert" className="rounded border border-red-200 bg-red-50 p-3 text-sm text-red-800">{error}</div>)}
    {additiveExcesses.length > 0 && <div role="alert" className="rounded border border-amber-300 bg-amber-50 p-3 text-xs text-amber-950">
      <strong>Revisão fiscal: {additiveExcesses.length} item(ns) medido(s) acima do quantitativo final do Aditivo.</strong>
      <ul className="mt-1 list-disc pl-5">{additiveExcesses.map(line => <li key={line.service.id}>Item {line.service.item}: {line.accumulated} {line.service.unit} medidos; {line.service.contracted} {line.service.unit} contratados após o Aditivo.</li>)}</ul>
      <p className="mt-1">Os lançamentos anteriores permanecem registrados para conferência fiscal.</p>
    </div>}
    {failedVisible.length > 0 && <div role="status" className="flex flex-wrap gap-2 px-2 py-1 text-[11px] text-red-800">
      {failedVisible.map(([key, failed]) => <div key={key} className="flex flex-wrap items-center gap-1 rounded border border-red-200 bg-red-50 px-2 py-1">
        {failed.requiresReview ? <>
          <span>Item {workspace.services.find(service => service.id === failed.serviceId)?.item ?? 'pendente'} · {failed.message}</span>
          {quantityProposals(failed).map(proposal => {
            const row = current.current && cloudProposalRow(current.current, failed, proposal);
            const label = ['Unidades', 'Quantidade', 'Dimensão C', 'Dimensão D'][quantityFields.indexOf(proposal.field)];
            return <div key={`${proposal.rowId}:${proposal.field}`} className="flex w-full flex-wrap gap-2">
              <span>{label} · local {proposal.value} · nuvem {row?.[proposal.field] ?? '—'}</span>
              <button className="underline" disabled={saving || retryingFailedKey !== null} onClick={() => void resolveQuantityProposal(key, proposal, false)}>Manter valor da nuvem</button>
              <button className="underline" disabled={saving || retryingFailedKey !== null || !actor.canEdit || !row || !!row.sharedRecordId
                || !!row[sourceFields[quantityFields.indexOf(proposal.field)]] || locked}
                onClick={() => void resolveQuantityProposal(key, proposal, true)}>Aplicar proposta local</button>
            </div>;
          })}
        </> : <>
          <button className="underline disabled:no-underline disabled:opacity-60" disabled={saving || retryingFailedKey !== null}
            onClick={() => void retryFailedTask(key)}>Reenviar {workspace.services.find(service => service.id === failed.serviceId)?.item ?? 'tarefa'}</button>
          <span>· {failed.message}</span>
        </>}
      </div>)}
    </div>}
    {lifecycle && <MeasurementLifecycleDialog key={`${lifecycle.kind}:${lifecycle.id}`} selection={lifecycle} workspace={workspace} actor={actor} busy={saving || !!commandInFlight} error={error}
      hasDraft={drafts.some(d => d.measurementId === lifecycle.id)} onClose={() => setLifecycle(null)} onConfirm={(edit, id) => { if (lifecycle.kind === 'approve' && fiscalPending) { setError('Aguarde a confirmação dos lançamentos na nuvem antes da aprovação.'); return; } queueCommand(`${lifecycle.kind}:${id}`, edit, () => {
        setLifecycle(null); setExpanded(null); setClipboard(null);
        selectPeriod(current.current!.periods.some(p => p.id === id) ? id : current.current!.periods.at(-1)!.id);
      }); }}/>}
    {legacyRemaining.length > 0 && <p role="status" className="border border-amber-200 bg-amber-50 px-2 py-1 text-xs text-amber-900">Há registros locais antigos de outras tarefas ({legacyRemaining.join(', ')}). Eles não foram apagados nem enviados automaticamente.</p>}
    {repository.savedLabel === 'Salvo na nuvem' && drafts.length > 0 && <details className="rounded border border-amber-200 bg-amber-50 px-2 py-1 text-xs text-amber-900">
      <summary className="cursor-pointer font-medium">{drafts.length} rascunho(s) local(is) da Medição aguardando conferência</summary>
      <p className="mt-1">Estes dados permanecem neste navegador. Confira cada item antes de alterar ou fechar a página.</p>
      <ul className="mt-1 list-disc pl-5">{drafts.map(draft => {
        const service = workspace.services.find(value => value.id === draft.serviceId);
        const periodNumber = workspace.periods.find(value => value.id === draft.measurementId)?.number;
        return <li key={draftKey(draft.measurementId, draft.serviceId, draft.rowId)}>
          {periodNumber ? `${periodNumber}ª medição · ` : ''}{service ? `${service.item} · ${service.description}` : draft.serviceId === bulletinDraftKey ? `Boletim · ${draft.rowId}` : 'Registro local'}
          <div className="font-normal">Linha {draft.rowId.startsWith('__') ? 'de lançamento' : draft.rowId} · {Object.entries(draft.changes).filter(([, value]) => ['string', 'number', 'boolean'].includes(typeof value)).map(([field, value]) => {
            const saved = draft.serviceId === bulletinDraftKey ? undefined
              : entryFor(current.current ?? workspace, draft.measurementId, draft.serviceId).rows.find(row => row.id === draft.rowId || draft.rowId === '__manual__')?.[field as keyof ReturnType<typeof entryFor>['rows'][number]];
            return <span key={field} className="mr-3">{field}: local {String(value)}{saved !== undefined ? ` · nuvem ${String(saved)}` : ''}</span>;
          })}</div>
          {repository.concurrentEntries && <div className="mt-1 flex gap-3">
            <button className="underline disabled:opacity-50" disabled={!!resolvingDraft || saving} onClick={() => void resolveLocalDraft(draft, 'cloud')}>Manter valor da nuvem</button>
            <button className="underline disabled:opacity-50" disabled={!!resolvingDraft || saving || !actor.canEdit} onClick={() => void resolveLocalDraft(draft, 'local')}>Enviar valor local</button>
          </div>}
        </li>;
      })}</ul>
    </details>}
    {period && <MeasurementBulletin key={active} workspace={workspace} measurementId={active} readOnly={!!locked} drafts={drafts} registerFlush={registerBulletinFlush}
      onDraft={async (field, value) => {
        draftChanges.current.set(draftKey(active, bulletinDraftKey, field), { value });
        writingDrafts.current++;
        try {
          await repository.writeDraft({ projectId: workspace.projectId, measurementId: active, serviceId: bulletinDraftKey, rowId: field, changes: { value } });
          setDrafts(await repository.drafts());
        } catch (e) { setError(`Falha ao preservar rascunho do boletim: ${e instanceof Error ? e.message : String(e)}`); throw e; }
        finally { writingDrafts.current--; }
      }}
      onCommit={async (fields, patch, draftWritten) => {
        if (!current.current) return false;
        try {
          if (!await flushConfirmedEdits()) return false;
          pendingOperation.current = persist(editMeasuredBulletin(current.current, actor, active, patch));
          if (!await pendingOperation.current) return false;
          await draftWritten.catch(() => undefined);
          for (const field of fields) {
            const key = draftKey(active, bulletinDraftKey, field);
            const value = field === 'projectName' || field === 'fiscalAdjustmentCents' ? patch[field] : patch.contract?.[field as keyof NonNullable<typeof patch.contract>];
            if (String(draftChanges.current.get(key)?.value) !== String(value)) continue;
            await repository.clearDraft(active, bulletinDraftKey, field);
            draftChanges.current.delete(key);
          }
          markDraftChange(value => value + 1);
          setDrafts(await repository.drafts()); return true;
        } catch (e) { setError(e instanceof Error ? e.message : String(e)); return false; }
      }}/>
    }
    <details className="rounded border border-border bg-card">
      <summary className="cursor-pointer px-2 py-1 text-xs font-medium">Filtros{(search || chapterFilter !== 'all') && <span className="ml-2 font-normal text-muted-foreground">Ativos{search ? ` · ${search}` : ''}{chapterFilter !== 'all' ? ` · ${chapters.find(c => c.id === chapterFilter)?.name}` : ''}</span>}</summary>
      <MeasurementFilters chapters={chapters} numbering={numbering} isSnapshotMode={false} datesReadOnly effStart={period?.startDate ?? ''} effEnd={period?.endDate ?? ''} setStartDate={() => undefined} setEndDate={() => undefined} chapterFilter={chapterFilter} setChapterFilter={setChapterFilter} search={search} setSearch={setSearch}/>
    </details>
  </>;
  return <main className="measurement-workspace min-w-0 text-foreground" onClickCapture={event => {
    const target = event.target as HTMLElement;
    // Switching tasks is immediate. Pending cell writes remain in the queue.
    if (!event.currentTarget.contains(target) || target.closest('[data-quantity-cell], [data-quantity-detail], .measurement-split-handle')) return;
    if (expanded?.mode === 'quantity') selectDetailAfterLocalSave(null);
  }}>
    <MeasurementTable beforeSheet={pageHeader} filteredRows={presentation.rows} groupTree={presentation.groupTree} totals={presentation.totals} collapsed={collapsed} onToggleCollapsed={toggleCollapsed} isLocked={!!quantityLocked} isSnapshotMode={false} showForecast={false} detailPlacement="split" rowRevisionByTaskId={entryByTaskId} interactionVersion={active}
      summary={<section aria-label="Resumo financeiro da medição completa" className="measurement-financial-summary">
        <MeasurementTotals totals={summaryTotals} effBdi={summaryBdi}/>
        <MeasurementSummaryCards totals={summaryTotals} forecastTotal={forecast?.value ?? null}/>
      </section>}
      selectedDetail={expanded} onSelectDetail={selectDetailAfterLocalSave}
      renderAnalytic={row => {
        const service = lineByTaskId.get(row.taskId)!.service;
        const project = analyticProject ?? incorporationBackup?.project;
        const composition = project ? resolveAnalyticComposition(project, { taskId: service.sourceTaskId ?? service.id, baseBudgetItemId: service.sourceBudgetId, item: service.item, code: service.code, bank: service.bank, description: service.description }).composition : undefined;
        return <AnalyticView compact composition={composition} bdi={service.bdi}/>;
      }}
       renderQuantity={row => { const l = lineByTaskId.get(row.taskId)!; const s = l.service, e = entryByTaskId.get(s.id) ?? entryFor(workspace, active, s.id); return <QuantityEntryInput key={`${active}-${s.id}`} storedValue={l.qty} displayPrecision={2} aria-label={`Quantidade de ${s.description}`} className="no-spinner h-6 w-full min-w-0 rounded border border-transparent bg-transparent px-1 text-right text-[11px] tabular-nums hover:border-primary/30 focus:border-primary disabled:bg-transparent" type="number" inputMode="decimal" min="0" step="any" title={`Clique para abrir o detalhe da ${period!.number}ª medição`} aria-expanded={expanded?.taskId === s.id && expanded.mode === 'quantity'} onClick={() => selectDetailAfterLocalSave({ taskId: s.id, mode: 'quantity' })} readOnly={quantityLocked || !!period?.bulletin?.itemGlosas?.[s.id] || e.rows.length > 1 || e.rows.some(r => r.origin?.kind !== 'manual' || sourceFields.some(f => r[f]) || r.sharedRecordId || r.measuredQuantity || r.dimensionC || r.dimensionD)} onChange={event => saveDraft(active, s.id, '__manual__', { multiplier: event.target.value })} onKeyDown={event => { if (['ArrowUp', 'ArrowDown'].includes(event.key)) event.preventDefault(); if (event.key === 'Enter') event.currentTarget.blur(); }} onWheel={event => event.currentTarget.blur()} onBlur={event => {
            const value = Number(event.currentTarget.value.replace(',', '.')); if (value === l.qty) { if (!busy.current && !recovery && !detailQueue.current.length) clearDraft(active, s.id, '__manual__', undefined, operationalCloud); return; }
            if (!Number.isFinite(value) || value < 0) { event.currentTarget.value = String(l.qty); return; }
            const newRow = newMeasuredRow(); if (!bufferDetail(s.id, w => { const row = entryFor(w, active, s.id).rows[0] ?? newRow; return editMeasuredRow(w, actor, active, s.id, { ...newMeasuredRow(row.id), comment: row.comment || 'Quantidade informada', origin: row.origin ?? { kind: 'manual' }, quantityDecimals: row.quantityDecimals, multiplier: value }); }, clearCommittedDraft(active, s.id, '__manual__'), '__manual__')) event.currentTarget.value = String(l.qty);
          }}/>; }}
       renderDetail={row => { const l = lineByTaskId.get(row.taskId)!; const s = l.service, e = entryByTaskId.get(s.id) ?? entryFor(workspace, active, s.id); return <ProductionQuantityDetails key={`${active}-${s.id}`} heading={`Detalhe de quantitativos · ${period!.number}ª medição`} rows={e.rows} unit={s.unit} dailyQuantity={l.qty} applied readOnly={quantityLocked} periodMode keyboardNavigation referenceLabel="Serviços / medições" canOpenPlan onApply={() => undefined}
            onDraftChange={(rid, changes) => saveDraft(active, s.id, rid, changes)}
            onCreate={changes => { const fresh = newMeasuredRow(); const row = { ...fresh, ...changes, id: fresh.id }; saveDraft(active, s.id, '__new__', { ...changes, createdRowId: fresh.id }); return bufferDetail(s.id, w => editMeasuredRow(w, actor, active, s.id, row), clearCommittedDraft(active, s.id, '__new__'), '__new__') ? row.id : null; }}
            onEdit={(id, changes) => bufferDetail(s.id, w => { const row = entryFor(w, active, s.id).rows.find(r => r.id === id); if (!row) throw new Error('Linha não encontrada.'); return editMeasuredRow(w, actor, active, s.id, { ...row, ...changes }); }, clearCommittedDraft(active, s.id, id), id)}
            onDelete={id => repository.savedLabel === 'Salvo na nuvem'
              ? flushBufferedDetail() && applyDetail(w => deleteMeasuredRow(w, actor, active, s.id, id))
              : apply(w => deleteMeasuredRow(w, actor, active, s.id, id))}
            onOpenPlan={(rowId, field) => { void (async () => {
              const request = ++captureOpenRequest.current;
              if (!flushBufferedDetail() || !resumeFailedTaskEdit(s.id)) return;
              try { await Promise.all(detailQueue.current.map(operation => operation.durable)); }
              catch { setError('A linha ainda não foi guardada neste navegador. Confira o salvamento antes de abrir a planta.'); return; }
              if (request !== captureOpenRequest.current) return;
              let visible = detailPreview.current ?? current.current;
              // The creation of a new row may fail while we await its local
              // stage. Recover that task before opening the drawing on its ID.
              if (!visible || !entryFor(visible, active, s.id).rows.some(r => r.id === rowId)) {
                if (failedTaskEdits.current.has(`${active}:${s.id}`) && resumeFailedTaskEdit(s.id))
                  visible = detailPreview.current ?? current.current;
              }
              if (!visible || !entryFor(visible, active, s.id).rows.some(r => r.id === rowId)) { setError('A linha não está disponível. Confira o detalhe antes de abrir a planta.'); return; }
              const d = { measurementId: active, serviceId: s.id, rowId, field }; latestCaptureDraft.current = captureDraftFor(d) ?? null; destinationRef.current = d; setDestination(d);
            })(); }}
            clipboard={clipboard} onCopy={(mode, row) => setClipboard({ mode, projectId: workspace.projectId, unit: s.unit, source: { measurementId: active, serviceId: s.id, rowId: row.id }, snapshot: structuredClone(row) })} onPaste={() => clipboard && (repository.savedLabel === 'Salvo na nuvem'
              ? bufferDetail(s.id, w => pasteMeasuredRow(w, actor, active, s.id, clipboard), () => { if (clipboard.mode === 'cut') setClipboard(null); })
              : apply(w => pasteMeasuredRow(w, actor, active, s.id, clipboard), () => { if (clipboard.mode === 'cut') setClipboard(null); }))}
            sharedTaskNames={record => workspace.entries.filter(e => e.rows.some(r => r.sharedRecordId === record)).map(e => `${workspace.periods.find(p => p.id === e.measurementId)?.number}ª medição · ${workspace.services.find(s => s.id === e.serviceId)?.description}`)}/>; }}/>
     <Dialog open={!!destination} onOpenChange={open => { if (!open) void closeCapture(); }}><DialogContent className="max-w-[98vw] max-h-[97vh] overflow-auto p-3 data-[state=closed]:hidden"><div className="flex items-center justify-between gap-3 pr-8"><DialogTitle className="text-sm">{period?.number}ª medição · {targetService?.description}</DialogTitle><button className={`${button} shrink-0`} onClick={() => void closeCapture()}>Fechar página</button></div><DialogDescription className="text-xs">{workspace.projectName} · {targetService?.path} · Linha {rowIndex + 1}, coluna {destination ? { multiplier: 'A', measuredQuantity: 'B', dimensionC: 'C', dimensionD: 'D' }[destination.field] : ''}. Concluir preenche a célula e envia a captura com a quantidade. Um traçado não concluído será descartado ao fechar.</DialogDescription>
      {destination && targetService && <Suspense fallback={<p>Carregando visualizador…</p>}><PlanTakeoff storageKey={`measurement:${workspace.projectId}`} repository={planRepository} initialDraft={captureDraftFor(destination)} onDraftChange={saveCaptureDraft} readOnly={!actor.canEdit || !!period && isPeriodLocked(period)} embedded deferredCloudConfirmation externalSaveStatus={status} chapterId={targetService.chapterId} measureContext={{ projectId: workspace.projectId, measurementId: destination.measurementId, serviceId: destination.serviceId }} destinationColumn={{ multiplier: 'A', measuredQuantity: 'B', dimensionC: 'C', dimensionD: 'D' }[destination.field]} linkedMeasureIds={marks} executedMeasureIds={marks}
        onUseMeasure={capture} onUpdateMeasure={capture} onDeleteMeasure={(p, m, next) => capture(p, m, 0, next, true)}
        onRestoreMeasure={workspace.operational ? undefined : async (_p, m) => { const w = current.current; if (!w) return false; const a = [...w.audit].reverse().find(a => a.before.some(e => e.rows.some(r => sourceFields.some(f => r[f]?.measureId === m.id))) && a.action === 'Apagar captura'); if (!a) return false; try { return await persist(undoMeasuredOperation(w, actor, a.id)); } catch (e) { setError(String(e)); return false; } }}
        onRecalibrate={async (_p, page, _scale, next) => { const w = current.current, target = destinationRef.current; if (!w || !next || !target) return false; try {
          let updated = w; for (const mark of next.measures.filter(m => m.page === page && m.kind !== 'count')) updated = captureMeasurement(updated, actor, target, next, mark);
          const candidate = transactMeasurement(w, actor, 'Recalibrar planta', draft => { draft.entries = updated.entries; draft.plans = draft.plans.map(p => p.id === next.id ? next : p); });
          return await persist(candidate);
        } catch (e) { setError(String(e)); return false; } }}/></Suspense>}
      {error && <p role="alert" className="text-xs text-red-700">{error}</p>}
    </DialogContent></Dialog>
     <Dialog open={fiscalOpen} onOpenChange={setFiscalOpen}><DialogContent>
      <DialogTitle>{fiscalErrors.length ? 'Não é possível enviar para fiscalização' : fiscalWarnings.length ? 'Esta medição possui avisos antes do envio' : `${period?.status === 'in_review' ? 'Reenviar' : 'Enviar'} ${period?.number}ª medição para fiscalização?`}</DialogTitle>
      <DialogDescription>Período {period && `${fmtDateBR(period.startDate)} a ${fmtDateBR(period.endDate)}`}. Os quantitativos poderão ser corrigidos durante a análise; somente a aprovação fiscal bloqueará a medição.</DialogDescription>
      {fiscalErrors.length > 0 && <div role="alert" className="rounded border border-red-200 bg-red-50 p-2 text-xs text-red-800"><strong>Erros bloqueantes ({fiscalErrors.length}):</strong><ul className="mt-1 list-disc pl-5">{fiscalErrors.map(issue => <li key={issue.code}>{issue.message}</li>)}</ul></div>}
      {fiscalWarnings.length > 0 && <div className="rounded border border-amber-200 bg-amber-50 p-2 text-xs text-amber-900"><strong>Avisos ({fiscalWarnings.length}):</strong><ul className="mt-1 list-disc pl-5">{fiscalWarnings.map(issue => <li key={issue.code}>{issue.message}</li>)}</ul>{!fiscalErrors.length && <p className="mt-2">Ao confirmar, você envia a medição mesmo com estes avisos.</p>}</div>}
       <div className="flex justify-end gap-2"><button className={button} onClick={() => setFiscalOpen(false)}>{commandInFlight ? 'Fechar janela (gravação continua)' : 'Cancelar'}</button><button className={button} disabled={!!commandInFlight || !period || fiscalCurrent && !hasFiscalDrafts && !recovery && !fiscalPending || fiscalErrors.length > 0 && !fiscalPending} onClick={() => { const commandKey = `fiscal:${active}`; if (!beginCommand(commandKey)) return; void (async () => { let queued = false; try {
        if (!await flushConfirmedEdits() || !current.current) return;
        if (repository.savedLabel === 'Salvo na nuvem') {
          for (const [key, failed] of [...failedTaskEdits.current]) if (failed.measurementId === active) await retryFailedTask(key);
          if ([...failedTaskEdits.current.values()].some(failed => failed.measurementId === active)) {
            setError('Uma ou mais tarefas desta medição não foram confirmadas na nuvem. Confira a tarefa indicada e tente novamente.'); return;
          }
        }
        const remaining = await repository.drafts(); setDrafts(remaining);
        if (remaining.some(d => d.measurementId === active && !(d.serviceId === bulletinDraftKey && d.rowId === 'number')) || hasPendingFiscalDraft(active)) {
          setError('Finalize o campo em edição antes de enviar; nenhum quantitativo será omitido.'); return;
        }
        const issues = fiscalReviewIssuesForWorkspace(current.current, active);
        if (issues.some(issue => issue.level === 'error')) { setError(issues.filter(issue => issue.level === 'error').map(issue => issue.message).join(' ')); return; }
        if (fiscalSubmissionCurrent(current.current, active)) { setError('Esta medição já foi enviada sem novas alterações.'); return; }
         queued = queueCommand(commandKey, w => freezeMeasuredPeriod(w, actor, active), () => setFiscalOpen(false), true);
       } finally { if (!queued) finishCommand(commandKey); } })().catch(cause => setError(cause instanceof Error ? cause.message : String(cause))); }}>Confirmar envio</button></div>
      {error && <p role="alert" className="text-red-700">{error}</p>}
    </DialogContent></Dialog>
     <Dialog open={periodOpen} onOpenChange={setPeriodOpen}><DialogContent><DialogTitle>Nova medição</DialogTitle><DialogDescription>O próximo período começa no dia seguinte ao encerramento anterior e inclui 30 dias corridos.</DialogDescription>{nextPeriod ? <div className="rounded border bg-slate-50 p-3 text-sm"><strong>{nextPeriod.number}ª medição</strong><p>{fmtDateBR(nextPeriod.startDate)} a {fmtDateBR(nextPeriod.endDate)}</p></div> : <p>Configure a primeira medição antes de criar a próxima.</p>}<div className="flex justify-end gap-2"><button className={button} onClick={() => setPeriodOpen(false)}>{commandInFlight ? 'Fechar janela (gravação continua)' : 'Cancelar'}</button><button className={button} disabled={!actor.canEdit || !nextPeriod || !!commandInFlight} onClick={() => queueCommand('period:create', w => addMeasuredPeriod(w, actor), () => { setPeriodOpen(false); selectPeriod(current.current!.periods.at(-1)!.id); setExpanded(null); })}>Criar medição</button></div>{error && <p role="alert" className="text-red-700">{error}</p>}</DialogContent></Dialog>
     <Dialog open={fiscalSplitOpen} onOpenChange={setFiscalSplitOpen}><DialogContent><DialogTitle>Fechamento fiscal de dezembro</DialogTitle>
       <DialogDescription>4ª medição: 29/11 a 14/12/2026. Nova 5ª: 15 a 28/12/2026. As atuais 5ª a 10ª serão renumeradas como 6ª a 11ª, mantendo datas, lançamentos e vínculos. A 11ª termina em 26/06/2027.</DialogDescription>
       <div className="flex justify-end gap-2"><button className={button} onClick={() => setFiscalSplitOpen(false)}>Cancelar</button>
         <button className={button} disabled={!actor.canEdit || !!commandInFlight || localPending || cachedBase || readFailed}
           onClick={() => queueCommand('period:fiscal-split', w => splitDecemberMeasurement(w, actor, undefined, undefined, planningProject ?? undefined), () => setFiscalSplitOpen(false))}>Confirmar ajuste</button></div>
       {error && <p role="alert" className="text-red-700">{error}</p>}
     </DialogContent></Dialog>
     <Dialog open={datedOpen} onOpenChange={setDatedOpen}><DialogContent className="max-w-3xl">
       <DialogTitle>Programação por competência</DialogTitle>
       <DialogDescription>As parcelas são lançadas nos rascunhos conforme as datas de cada medição. As quatro primeiras medições servem de base.</DialogDescription>
       <label className="text-sm">Arquivo de programação
         <input type="file" accept=".json,application/json" className="mt-1 block w-full" disabled={!!commandInFlight}
           onChange={event => {
             const file = event.target.files?.[0];
             if (!file) return;
             void file.text().then(text => {
               setDatedInput(text);
               setDatedPreview(null);
               setError('');
             }).catch(() => setError('Não foi possível abrir o arquivo de programação.'));
           }} />
       </label>
       <label className="text-sm">Programação em JSON
         <textarea className="mt-1 block min-h-20 w-full rounded border p-2" value={datedInput} disabled={!!commandInFlight}
           onChange={event => { setDatedInput(event.target.value); setDatedPreview(null); }} />
       </label>
       {!datedPreview && <button className={button} disabled={!datedInput.trim() || !!commandInFlight} onClick={() => {
         try { setError(''); setDatedPreview(previewDatedMeasurementDistribution(JSON.parse(datedInput), current.current!)); }
         catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
       }}>Conferir parcelas</button>}
       {datedPreview && <>
         <p className="text-sm" role="status">{datedPreview.rows.length} itens · {datedPreview.changes} parcelas a ajustar.</p>
         <div className="max-h-60 overflow-auto text-xs"><table className="w-full"><thead><tr><th>EAP</th><th>Saldo</th><th>Competências a ajustar</th></tr></thead>
           <tbody>{datedPreview.rows.filter(row => row.changes.length).map(row => <tr key={row.eap} className="border-t">
             <td>{row.eap}</td><td>{row.balance}</td><td>{row.changes.map(change => `${change.period}ª (${change.planned})`).join(' · ')}</td>
           </tr>)}</tbody></table></div>
         <button className={button} disabled={!datedPreview.changes || !actor.canEdit || !!commandInFlight || localPending || cachedBase || readFailed}
           onClick={() => {
             const input: unknown = JSON.parse(datedInput);
             queueCommand('period:distribution', w => applyDatedMeasurementDistribution(w, actor, input, datedPreview), () => {
               setDatedPreview(previewDatedMeasurementDistribution(input, current.current!));
             });
           }}>Aplicar próximo lote</button>
       </>}
       {error && <p role="alert" className="text-red-700">{error}</p>}
     </DialogContent></Dialog>
     <Dialog open={!!distribution} onOpenChange={open => { if (!open) setDistribution(null); }}><DialogContent className="max-w-3xl"><DialogTitle>Distribuição dos saldos por medição</DialogTitle>
       <DialogDescription>Metas por item: 10% do saldo após a 3ª medição na 4ª e na 5ª; restante da infraestrutura e demais serviços nas 6ª–8ª. O saldo de sinalização e extintores vai para a 11ª. Estes lançamentos permanecem em rascunho e exigem conferência da execução antes do envio fiscal.</DialogDescription>
       {distribution && <><p className="text-sm">{distribution.rows.length} itens · {distribution.changes} parcelas a ajustar. Cada lote confirma até 8 itens na nuvem.</p>
         <div className="max-h-64 overflow-auto text-xs"><table className="w-full"><thead><tr><th className="text-left">EAP</th><th className="text-left">Prédio</th><th className="text-right">Saldo</th><th className="text-right">4ª</th><th className="text-right">5ª</th><th className="text-right">6ª</th><th className="text-right">7ª</th><th className="text-right">8ª</th><th className="text-right">11ª</th></tr></thead><tbody>{distribution.rows.map(row => <tr key={row.serviceId} className="border-t"><td>{row.item}</td><td>{row.building}</td><td className="text-right">{row.baseBalance}</td>{[4,5,6,7,8,11].map(number => <td key={number} className="text-right">{row.targets[number] || '—'}</td>)}</tr>)}</tbody></table></div>
         {!!distribution.warnings.length && <div role="alert" className="max-h-28 overflow-auto rounded border border-amber-300 bg-amber-50 p-2 text-xs">{distribution.warnings.map(warning => <p key={warning}>{warning}</p>)}</div>}
         <div className="flex justify-end gap-2"><button className={button} onClick={() => setDistribution(null)}>Cancelar</button>
           <button className={button} disabled={!actor.canEdit || !!commandInFlight || localPending || cachedBase || readFailed || !distribution.changes}
             onClick={() => queueCommand('period:distribution', w => applyFiscalDistribution(w, actor, planningProject!, distribution, 8), () => {
               const refreshed = proposeFiscalDistribution(current.current!, planningProject!);
               setDistribution(refreshed.changes ? refreshed : null);
             })}>Aplicar próximo lote</button></div></>}
       {error && <p role="alert" className="text-red-700">{error}</p>}
     </DialogContent></Dialog>

  </main>;
}
