import { Camera, Trash2, Image as ImageIcon, Loader2, Filter } from 'lucide-react';
import { useRef } from 'react';
import { Button } from '@/components/ui/button';
import { CommitOnBlurInput } from '@/components/dailyReport/CommitOnBlurField';
import { Label } from '@/components/ui/label';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import type { DailyReportAttachment } from '@/types/project';
import { GENERAL_TASK_VALUE } from '@/components/dailyReport/dailyReportFormat';
import { usePhotoSrc } from '@/lib/photoUrl';

function PhotoThumb({ att, resolvedUrl }: { att: DailyReportAttachment; resolvedUrl?: string }) {
  const defaultSrc = usePhotoSrc(resolvedUrl ? null : att);
  const src = resolvedUrl ?? defaultSrc;
  if (!src) {
    return (
      <div className="w-full h-full flex items-center justify-center text-muted-foreground text-xs">Sem preview</div>
    );
  }
  return (
    <img src={src} alt={att.caption || att.fileName || 'foto'} className="w-full h-full object-contain" loading="lazy" />
  );
}

function formatPhotoSize(bytes: number) {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / 1024 / 1024).toLocaleString('pt-BR', { maximumFractionDigits: 2 })} MB`;
}

export function PhotoStorageInfo({ photo }: { photo: DailyReportAttachment }) {
  if (!photo.originalBytes || !photo.storedBytes) return null;
  const savedBytes = Math.max(0, photo.originalBytes - photo.storedBytes);
  const savedPercent = Math.round((savedBytes / photo.originalBytes) * 100);

  return (
    <div className="text-[10px] leading-tight text-muted-foreground" title={`Original: ${formatPhotoSize(photo.originalBytes)}. Armazenada: ${formatPhotoSize(photo.storedBytes)}.`}>
      {formatPhotoSize(photo.originalBytes)} → {formatPhotoSize(photo.storedBytes)}
      {savedBytes > 0 && ` (-${savedPercent}%)`}
    </div>
  );
}

export interface PhotoTaskOption {
  value: string;
  label: string;
  phaseChain: string;
  quantity: number;
  unit: string;
  taskName: string;
}

interface DailyReportPhotosCardProps {
  photoUrls?: Record<string, string>;
  title?: string;
  inputLabel?: string;
  photos: DailyReportAttachment[];
  visiblePhotos: DailyReportAttachment[];
  photosByTask: Map<string, number>;
  photoTaskOptions: PhotoTaskOption[];
  pendingTaskId: string;
  setPendingTaskId: (v: string) => void;
  photoFilter: string;
  setPhotoFilter: (v: string) => void;
  uploadingCount: number;
  cameraCaptureState: 'idle' | 'locating' | 'ready';
  cameraLocationError?: string;
  fileInputRef: React.RefObject<HTMLInputElement>;
  handleFiles: (files: FileList) => void;
  handleCameraFiles: (files: FileList) => void;
  prepareCameraCapture: (onLocationReady?: () => void) => void;
  updatePhoto: (id: string, patch: Partial<DailyReportAttachment>) => void;
  setLightbox: (p: DailyReportAttachment | null) => void;
  setConfirmDelete: (p: DailyReportAttachment | null) => void;
}

export function DailyReportPhotosCard({
  title = 'Fotos da Obra',
  photoUrls,
  inputLabel,
  photos,
  visiblePhotos,
  photosByTask,
  photoTaskOptions,
  pendingTaskId,
  setPendingTaskId,
  photoFilter,
  setPhotoFilter,
  uploadingCount,
  cameraCaptureState,
  cameraLocationError,
  fileInputRef,
  handleFiles,
  handleCameraFiles,
  prepareCameraCapture,
  updatePhoto,
  setLightbox,
  setConfirmDelete,
}: DailyReportPhotosCardProps) {
  const cameraInputRef = useRef<HTMLInputElement>(null);

  return (
    <Card>
      <CardHeader className="pb-3 flex flex-row items-center justify-between gap-2 flex-wrap">
        <CardTitle className="text-base flex items-center gap-2">
          <Camera className="w-4 h-4 text-primary" /> {title} ({photos.length})
        </CardTitle>
        <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row sm:items-center sm:flex-wrap">
          <div className="flex w-full flex-col gap-1 sm:w-auto sm:flex-row sm:items-center">
            <Label className="text-xs text-muted-foreground">Vincular à atividade:</Label>
            <Select value={pendingTaskId} onValueChange={setPendingTaskId}>
              <SelectTrigger className="h-11 w-full text-base sm:h-9 sm:w-[280px] sm:text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={GENERAL_TASK_VALUE}>Foto geral do dia / Sem atividade específica</SelectItem>
                {photoTaskOptions.map(o => (
                  <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <input
            ref={cameraInputRef}
            aria-label={inputLabel ? `Capturar foto ${inputLabel}` : undefined}
            type="file"
            accept="image/*"
            capture="environment"
            className="hidden"
            onChange={(e) => {
              if (e.target.files && e.target.files.length > 0) {
                handleCameraFiles(e.target.files);
                e.target.value = '';
              }
            }}
          />
          <input
            ref={fileInputRef}
            aria-label={inputLabel ? `Adicionar fotos ${inputLabel}` : undefined}
            type="file"
            accept="image/*"
            multiple
            className="hidden"
            onChange={(e) => {
              if (e.target.files && e.target.files.length > 0) {
                handleFiles(e.target.files);
                e.target.value = '';
              }
            }}
          />
          <div className="grid w-full grid-cols-2 gap-2 sm:flex sm:w-auto">
            <Button
              size="sm"
              variant="outline"
              className="min-h-11 sm:min-h-9"
              onClick={() => cameraCaptureState === 'ready'
                ? cameraInputRef.current?.click()
                : prepareCameraCapture(() => cameraInputRef.current?.click())}
              disabled={uploadingCount > 0 || cameraCaptureState === 'locating'}
            >
              {uploadingCount > 0 || cameraCaptureState === 'locating'
                ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />
                : <Camera className="mr-1 h-3.5 w-3.5" />}
              {cameraCaptureState === 'locating' ? 'Obtendo localização…' : 'Câmera'}
            </Button>
            <Button size="sm" variant="default" className="min-h-11 sm:min-h-9" onClick={() => fileInputRef.current?.click()} disabled={uploadingCount > 0}>
              {uploadingCount > 0 ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <ImageIcon className="mr-1 h-3.5 w-3.5" />}
              Galeria
            </Button>
          </div>
          <p className={cameraLocationError ? 'text-[11px] leading-tight text-destructive sm:max-w-[280px]' : 'text-[11px] leading-tight text-muted-foreground sm:max-w-[280px]'} aria-live="polite">
            {cameraLocationError || (cameraCaptureState === 'ready'
              ? 'Localização atual pronta. Se a câmera não abrir, toque em Câmera novamente.'
              : 'A localização atual do aparelho é obrigatória para fotos da câmera.')}
          </p>
        </div>
      </CardHeader>
      <CardContent
        className="space-y-3"
        onDragOver={(e) => { e.preventDefault(); }}
        onDrop={(e) => {
          e.preventDefault();
          if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
            handleFiles(e.dataTransfer.files);
          }
        }}
      >
        {/* Filtro por atividade */}
        {photos.length > 0 && (
          <div className="flex items-center gap-2 flex-wrap">
            <Filter className="w-3.5 h-3.5 text-muted-foreground" />
            <Button size="sm" variant={photoFilter === 'all' ? 'default' : 'outline'} className="h-8 text-xs" onClick={() => setPhotoFilter('all')}>
              Todas ({photos.length})
            </Button>
            {photosByTask.has(GENERAL_TASK_VALUE) && (
              <Button size="sm" variant={photoFilter === GENERAL_TASK_VALUE ? 'default' : 'outline'} className="h-8 text-xs" onClick={() => setPhotoFilter(GENERAL_TASK_VALUE)}>
                Geral ({photosByTask.get(GENERAL_TASK_VALUE)})
              </Button>
            )}
            {photoTaskOptions.filter(o => photosByTask.has(o.value)).map(o => (
              <Button key={o.value} size="sm" variant={photoFilter === o.value ? 'default' : 'outline'} className="h-8 text-xs" onClick={() => setPhotoFilter(o.value)}>
                {o.taskName} ({photosByTask.get(o.value)})
              </Button>
            ))}
          </div>
        )}

        {visiblePhotos.length === 0 ? (
          <div className="border border-dashed border-border rounded-md py-8 text-center text-xs text-muted-foreground">
            <ImageIcon className="w-6 h-6 mx-auto mb-1 opacity-50" />
            {photos.length === 0
              ? 'Nenhuma foto anexada. Arraste imagens aqui ou use Câmera ou Galeria.'
              : 'Nenhuma foto neste filtro.'}
          </div>
        ) : (
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-3">
            {visiblePhotos.map(p => {
              return (
                <div key={p.id} className="border border-border rounded-md overflow-hidden bg-card group">
                  <div className="relative aspect-[4/3] bg-muted cursor-pointer" onClick={() => setLightbox(p)}>
                    <PhotoThumb att={p} resolvedUrl={photoUrls?.[p.id]} />

                    <button
                      type="button"
                      className="absolute top-1 right-1 w-6 h-6 rounded-full bg-destructive/90 text-destructive-foreground opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center"
                      onClick={(e) => { e.stopPropagation(); setConfirmDelete(p); }}
                      title="Remover foto"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                  <div className="p-2 space-y-1.5">
                    <CommitOnBlurInput
                      key={`caption:${p.id}`}
                      aria-label={inputLabel ? `Legenda da foto ${inputLabel}` : undefined}
                      className="h-8 text-xs"
                      placeholder="Legenda"
                      value={p.caption || ''}
                      onCommit={caption => updatePhoto(p.id, { caption })}
                    />
                    <Select
                      value={p.taskId || GENERAL_TASK_VALUE}
                      onValueChange={(v) => {
                        if (v === GENERAL_TASK_VALUE) {
                          updatePhoto(p.id, { taskId: undefined, taskName: undefined, phaseChain: undefined, quantity: undefined, unit: undefined });
                        } else {
                          const meta = photoTaskOptions.find(o => o.value === v);
                          updatePhoto(p.id, { taskId: v, taskName: meta?.taskName, phaseChain: meta?.phaseChain, quantity: meta?.quantity, unit: meta?.unit });
                        }
                      }}
                    >
                      <SelectTrigger className="h-8 text-xs"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value={GENERAL_TASK_VALUE}>Geral / Sem atividade</SelectItem>
                        {photoTaskOptions.map(o => (
                          <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    {p.uploadedBy && (
                      <div className="text-xs text-muted-foreground truncate">
                        Enviado por: {p.uploadedBy}
                      </div>
                    )}
                    <PhotoStorageInfo photo={p} />
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
