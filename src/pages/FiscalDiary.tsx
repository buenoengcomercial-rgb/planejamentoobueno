import { useEffect, useMemo, useState } from 'react';
import { Navigate, useNavigate, useParams } from 'react-router-dom';
import { supabase } from '@/integrations/supabase/client';
import { useAuth } from '@/hooks/useAuth';
import { useOrganization } from '@/hooks/useOrganization';
import { DailyReportPhotoLightbox } from '@/components/dailyReport/DailyReportPhotoLightbox';
import { FiscalNotes } from '@/components/dailyReport/FiscalNotes';
import AppSidebar from '@/components/AppSidebar';
import { ModulePageHeader } from '@/components/ModulePageHeader';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Menu, X } from 'lucide-react';
import { formatBR, WEATHER_LABEL_MAP, WORK_OPTIONS, todayISO } from '@/components/dailyReport/dailyReportFormat';
import { usePhotoSrc } from '@/lib/photoUrl';
import type { DailyReport, DailyReportAttachment } from '@/types/project';

type ProjectSummary = { id: string; name: string; updated_at: string };
type Production = { taskId: string; taskName: string; actualQuantity: number | null; notes: string | null };
type Payload = { report: DailyReport | null; production: Production[] };

function WorkPhoto({ photo, onOpen }: { photo: DailyReportAttachment; onOpen: () => void }) {
  const src = usePhotoSrc(photo);
  return <figure className="overflow-hidden rounded-lg border">
    <button type="button" className="block aspect-[4/3] w-full bg-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary" aria-label={`Ampliar foto: ${photo.caption || photo.taskName || 'Foto da obra'}`} onClick={onOpen}>
    {src ? <img src={src} alt={photo.caption || 'Foto da obra'} loading="lazy" className="h-full w-full object-contain" />
      : <div className="flex aspect-[4/3] items-center justify-center bg-muted text-sm text-muted-foreground">Foto indisponível</div>}
    </button>
    <figcaption className="p-2 text-sm">{photo.caption || photo.taskName || 'Sem legenda'}</figcaption>
  </figure>;
}

