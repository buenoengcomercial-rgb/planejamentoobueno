import { useEffect, useRef, useState } from 'react';
import { supabase } from '@/integrations/supabase/client';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Textarea } from '@/components/ui/textarea';
import { optimizeDailyReportPhoto } from '@/lib/dailyReportPhotoOptimization';
import { requestCameraPhotoStamp, type DailyReportPhotoStamp } from '@/lib/dailyReportPhotoStamp';
import { DailyReportPhotoLightbox } from './DailyReportPhotoLightbox';
import { DailyReportPhotoDeleteDialog } from './DailyReportPhotoDeleteDialog';
import type { DailyReportAttachment } from '@/types/project';
import { GENERAL_TASK_VALUE } from './dailyReportFormat';
import { DailyReportPhotosCard } from '@/components/dailyReport/DailyReportPhotosCard';
import type { Json } from '@/integrations/supabase/types';

const BUCKET = 'daily-report-fiscal-photos';
type Photo = { path: string; caption: string; originalBytes?: number; storedBytes?: number };
type Note = { id: string; author_id: string; note: string; photos: Photo[]; updated_at: string };

function parsePhotos(value: Json): Photo[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is Photo => !!item && typeof item === 'object' && !Array.isArray(item)
    && typeof item.path === 'string' && typeof item.caption === 'string');
}

