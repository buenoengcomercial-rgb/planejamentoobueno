import { useEffect, useRef, useState } from 'react';
import { supabase } from '@/integrations/supabase/client';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Textarea } from '@/components/ui/textarea';
import { CommitOnBlurInput } from '@/components/dailyReport/CommitOnBlurField';
import { Camera, Image as ImageIcon, Loader2 } from 'lucide-react';
import { optimizeDailyReportPhoto } from '@/lib/dailyReportPhotoOptimization';
import { requestCameraPhotoStamp, type DailyReportPhotoStamp } from '@/lib/dailyReportPhotoStamp';
import type { Json } from '@/integrations/supabase/types';

const BUCKET = 'daily-report-fiscal-photos';
type Photo = { path: string; caption: string };
type Note = { id: string; author_id: string; note: string; photos: Photo[]; updated_at: string };

function parsePhotos(value: Json): Photo[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is Photo => !!item && typeof item === 'object' && !Array.isArray(item)
    && typeof item.path === 'string' && typeof item.caption === 'string');
}

export function FiscalNotes({ projectId, date, canWrite }: { projectId: string; date: string; canWrite: boolean }) {
  const [notes, setNotes] = useState<Note[]>([]);
  const [myId, setMyId] = useState<string>();
  const [draft, setDraft] = useState('');
  const [urls, setUrls] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [cameraCaptureState, setCameraCaptureState] = useState<'idle' | 'locating' | 'ready'>('idle');
  const [cameraLocationError, setCameraLocationError] = useState('');
  const cameraInputRef = useRef<HTMLInputElement>(null);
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
      setDraft(rows.find(row => row.author_id === userId)?.note ?? '');
      for (const photo of rows.flatMap(row => row.photos)) {
        const { data: signed } = await supabase.storage.from(BUCKET).createSignedUrl(photo.path, 3600);
        if (active && signed?.signedUrl) setUrls(current => ({ ...current, [photo.path]: signed.signedUrl }));
      }
    })();
    return () => { active = false; };
  }, [projectId, date]);

  const save = async (next: { note: string; photos: Photo[] }, manageBusy = true): Promise<boolean> => {
    if (!myId) return false;
    if (manageBusy) setBusy(true);
    setError('');
    try {
      const { data, error: saveError } = await supabase.from('daily_report_fiscal_notes')
        .upsert({ project_id: projectId, report_date: date, author_id: myId, note: next.note, photos: next.photos as unknown as Json },
          { onConflict: 'project_id,report_date,author_id' })
        .select('id,author_id,note,photos,updated_at').single();
      if (saveError) throw saveError;
      const updated = { ...data, photos: parsePhotos(data.photos) };
      setNotes(rows => [...rows.filter(row => row.author_id !== myId), updated]);
      return true;
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Não foi possível salvar o apontamento.'); return false; }
    finally { if (manageBusy) setBusy(false); }
  };

  const saveNote = () => {
    const current = notes.find(row => row.author_id === myId);
    void save({ note: draft, photos: current?.photos ?? [] });
  };

  const saveCaption = (photoPath: string, caption: string) => {
    const current = notes.find(row => row.author_id === myId);
    if (!current || current.photos.find(photo => photo.path === photoPath)?.caption === caption) return;
    void save({ note: current.note, photos: current.photos.map(photo =>
      photo.path === photoPath ? { ...photo, caption } : photo) });
  };

  const prepareCameraCapture = async () => {
    if (cameraCaptureState === 'ready') { cameraInputRef.current?.click(); return; }
    if (cameraCaptureState === 'locating') return;
    setCameraCaptureState('locating'); setCameraLocationError(''); cameraLocationRef.current = undefined;
    try {
      const stamp = await requestCameraPhotoStamp();
      if (!stamp.location) throw new Error('Não foi possível obter a localização do aparelho.');
      cameraLocationRef.current = stamp.location;
      setCameraCaptureState('ready');
      cameraInputRef.current?.click();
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
        added.push({ path, caption: '' });
      }
      const current = notes.find(row => row.author_id === myId);
      const saved = await save({ note: current?.note ?? '', photos: [...(current?.photos ?? []), ...added] }, false);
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

  return <Card>
    <CardHeader><CardTitle className="text-base">Fiscalização</CardTitle></CardHeader>
    <CardContent className="space-y-4">
      {notes.length === 0 && <p className="text-sm text-muted-foreground">Nenhum apontamento da fiscalização nesta data.</p>}
      {notes.map(row => <div key={row.id} className="rounded-lg border p-3">
        <p className="text-xs text-muted-foreground">Apontamento da fiscalização · {new Date(row.updated_at).toLocaleString('pt-BR')}</p>
        {row.note && <p className="mt-2 whitespace-pre-wrap text-sm">{row.note}</p>}
        <div className="mt-2 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
          {row.photos.map(photo => <figure key={photo.path} className="overflow-hidden rounded-md border bg-card">
            {urls[photo.path] ? <img src={urls[photo.path]} alt={photo.caption || 'Foto da fiscalização'} loading="lazy" className="aspect-[4/3] w-full object-cover" /> : <div className="aspect-[4/3] bg-muted" />}
            <figcaption className="p-2">
              {canWrite && row.author_id === myId
                ? <CommitOnBlurInput aria-label="Legenda da foto da fiscalização" className="h-8 text-xs" placeholder="Legenda" value={photo.caption}
                    disabled={busy} onCommit={caption => saveCaption(photo.path, caption)} />
                : <span className="text-xs">{photo.caption || 'Sem legenda'}</span>}
            </figcaption>
          </figure>)}
        </div>
      </div>)}
      {canWrite && <div className="space-y-2 border-t pt-4">
        <label htmlFor="fiscal-note" className="text-sm font-medium">Seu apontamento</label>
        <Textarea id="fiscal-note" value={draft} onChange={event => setDraft(event.target.value)} placeholder="Registre o apontamento da fiscalização..." />
        <Button type="button" disabled={busy || !myId} onClick={saveNote}>Salvar apontamento</Button>
        <div className="flex flex-col gap-2 border-t pt-4 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-sm font-medium">Fotos da fiscalização</p>
          <div className="grid grid-cols-2 gap-2 sm:flex">
            <Button type="button" size="sm" variant="outline" className="min-h-11 sm:min-h-9" disabled={busy || !myId || cameraCaptureState === 'locating'}
              onClick={() => void prepareCameraCapture()}>
              {cameraCaptureState === 'locating' ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <Camera className="mr-1 h-3.5 w-3.5" />}
              {cameraCaptureState === 'locating' ? 'Obtendo localização…' : 'Câmera'}
            </Button>
            <Button type="button" size="sm" className="min-h-11 sm:min-h-9" disabled={busy || !myId}
              onClick={() => galleryInputRef.current?.click()}>
              <ImageIcon className="mr-1 h-3.5 w-3.5" /> Galeria
            </Button>
          </div>
        </div>
        <p className={cameraLocationError ? 'text-xs text-destructive' : 'text-xs text-muted-foreground'} aria-live="polite">
          {cameraLocationError || (cameraCaptureState === 'ready'
            ? 'Localização atual pronta. Se a câmera não abrir, toque em Câmera novamente.'
            : 'A localização atual do aparelho é obrigatória para fotos da câmera.')}
        </p>
        <input ref={cameraInputRef} aria-label="Capturar foto da fiscalização" type="file" accept="image/*" capture="environment" className="hidden"
          disabled={busy || !myId} onChange={event => { void upload(event.target.files, 'camera'); event.target.value = ''; }} />
        <input ref={galleryInputRef} aria-label="Adicionar fotos da fiscalização" type="file" accept="image/*" multiple className="hidden"
          disabled={busy || !myId} onChange={event => { void upload(event.target.files, 'gallery'); event.target.value = ''; }} />
      </div>}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    </CardContent>
  </Card>;
}