export default function FiscalDiary() {
  const { user, signOut } = useAuth();
  const { membership } = useOrganization();
  const { routeProjectId, routeView } = useParams();
  const navigate = useNavigate();
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [date, setDate] = useState(todayISO);
  const [lightbox, setLightbox] = useState<DailyReportAttachment | null>(null);
  const [payload, setPayload] = useState<Payload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const selectedProject = projects.find(project => project.id === routeProjectId) ?? projects[0];
  const projectId = selectedProject?.id;
  const sidebarProjects = useMemo(() => projects.map(project => ({
    id: project.id,
    name: project.name,
    createdAt: project.updated_at,
    updatedAt: project.updated_at,
  })), [projects]);

  useEffect(() => {
    if (projectId && (routeProjectId !== projectId || routeView !== 'diario')) {
      navigate(`/obras/${projectId}/diario`, { replace: true });
    }
  }, [navigate, projectId, routeProjectId, routeView]);

  useEffect(() => {
    let active = true;
    void (async () => {
      const { data, error: listError } = await supabase.rpc('fiscal_diary_projects');
      if (!active) return;
      setLoading(false);
      if (listError) setError(listError.message);
      else setProjects(data ?? []);
    })();
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!projectId) return;
    let active = true;
    setLoading(true); setError(''); setPayload(null); setLightbox(null);
    void (async () => {
      const { data, error: reportError } = await supabase.rpc('fiscal_diary_report', { p_project_id: projectId, p_date: date });
      if (!active) return;
      setLoading(false);
      if (reportError) setError(reportError.message);
      else setPayload(data as unknown as Payload);
    })();
    return () => { active = false; };
  }, [projectId, date]);

  if (!user) return <Navigate to="/auth" replace />;
  if (membership?.role !== 'fiscal') return <Navigate to="/" replace />;
  const report = payload?.report;
  const photos = Array.isArray(report?.attachments) ? report.attachments : [];
  const teams = Array.isArray(report?.teamsPresent) ? report.teamsPresent : [];
  const equipment = Array.isArray(report?.equipment) ? report.equipment : [];
  const workLabel = WORK_OPTIONS.find(option => option.value === report?.workCondition)?.label;

  return <div className="flex min-h-screen bg-background">
    <button type="button" onClick={() => setSidebarOpen(open => !open)}
      aria-label={sidebarOpen ? 'Fechar menu' : 'Abrir menu'}
      className="fixed left-4 top-4 z-50 flex h-11 w-11 items-center justify-center rounded-lg border border-border bg-card shadow-md lg:hidden">
      {sidebarOpen ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />}
    </button>
    {sidebarOpen && <div className="fixed inset-0 z-30 bg-foreground/20 lg:hidden" onClick={() => setSidebarOpen(false)} />}
    <div className={`fixed z-40 transition-transform lg:sticky lg:top-0 lg:h-svh lg:self-start lg:translate-x-0 ${sidebarOpen ? 'translate-x-0' : '-translate-x-full'}`}>
      <AppSidebar currentView="dailyReport" onViewChange={() => setSidebarOpen(false)}
        projectName={selectedProject?.name ?? 'Obra'} collapsed={sidebarCollapsed}
        onToggleCollapse={() => setSidebarCollapsed(collapsed => !collapsed)}
        onSwitchProject={id => { setSidebarOpen(false); navigate(`/obras/${id}/diario`); }}
        onCreateProject={() => undefined} onRenameProject={() => false}
        onDuplicateProject={() => undefined} onDeleteProject={() => false}
        activeProjectId={projectId ?? ''}
        projectsList={sidebarProjects}
        userEmail={user.email ?? undefined} onLogout={() => void signOut().then(() => navigate('/auth', { replace: true }))}
        orgName={membership.organization.name} roleLabel="Fiscalização"
        allowedViews={['dailyReport']} canManageProjects={false} />
    </div>
    <main className="relative min-h-screen min-w-0 flex-1 overflow-x-clip overflow-y-auto pt-14 lg:pt-0">
      <div className="mx-auto w-full max-w-[1600px] space-y-4 p-4 sm:p-6">
      <ModulePageHeader title="Diário de Obra" eyebrow={<span className="text-xs font-medium text-primary">Fiscalização</span>}
        description={selectedProject?.name ?? 'Selecione uma obra'}
        actions={<label className="space-y-1 text-sm font-medium">Data do Diário
          <input aria-label="Data do Diário" className="block h-10 rounded border bg-background px-3" type="date" value={date}
            onChange={event => setDate(event.target.value)} />
        </label>} />
      {loading && <p role="status">Carregando Diário...</p>}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {!loading && !error && !projectId && <p>Nenhuma obra disponível para fiscalização.</p>}
      {projectId && !loading && !error && <>
        <p className="text-sm text-muted-foreground">Diário de {formatBR(date)} · {report ? 'Registro da equipe' : 'Ainda não preenchido pela equipe'}</p>
        <Card><CardHeader><CardTitle className="text-base">Informações do dia</CardTitle></CardHeader>
          <CardContent className="grid gap-3 text-sm sm:grid-cols-3">
            <p><strong>Responsável:</strong> {report?.responsible || 'Não informado'}</p>
            <p><strong>Clima:</strong> {report?.weatherOther || (report?.weather && WEATHER_LABEL_MAP[report.weather]) || 'Não informado'}</p>
            <p><strong>Condição de trabalho:</strong> {report?.workConditionOther || workLabel || 'Não informado'}</p>
            {report?.noProductionDeclared && <p>Dia declarado sem produção.</p>}
          </CardContent>
        </Card>
        <div className="grid gap-4 sm:grid-cols-2">
          <Card><CardHeader><CardTitle className="text-base">Equipe presente</CardTitle></CardHeader><CardContent className="space-y-1 text-sm">
            {teams.length ? teams.map(row => <p key={row.id}>{row.name || row.teamCode} · {row.count ?? 0} pessoa(s)</p>) : 'Nenhuma equipe lançada.'}
          </CardContent></Card>
          <Card><CardHeader><CardTitle className="text-base">Equipamentos</CardTitle></CardHeader><CardContent className="space-y-1 text-sm">
            {equipment.length ? equipment.map(row => <p key={row.id}>{row.name} · {row.count ?? 0}</p>) : 'Nenhum equipamento lançado.'}
          </CardContent></Card>
        </div>
        {(payload?.production?.length ?? 0) > 0 && <Card><CardHeader><CardTitle className="text-base">Produção do dia</CardTitle></CardHeader><CardContent className="space-y-2 text-sm">
          {payload?.production.map((item, index) => <p key={`${item.taskId}-${index}`}>{item.taskName}: {item.actualQuantity ?? 0} realizado(s){item.notes ? ` · ${item.notes}` : ''}</p>)}
        </CardContent></Card>}
        <div className="grid gap-4 md:grid-cols-3">
          {([['Ocorrências', report?.occurrences], ['Impedimentos', report?.impediments], ['Observações gerais', report?.observations]] as const)
            .map(([title, value]) => <Card key={title}><CardHeader><CardTitle className="text-base">{title}</CardTitle></CardHeader>
              <CardContent className="min-h-16 whitespace-pre-wrap text-sm">{value || 'Nenhum registro.'}</CardContent></Card>)}
        </div>
        <FiscalNotes projectId={projectId} date={date} canWrite />
        <Card><CardHeader><CardTitle className="text-base">Fotos da Obra ({photos.length})</CardTitle></CardHeader>
          <CardContent className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">{photos.map(photo => <WorkPhoto key={photo.id} photo={photo} onOpen={() => setLightbox(photo)} />)}</CardContent>
        </Card>
      </>}
      <DailyReportPhotoLightbox lightbox={lightbox} setLightbox={setLightbox} />
      </div>
    </main>
  </div>;
}