type Props = { projectId: string; date: string; canWrite: boolean };
export function FiscalNotes(props: Props) {
  return <FiscalNotesForDay key={`${props.projectId}:${props.date}`} {...props} />;
}
function FiscalNotesForDay({ projectId, date, canWrite }: Props) {
  const [notes, setNotes] = useState<Note[]>([]);
  const [myId, setMyId] = useState<string>();
  const [draft, setDraft] = useState('');
  const currentRef = useRef<Note>();
  const saveQueue = useRef(Promise.resolve(true));
  const [saved, setSaved] = useState(false);
  const [urls, setUrls] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [cameraCaptureState, setCameraCaptureState] = useState<'idle' | 'locating' | 'ready'>('idle');
  const [cameraLocationError, setCameraLocationError] = useState('');
  const [lightbox, setLightbox] = useState<DailyReportAttachment | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<DailyReportAttachment | null>(null);
  const galleryInputRef = useRef<HTMLInputElement>(null);
  const cameraLocationRef = useRef<DailyReportPhotoStamp['location']>();

  useEffect(() => {
    let active = true;
    setNotes([]); setDraft(''); setUrls({}); setError('');
    setCameraCaptureState('idle'); setCameraLocationError(''); cameraLocationRef.current = undefined;
    void (async () => {
      const [{ data: auth }, { data, error: loadError }] = await Promise.all([
        supabase.auth.getUser(),
        supabase.from('daily_report_fiscal_notes').select('id,author_id,note,photos,updated_at')
          .eq('project_id', projectId).eq('report_date', date).order('created_at'),
      ]);
      if (!active) return;
      if (loadError) { setError(`Não foi possível carregar apontamentos: ${loadError.message}`); return; }
      const userId = auth.user?.id;
      setMyId(userId);
      const rows = (data ?? []).map(row => ({ ...row, photos: parsePhotos(row.photos) }));
      setNotes(rows);
      currentRef.current = rows.find(row => row.author_id === userId);
      const storedDraft = userId ? localStorage.getItem(`fiscal-note:${userId}:${projectId}:${date}`) : null;
      setDraft(storedDraft ?? currentRef.current?.note ?? '');
      for (const photo of rows.flatMap(row => row.photos)) {
        const { data: signed } = await supabase.storage.from(BUCKET).createSignedUrl(photo.path, 3600);
        if (active && signed?.signedUrl) setUrls(current => ({ ...current, [photo.path]: signed.signedUrl }));
      }
    })();
    return () => { active = false; };
  }, [projectId, date]);

  const save = (patch: (current: Note | undefined) => { note: string; photos: Photo[] }, manageBusy = true): Promise<boolean> => {
    const run = async () => {
      if (!myId || !canWrite) return false;
      if (manageBusy) setBusy(true);
      setError(''); setSaved(false);
      try {
        const current = currentRef.current;
        const next = patch(current);
        const table = supabase.from('daily_report_fiscal_notes');
        // UPDATE only mutable columns: an upsert replaces created_at with its
        // default and is correctly rejected by the identity-protection trigger.
        const query = current
          ? table.update({ note: next.note, photos: next.photos as unknown as Json }).eq('id', current.id)
          : table.insert({ project_id: projectId, report_date: date, author_id: myId, note: next.note, photos: next.photos as unknown as Json });
        const { data, error: saveError } = await query.select('id,author_id,note,photos,updated_at').single();
        if (saveError) throw saveError;
        const updated = { ...data, photos: parsePhotos(data.photos) };
        currentRef.current = updated;
        const draftKey = `fiscal-note:${myId}:${projectId}:${date}`;
        if (localStorage.getItem(draftKey) === next.note) localStorage.removeItem(draftKey);
        setNotes(rows => [...rows.filter(row => row.author_id !== myId), updated]);
        setSaved(true);
        return true;
      } catch (cause) {
        const message = cause && typeof cause === 'object' && 'message' in cause ? String(cause.message) : 'Erro desconhecido';
        setError(`Não foi possível salvar o apontamento: ${message}`);
        return false;
      } finally { if (manageBusy) setBusy(false); }
    };
    const pending = saveQueue.current.then(run, run);
    saveQueue.current = pending;
    return pending;
  };

  const saveNote = () => {
    if (draft === (currentRef.current?.note ?? '')) return;
    const text = draft;
    void save(current => ({ note: text, photos: current?.photos ?? [] }));
  };

  const saveCaption = (photoPath: string, caption: string) => {
    void save(current => ({ note: current?.note ?? '', photos: (current?.photos ?? []).map(photo =>
      photo.path === photoPath ? { ...photo, caption } : photo) }));
  };

  const prepareCameraCapture = async (onReady?: () => void) => {
    if (cameraCaptureState === 'locating') return;
    setCameraCaptureState('locating'); setCameraLocationError(''); cameraLocationRef.current = undefined;
    try {
      const stamp = await requestCameraPhotoStamp();
      if (!stamp.location) throw new Error('Não foi possível obter a localização do aparelho.');
      cameraLocationRef.current = stamp.location;
      setCameraCaptureState('ready');
      onReady?.();
    } catch (cause) {
      setCameraLocationError(cause instanceof Error ? cause.message : 'Não foi possível obter a localização do aparelho.');
      setCameraCaptureState('idle');
    }
  };

  const upload = async (files: FileList | null, source: 'camera' | 'gallery') => {
    if (!files?.length || !myId) return;
    const location = source === 'camera' ? cameraLocationRef.current : undefined;
    if (source === 'camera' && !location) {
      setCameraLocationError('Obtenha a localização antes de abrir a câmera.');
      return;
    }
    const stamp: DailyReportPhotoStamp | undefined = location ? { capturedAt: new Date().toISOString(), location } : undefined;
    cameraLocationRef.current = undefined;
    setCameraCaptureState('idle');
    setBusy(true); setError('');
    const added: Photo[] = [];
    let committed = false;
    try {
      for (const file of Array.from(files)) {
        if (!file.type.startsWith('image/') && !/\.(jpe?g|png|webp|heic)$/i.test(file.name)) throw new Error('Selecione arquivos de imagem.');
        const optimized = await optimizeDailyReportPhoto(file, stamp);
        const path = `${projectId}/${myId}/${crypto.randomUUID()}.jpg`;
        const { error: uploadError } = await supabase.storage.from(BUCKET).upload(path, optimized, { upsert: false, contentType: optimized.type });
        if (uploadError) throw uploadError;
        added.push({ path, caption: '', originalBytes: file.size, storedBytes: optimized.size });
      }
      const saved = await save(current => ({ note: current?.note ?? '', photos: [...(current?.photos ?? []), ...added] }), false);
      if (!saved) {
        await supabase.storage.from(BUCKET).remove(added.map(photo => photo.path));
        return;
      }
      committed = true;
      for (const photo of added) {
        try {
          const { data: signed } = await supabase.storage.from(BUCKET).createSignedUrl(photo.path, 3600);
          if (signed?.signedUrl) setUrls(current => ({ ...current, [photo.path]: signed.signedUrl }));
        } catch {
          setError('Foto registrada, mas a prévia não está disponível. Reabra o Diário para tentar novamente.');
        }
      }
    } catch (cause) {
      if (added.length && !committed) await supabase.storage.from(BUCKET).remove(added.map(photo => photo.path));
      setError(cause instanceof Error ? cause.message : 'Falha no envio da foto.');
    }
    finally { setBusy(false); }
  };

  const ownPhotos: DailyReportAttachment[] = (currentRef.current?.photos ?? []).map(photo => ({
    ...photo, id: photo.path, publicUrl: urls[photo.path], type: 'image',
  }));
  return <Card>
    <CardHeader><CardTitle className="text-base">Fiscalização</CardTitle></CardHeader>
    <CardContent className="space-y-4">
      {notes.length === 0 && <p className="text-sm text-muted-foreground">Nenhum apontamento da fiscalização nesta data.</p>}
      {notes.filter(row => !canWrite || row.author_id !== myId).map(row => <div key={row.id} className="rounded-lg border p-3">
        <p className="text-xs text-muted-foreground">Apontamento da fiscalização · {new Date(row.updated_at).toLocaleString('pt-BR')}</p>
        {row.note && <p className="mt-2 whitespace-pre-wrap text-sm">{row.note}</p>}
        <div className="mt-2 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
          {row.photos.map(photo => <figure key={photo.path} className="overflow-hidden rounded-md border bg-card">
            <button type="button" className="block aspect-[4/3] w-full bg-muted" aria-label={`Ampliar foto da fiscalização: ${photo.caption || 'Sem legenda'}`} onClick={() => setLightbox({ id: photo.path, caption: photo.caption })}>
            {urls[photo.path] ? <img src={urls[photo.path]} alt={photo.caption || 'Foto da fiscalização'} loading="lazy" className="h-full w-full object-contain" /> : <div className="aspect-[4/3] bg-muted" />}
            </button>
            <figcaption className="p-2">
              <span className="text-xs">{photo.caption || 'Sem legenda'}</span>
            </figcaption>
          </figure>)}
        </div>
      </div>)}
      {canWrite && <div className="space-y-2 border-t pt-4">
        <label htmlFor="fiscal-note" className="text-sm font-medium">Seu apontamento</label>
        <Textarea id="fiscal-note" value={draft} onChange={event => { setDraft(event.target.value); setSaved(false); if (myId) localStorage.setItem(`fiscal-note:${myId}:${projectId}:${date}`, event.target.value); }} onBlur={saveNote} placeholder="Registre o apontamento da fiscalização..." />
        <p role="status" className="text-xs text-muted-foreground">{busy ? 'Salvando…' : saved ? 'Salvo' : 'Salvamento automático ao sair do campo.'}</p>
      </div>}
      {canWrite && <DailyReportPhotosCard title="Fotos da fiscalização" inputLabel="da fiscalização"
        photoUrls={urls} photos={ownPhotos} visiblePhotos={ownPhotos} photosByTask={new Map([[GENERAL_TASK_VALUE, ownPhotos.length]])}
        photoTaskOptions={[]} pendingTaskId={GENERAL_TASK_VALUE} setPendingTaskId={() => {}} photoFilter="all" setPhotoFilter={() => {}}
        uploadingCount={busy ? 1 : 0} cameraCaptureState={cameraCaptureState} cameraLocationError={cameraLocationError}
        fileInputRef={galleryInputRef} handleFiles={files => void upload(files, 'gallery')}
        handleCameraFiles={files => void upload(files, 'camera')} prepareCameraCapture={onReady => void prepareCameraCapture(onReady)}
        updatePhoto={(path, patch) => { if (patch.caption !== undefined) saveCaption(path, patch.caption); }}
        setLightbox={setLightbox} setConfirmDelete={setConfirmDelete} />}
      <DailyReportPhotoLightbox photoUrl={lightbox ? urls[lightbox.id] : undefined} lightbox={lightbox} setLightbox={setLightbox} />
      <DailyReportPhotoDeleteDialog confirmDelete={confirmDelete} setConfirmDelete={setConfirmDelete} removePhoto={photo => {
        void save(current => ({ note: current?.note ?? '', photos: (current?.photos ?? []).filter(item => item.path !== photo.id) })).then(async confirmed => {
          if (confirmed) {
            const { error: removeError } = await supabase.storage.from(BUCKET).remove([photo.id]);
            if (removeError) setError(`Foto removida do diário, mas o arquivo não pôde ser excluído: ${removeError.message}`);
          }
        });
      }} />
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    </CardContent>
  </Card>;
}
