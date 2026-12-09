import { Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import type { Project, WarehouseAuditActor } from '@/types/project';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { LayoutDashboard, Boxes, ArrowLeftRight, ClipboardList, HardHat, ListChecks, Warehouse as WarehouseIcon, ReceiptText, ClipboardCheck, HardDriveDownload } from 'lucide-react';
import { ensureWarehouse, normalizeWarehouseReceiverName } from '@/lib/warehouse';
import { readWarehouseProjectState } from '@/lib/warehouseProjectState';
import { lazyWithReload } from '@/lib/lazyWithReload';
import type { WarehousePanelPlanning } from './WarehousePanel';
import { useWarehouseCustodySummary } from '@/hooks/useWarehouseCustodySummary';
import { scheduleIdlePreload } from '@/lib/idlePreload';
import './warehouse-visual.css';
import type { WarehouseCloudCommitResult, WarehouseCloudOperation } from '@/lib/warehouseCloudCommit';
import type { WarehouseScopedDomain } from '@/lib/warehouseScopedCommit';
import { toast } from 'sonner';
import {
  readWarehouseTab,
  warehouseTabStorageKey,
  type WarehouseTab,
} from '@/lib/projectDataScope';

const loadWarehousePanel = () => import('./WarehousePanel');
const loadWarehouseStockTab = () => import('./WarehouseStockTab');
const loadWarehouseMovementsTab = () => import('./WarehouseMovementsTab');
const loadWarehouseRequisitionsTab = () => import('./WarehouseRequisitionsTab');
const loadWarehouseEquipmentsTab = () => import('./WarehouseEquipmentsTab');
const loadWarehouseInventoryTab = () => import('./WarehouseInventoryTab');
const loadWarehouseFiscalNotesTab = () => import('./WarehouseFiscalNotesTab');
const loadWarehouseBudgetMaterialsTab = () => import('./WarehouseBudgetMaterialsTab');
const loadWarehouseWithdrawnMaterialsTab = () => import('./WarehouseWithdrawnMaterialsTab');
const loadWarehouseAttachmentMaintenanceTab = () => import('./WarehouseAttachmentMaintenanceTab');

const WarehousePanel = lazyWithReload(loadWarehousePanel);
const WarehouseStockTab = lazyWithReload(loadWarehouseStockTab);
const WarehouseMovementsTab = lazyWithReload(loadWarehouseMovementsTab);
const WarehouseRequisitionsTab = lazyWithReload(loadWarehouseRequisitionsTab);
const WarehouseEquipmentsTab = lazyWithReload(loadWarehouseEquipmentsTab);
const WarehouseInventoryTab = lazyWithReload(loadWarehouseInventoryTab);
const WarehouseFiscalNotesTab = lazyWithReload(loadWarehouseFiscalNotesTab);
const WarehouseBudgetMaterialsTab = lazyWithReload(loadWarehouseBudgetMaterialsTab);
const WarehouseWithdrawnMaterialsTab = lazyWithReload(loadWarehouseWithdrawnMaterialsTab);
const WarehouseAttachmentMaintenanceTab = lazyWithReload(loadWarehouseAttachmentMaintenanceTab);

function WarehouseAreaFallback() {
  return <div className="flex min-h-32 items-center justify-center rounded-xl border bg-card p-6 text-sm font-medium text-muted-foreground" role="status" aria-live="polite">Carregando área do Almoxarifado...</div>;
}

const WAREHOUSE_TABS = [
  { value: 'painel', label: 'Painel', icon: LayoutDashboard },
  { value: 'notas', label: 'Entrada', icon: ReceiptText },
  { value: 'requisicoes', label: 'Retiradas e devoluções', icon: ClipboardList },
  { value: 'materiais-retirados', label: 'Materiais retirados', icon: ClipboardList },
  { value: 'materiais-orcamento', label: 'Materiais do orçamento', icon: ClipboardCheck },
  { value: 'estoque', label: 'Materiais', icon: Boxes },
  { value: 'equipamentos', label: 'Equipamentos', icon: HardHat },
  { value: 'movimentos', label: 'Movimentações', icon: ArrowLeftRight },
  { value: 'inventario', label: 'Inventário', icon: ListChecks },
] as const;

const NEXT_WAREHOUSE_TAB_PRELOAD: Record<WarehouseTab, () => Promise<unknown>> = {
  painel: loadWarehouseRequisitionsTab,
  notas: loadWarehouseStockTab,
  requisicoes: loadWarehouseWithdrawnMaterialsTab,
  'materiais-retirados': loadWarehouseRequisitionsTab,
  'materiais-orcamento': loadWarehouseStockTab,
  estoque: loadWarehouseFiscalNotesTab,
  equipamentos: loadWarehouseInventoryTab,
  movimentos: loadWarehouseInventoryTab,
  inventario: loadWarehouseMovementsTab,
  manutencao: loadWarehouseAttachmentMaintenanceTab,
};

interface Props {
  project: Project;
  onProjectChange: (next: Project) => void;
  onCommitProject?: (next: Project) => Promise<void>;
  onCloudWarehouseOperationConfirmed?: (confirmation: WarehouseCloudCommitResult) => void | Promise<void>;
  onPrepareCloudWarehouseOperation?: () => void | Promise<void>;
  onCommitCloudWarehouseOperation?: (
    before: Project,
    after: Project,
    operation: WarehouseCloudOperation,
  ) => Promise<WarehouseCloudCommitResult>;
  onRunCriticalCloudWarehouseOperation?: <T>(operation: () => Promise<T>) => Promise<T>;
  onCommitWarehouseScoped?: (next: Project, domain: WarehouseScopedDomain, expectedBase?: Project) => Promise<Project>;
  canManageFiscalNotes?: boolean;
  canReviewFiscalCosts?: boolean;
  canViewPanel?: boolean;
  canApproveInventory?: boolean;
  canArchiveWarehouseRecords?: boolean;
  canEditPostedWarehouseRecords?: boolean;
  canCorrectDeliveredRequisitions?: boolean;
  canSupplementRequisitions?: boolean;
  canCancelDeliveredRequisitions?: boolean;
  canDeleteWarehouseRecords?: boolean;
  canManageEquipmentGroups?: boolean;
  canOptimizeStorage?: boolean;
  onCommitAttachmentMigration?: (before: Project, after: Project) => Promise<Project>;
  storageMaintenanceOrganizationId?: string;
  auditActor?: WarehouseAuditActor;
  activeTab?: WarehouseTab;
  onActiveTabChange?: (tab: WarehouseTab) => void;
  isTabDataReady?: boolean;
  panelPlanning?: WarehousePanelPlanning;
}

export default function Warehouse({ project, onProjectChange, onCommitProject, onCloudWarehouseOperationConfirmed, onPrepareCloudWarehouseOperation, onCommitCloudWarehouseOperation, onRunCriticalCloudWarehouseOperation, onCommitWarehouseScoped, onCommitAttachmentMigration, storageMaintenanceOrganizationId, canManageFiscalNotes = true, canReviewFiscalCosts = true, canViewPanel = true, canApproveInventory = true, canArchiveWarehouseRecords = true, canEditPostedWarehouseRecords = false, canCorrectDeliveredRequisitions = false, canSupplementRequisitions = false, canCancelDeliveredRequisitions = false, canDeleteWarehouseRecords = false, canManageEquipmentGroups = true, canOptimizeStorage = false, auditActor, activeTab, onActiveTabChange, isTabDataReady = true, panelPlanning }: Props) {
  const [internalTab, setInternalTab] = useState<WarehouseTab>(() => readWarehouseTab(project.id, canViewPanel, canOptimizeStorage));
  const [focusedRequisitionId, setFocusedRequisitionId] = useState<string | null>(null);
  const [receiverName, setReceiverName] = useState('');
  const [savingReceiver, setSavingReceiver] = useState(false);
  const tab = activeTab ?? internalTab;
  const custodySummary = useWarehouseCustodySummary(project.id, panelPlanning?.warehouseVersion,
    tab === 'painel' && !!panelPlanning && isTabDataReady);
  const setTab = useCallback((next: WarehouseTab) => {
    setInternalTab(next);
    onActiveTabChange?.(next);
  }, [onActiveTabChange]);
  const openRequisition = useCallback((requisitionId: string) => {
    setFocusedRequisitionId(requisitionId);
    setTab('requisicoes');
  }, [setTab]);
  const handleOpenRequisitionHandled = useCallback(() => setFocusedRequisitionId(null), []);
  const ensured = useMemo(() => ensureWarehouse(project), [project]);
  const registerReceiver = async () => {
    const name = normalizeWarehouseReceiverName(receiverName);
    if (!name) return;
    if (!onCommitWarehouseScoped) {
      toast.error('A transação segura do Almoxarifado não está disponível. Nada foi gravado.');
      return;
    }
    setSavingReceiver(true);
    try {
      const remote = await readWarehouseProjectState(project);
      if (!remote) throw new Error('O cadastro próprio do Almoxarifado ainda não está disponível na nuvem.');
      const explicitReceivers = remote.warehouse.receivers ?? [];
      if (explicitReceivers.some(receiver => receiver.name === name)) {
        toast.info('Este recebedor já está confirmado no cadastro da nuvem.');
        setReceiverName('');
        return;
      }
      const base: Project = { ...project, warehouse: { ...project.warehouse!, receivers: explicitReceivers } };
      await onCommitWarehouseScoped({ ...base, warehouse: {
        ...base.warehouse!, receivers: [...explicitReceivers, { name }],
      } }, 'catalog', base);
      setReceiverName('');
      toast.success(`Recebedor ${name} confirmado na nuvem.`);
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setSavingReceiver(false);
    }
  };
  useEffect(() => {
    if (!canViewPanel && tab === 'painel') setTab('notas');
  }, [canViewPanel, setTab, tab]);
  useEffect(() => {
    if (!canOptimizeStorage && tab === 'manutencao') setTab(canViewPanel ? 'painel' : 'notas');
  }, [canOptimizeStorage, canViewPanel, setTab, tab]);
  useEffect(() => {
    try {
      window.sessionStorage.setItem(warehouseTabStorageKey(project.id), tab);
    } catch {
      // A navegação continua funcional quando o armazenamento da sessão não está disponível.
    }
  }, [project.id, tab]);
  useEffect(() => scheduleIdlePreload(NEXT_WAREHOUSE_TAB_PRELOAD[tab]), [tab]);
  const regularTabs = canViewPanel
    ? WAREHOUSE_TABS
    : WAREHOUSE_TABS.filter(item => item.value !== 'painel');
  const visibleTabs = canOptimizeStorage
    ? [...regularTabs, { value: 'manutencao' as const, label: 'Manutenção', icon: HardDriveDownload }]
    : regularTabs;
  const commitChildChange = useCallback((next: Project, domain: WarehouseScopedDomain) => {
    if (!onCommitWarehouseScoped) {
      toast.error('A transação segura do Almoxarifado ainda não está disponível. Nada foi gravado.');
      return;
    }
    void onCommitWarehouseScoped(next, domain).catch(error => toast.error((error as Error).message));
  }, [onCommitWarehouseScoped]);
  const commitReceiptChildChange = useCallback(
    (next: Project) => commitChildChange(next, 'receipt'),
    [commitChildChange],
  );
  const commitEquipmentChildChange = useCallback(
    (next: Project) => commitChildChange(next, 'catalog'),
    [commitChildChange],
  );

  return (
    <div className="warehouse-ui space-y-4 p-3 pb-[calc(1rem+env(safe-area-inset-bottom))] sm:p-4">
      <div className="flex flex-wrap items-start gap-3 rounded-xl border border-primary/15 bg-gradient-to-r from-primary/10 via-card to-card p-4 shadow-sm">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <WarehouseIcon className="mt-0.5 h-5 w-5 shrink-0 text-primary" />
          <div className="min-w-0">
          <h2 className="text-xl font-extrabold sm:text-2xl">Estoque e Almoxarifado</h2>
          <p className="mt-1 text-sm font-medium text-muted-foreground">Escolha uma área para consultar ou registrar uma operação.</p>
          </div>
        </div>
      </div>

      <form className="flex flex-wrap items-end gap-2 rounded-lg border bg-card p-3" onSubmit={event => { event.preventDefault(); void registerReceiver(); }}>
        <label className="min-w-48 flex-1 text-xs font-semibold">Cadastrar recebedor
          <input aria-label="Nome do recebedor" className="mt-1 min-h-10 w-full rounded border bg-background px-3 text-sm" value={receiverName} onChange={event => setReceiverName(event.target.value)} maxLength={120} />
        </label>
        <button type="submit" className="min-h-10 rounded bg-primary px-4 text-sm font-semibold text-primary-foreground disabled:opacity-50" disabled={!receiverName.trim() || savingReceiver || !isTabDataReady}>{savingReceiver ? 'Salvando...' : 'Cadastrar'}</button>
      </form>

      <Tabs value={tab} onValueChange={value => setTab(value as WarehouseTab)} className="w-full">
        <div className="lg:hidden">
          <label htmlFor="warehouse-mobile-tab" className="mb-1.5 block text-xs font-semibold text-muted-foreground">Área do almoxarifado</label>
          <select
            id="warehouse-mobile-tab"
            className="min-h-12 w-full rounded-lg border-2 border-primary/30 bg-card px-3 text-base font-semibold shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            value={tab}
            onChange={event => setTab(event.target.value as WarehouseTab)}
          >
            {visibleTabs.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}
          </select>
        </div>
        <TabsList className="hidden h-auto min-h-12 w-full justify-start overflow-x-auto rounded-xl border bg-muted/70 p-1.5 shadow-sm lg:flex">
          {visibleTabs.map(({ value, label, icon: Icon }) => (
            <TabsTrigger key={value} value={value} className="min-h-11 rounded-lg px-3 text-xs font-bold data-[state=active]:bg-primary data-[state=active]:text-primary-foreground">
              <Icon className="mr-1 h-3.5 w-3.5" /> {label}
            </TabsTrigger>
          ))}
        </TabsList>

        {isTabDataReady ? (
          <Suspense fallback={<WarehouseAreaFallback />}>
            {canViewPanel && (
              <TabsContent value="painel" className="mt-3">
                <WarehousePanel project={ensured} onProjectChange={onProjectChange} onCommitWarehouseScoped={onCommitWarehouseScoped} auditActor={auditActor} planning={panelPlanning} custody={panelPlanning ? custodySummary : undefined} />
              </TabsContent>
            )}
            <TabsContent value="notas" className="mt-3">
              <WarehouseFiscalNotesTab
                project={ensured}
                onProjectChange={commitReceiptChildChange}
                onCommitProject={onCommitProject}
                onCommitWarehouseScoped={onCommitWarehouseScoped}
                canManage={canManageFiscalNotes}
                canReviewCosts={canReviewFiscalCosts}
                canEditPosted={canEditPostedWarehouseRecords}
                canDelete={canDeleteWarehouseRecords}
                canReviewPackagingConversions={canEditPostedWarehouseRecords}
                auditActor={auditActor}
              />
            </TabsContent>
            <TabsContent value="requisicoes" className="mt-3">
              <WarehouseRequisitionsTab project={ensured} onProjectChange={onProjectChange} onCloudOperationConfirmed={onCloudWarehouseOperationConfirmed} onPrepareCloudOperation={onPrepareCloudWarehouseOperation} onCommitCloudOperation={onCommitCloudWarehouseOperation} onRunCriticalCloudOperation={onRunCriticalCloudWarehouseOperation} onCommitWarehouseScoped={onCommitWarehouseScoped} auditActor={auditActor} canDelete={canDeleteWarehouseRecords} canEdit={canCorrectDeliveredRequisitions} canSupplement={canSupplementRequisitions} canCancel={canCancelDeliveredRequisitions} openRequisitionId={focusedRequisitionId} onOpenRequisitionHandled={handleOpenRequisitionHandled} />
            </TabsContent>
            <TabsContent value="materiais-retirados" className="mt-3">
              <WarehouseWithdrawnMaterialsTab project={ensured} onOpenRequisition={openRequisition} />
            </TabsContent>
            <TabsContent value="equipamentos" className="mt-3">
              <WarehouseEquipmentsTab project={ensured} onProjectChange={commitEquipmentChildChange} onCommitWarehouseScoped={onCommitWarehouseScoped} auditActor={auditActor} canArchive={canArchiveWarehouseRecords} canDelete={canDeleteWarehouseRecords} canManageGroups={canManageEquipmentGroups} canEdit={canManageFiscalNotes} />
            </TabsContent>
            <TabsContent value="estoque" className="mt-3">
              <WarehouseStockTab onNewEntry={() => setTab('notas')} project={ensured} onProjectChange={onProjectChange} onCommitWarehouseScoped={onCommitWarehouseScoped} auditActor={auditActor} canArchive={canArchiveWarehouseRecords} canDelete={canDeleteWarehouseRecords} />
            </TabsContent>
            <TabsContent value="materiais-orcamento" className="mt-3">
              <WarehouseBudgetMaterialsTab project={ensured} />
            </TabsContent>
            <TabsContent value="movimentos" className="mt-3">
              <WarehouseMovementsTab project={ensured} onProjectChange={onProjectChange} auditActor={auditActor} />
            </TabsContent>
            <TabsContent value="inventario" className="mt-3">
              <WarehouseInventoryTab project={ensured} onProjectChange={onProjectChange} onCommitWarehouseScoped={onCommitWarehouseScoped} auditActor={auditActor} canApprove={canApproveInventory} canDelete={canDeleteWarehouseRecords} />
            </TabsContent>
            {canOptimizeStorage && <TabsContent value="manutencao" className="mt-3"><WarehouseAttachmentMaintenanceTab project={ensured} organizationId={storageMaintenanceOrganizationId} onCommitAttachmentMigration={onCommitAttachmentMigration} /></TabsContent>}
          </Suspense>
        ) : (
          <WarehouseAreaFallback />
        )}
      </Tabs>
    </div>
  );
}
