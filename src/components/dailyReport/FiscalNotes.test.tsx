import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const mocks = vi.hoisted(() => ({
  rows: [] as Array<Record<string, unknown>>,
  upsert: vi.fn(),
  upload: vi.fn(),
  remove: vi.fn(),
  storageFrom: vi.fn(),
  optimize: vi.fn(),
  requestStamp: vi.fn(),
  createSignedUrl: vi.fn(),
}));

vi.mock('@/lib/dailyReportPhotoOptimization', () => ({ optimizeDailyReportPhoto: mocks.optimize }));
vi.mock('@/lib/dailyReportPhotoStamp', () => ({ requestCameraPhotoStamp: mocks.requestStamp }));

vi.mock('@/integrations/supabase/client', () => ({
  supabase: {
    auth: { getUser: async () => ({ data: { user: { id: 'fiscal-1' } } }) },
    from: () => ({
      select: () => ({ eq: () => ({ eq: () => ({ order: async () => ({ data: mocks.rows, error: null }) }) }) }),
      upsert: mocks.upsert,
    }),
    storage: { from: (bucket: string) => { mocks.storageFrom(bucket); return {
      upload: mocks.upload,
      remove: mocks.remove,
      createSignedUrl: mocks.createSignedUrl,
    }; } },
  },
}));

import { FiscalNotes } from './FiscalNotes';

describe('apontamentos da Fiscalização', () => {
  beforeEach(() => {
    mocks.rows = [];
    mocks.upsert.mockReset();
    mocks.upload.mockReset();
    mocks.remove.mockReset();
    mocks.storageFrom.mockReset();
    mocks.optimize.mockReset().mockImplementation(async (file: File) => file);
    mocks.requestStamp.mockReset().mockResolvedValue({ capturedAt: '2026-11-26T10:00:00Z', location: { latitude: -8.7, longitude: -63.9 } });
    mocks.createSignedUrl.mockReset().mockImplementation(async (path: string) => ({ data: { signedUrl: `https://example.test/${path}` } }));
  });

  it('mostra o registro separado e impede edição quando está em consulta', async () => {
    mocks.rows = [{ id: 'note-1', author_id: 'fiscal-1', note: 'Acesso ao P5 obstruído', photos: [{ path: 'foto.jpg', caption: 'P5' }], updated_at: '2026-11-26T10:00:00Z' }];
    render(<FiscalNotes projectId="project-1" date="2026-11-26" canWrite={false} />);
    expect(await screen.findByText('Acesso ao P5 obstruído')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Salvar apontamento' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Câmera' })).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: 'Legenda da foto da fiscalização' })).not.toBeInTheDocument();
  });

  it('salva o texto somente na tabela da Fiscalização', async () => {
    const single = vi.fn().mockResolvedValue({ data: { id: 'note-1', author_id: 'fiscal-1', note: 'Verificar quadro', photos: [], updated_at: '2026-11-26T10:00:00Z' }, error: null });
    mocks.upsert.mockReturnValue({ select: () => ({ single }) });
    render(<FiscalNotes projectId="project-1" date="2026-11-26" canWrite />);
    const field = await screen.findByPlaceholderText('Registre o apontamento da fiscalização...');
    fireEvent.change(field, { target: { value: 'Verificar quadro' } });
    fireEvent.click(screen.getByRole('button', { name: 'Salvar apontamento' }));
    await waitFor(() => expect(mocks.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ project_id: 'project-1', report_date: '2026-11-26', author_id: 'fiscal-1', note: 'Verificar quadro' }),
      { onConflict: 'project_id,report_date,author_id' },
    ));
    await waitFor(() => expect(screen.getAllByText('Verificar quadro').length).toBe(2));
  });

  it('não registra foto quando o envio ao armazenamento falha', async () => {
    mocks.upload.mockResolvedValue({ error: new Error('Falha no armazenamento') });
    render(<FiscalNotes projectId="project-1" date="2026-11-26" canWrite />);
    const input = await screen.findByLabelText('Adicionar fotos da fiscalização');
    fireEvent.change(input, { target: { files: [new File(['imagem'], 'foto.jpg', { type: 'image/jpeg' })] } });
    expect(await screen.findByRole('alert')).toHaveTextContent('Falha no armazenamento');
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it('oferece câmera e galeria separadas e salva uma legenda em cada foto fiscal', async () => {
    mocks.upload.mockResolvedValue({ error: null });
    mocks.upsert.mockImplementation((values: { note: string; photos: Array<{ path: string; caption: string }> }) => ({
      select: () => ({ single: async () => ({
        data: { id: 'note-1', author_id: 'fiscal-1', note: values.note, photos: values.photos, updated_at: '2026-11-26T10:00:00Z' },
        error: null,
      }) }),
    }));
    const { container } = render(<FiscalNotes projectId="project-1" date="2026-11-26" canWrite />);
    await screen.findByRole('button', { name: 'Galeria' });
    const camera = container.querySelector<HTMLInputElement>('input[capture="environment"]')!;
    const gallery = container.querySelector<HTMLInputElement>('input[multiple]')!;
    expect(camera).not.toHaveAttribute('multiple');
    expect(gallery).not.toHaveAttribute('capture');
    expect(screen.getByRole('button', { name: 'Câmera' })).toBeEnabled();
    expect(screen.queryByText('Legenda das próximas fotos')).not.toBeInTheDocument();

    fireEvent.change(gallery, { target: { files: [
      new File(['imagem'], 'foto.jpg', { type: 'image/jpeg' }),
      new File(['imagem 2'], 'foto-2.jpg', { type: 'image/jpeg' }),
    ] } });
    await waitFor(() => expect(screen.getAllByRole('textbox', { name: 'Legenda da foto da fiscalização' })).toHaveLength(2));
    const caption = screen.getAllByRole('textbox', { name: 'Legenda da foto da fiscalização' })[0];
    fireEvent.change(caption, { target: { value: 'Quadro da bomba P5' } });
    fireEvent.blur(caption);
    await waitFor(() => expect(mocks.upsert).toHaveBeenLastCalledWith(
      expect.objectContaining({ photos: [expect.objectContaining({ caption: 'Quadro da bomba P5' }), expect.objectContaining({ caption: '' })] }),
      { onConflict: 'project_id,report_date,author_id' },
    ));
    expect(mocks.storageFrom).toHaveBeenCalledWith('daily-report-fiscal-photos');
    expect(mocks.upload).toHaveBeenCalledWith(expect.stringMatching(/^project-1\/fiscal-1\/.*\.jpg$/), expect.any(File),
      { upsert: false, contentType: 'image/jpeg' });
  });

  it('obtém GPS antes de abrir a câmera e aplica o carimbo apenas à foto capturada', async () => {
    mocks.upload.mockResolvedValue({ error: null });
    mocks.upsert.mockImplementation((values: { note: string; photos: unknown[] }) => ({
      select: () => ({ single: async () => ({ data: { id: 'note-1', author_id: 'fiscal-1', ...values, updated_at: '2026-11-26T10:00:00Z' }, error: null }) }),
    }));
    const { container } = render(<FiscalNotes projectId="project-1" date="2026-11-26" canWrite />);
    const camera = container.querySelector<HTMLInputElement>('input[capture="environment"]')!;
    const openCamera = vi.spyOn(camera, 'click');
    fireEvent.click(await screen.findByRole('button', { name: 'Câmera' }));
    await waitFor(() => expect(openCamera).toHaveBeenCalledOnce());
    expect(mocks.requestStamp).toHaveBeenCalledOnce();
    fireEvent.change(camera, { target: { files: [new File(['imagem'], 'captura.jpg', { type: 'image/jpeg' })] } });
    await waitFor(() => expect(mocks.optimize).toHaveBeenCalledWith(expect.any(File), expect.objectContaining({
      location: { latitude: -8.7, longitude: -63.9 },
    })));
  });

  it('não abre a câmera nem envia foto quando a localização falha', async () => {
    mocks.requestStamp.mockRejectedValue(new Error('Permita a localização para registrar a foto da câmera.'));
    const { container } = render(<FiscalNotes projectId="project-1" date="2026-11-26" canWrite />);
    const camera = container.querySelector<HTMLInputElement>('input[capture="environment"]')!;
    const openCamera = vi.spyOn(camera, 'click');
    fireEvent.click(await screen.findByRole('button', { name: 'Câmera' }));
    expect(await screen.findByText('Permita a localização para registrar a foto da câmera.')).toBeVisible();
    expect(openCamera).not.toHaveBeenCalled();
    expect(mocks.upload).not.toHaveBeenCalled();
  });

  it('mantém foto já salva quando só a prévia falha', async () => {
    mocks.upload.mockResolvedValue({ error: null });
    mocks.createSignedUrl.mockRejectedValue(new Error('Prévia indisponível'));
    mocks.upsert.mockImplementation((values: { note: string; photos: unknown[] }) => ({
      select: () => ({ single: async () => ({ data: { id: 'note-1', author_id: 'fiscal-1', ...values, updated_at: '2026-11-26T10:00:00Z' }, error: null }) }),
    }));
    render(<FiscalNotes projectId="project-1" date="2026-11-26" canWrite />);
    const gallery = await screen.findByLabelText('Adicionar fotos da fiscalização');
    fireEvent.change(gallery, { target: { files: [new File(['imagem'], 'foto.jpg', { type: 'image/jpeg' })] } });
    expect(await screen.findByRole('alert')).toHaveTextContent('Foto registrada, mas a prévia não está disponível');
    expect(mocks.upsert).toHaveBeenCalledOnce();
    expect(mocks.remove).not.toHaveBeenCalled();
  });
});
