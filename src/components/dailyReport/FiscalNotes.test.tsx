import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const mocks = vi.hoisted(() => ({
  rows: [] as Array<Record<string, unknown>>,
  write: vi.fn(),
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
      insert: mocks.write,
      update: (values: unknown) => ({ eq: () => mocks.write(values) }),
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
    localStorage.clear();
    mocks.rows = [];
    mocks.write.mockReset();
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
    const preview = await screen.findByRole('button', { name: 'Ampliar foto da fiscalização: P5' });
    await waitFor(() => expect(screen.getByRole('img', { name: 'P5' })).toHaveClass('object-contain'));
    fireEvent.click(preview);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('salva o texto somente na tabela da Fiscalização', async () => {
    const single = vi.fn().mockResolvedValue({ data: { id: 'note-1', author_id: 'fiscal-1', note: 'Verificar quadro', photos: [], updated_at: '2026-11-26T10:00:00Z' }, error: null });
    mocks.write.mockReturnValue({ select: () => ({ single }) });
    render(<FiscalNotes projectId="project-1" date="2026-11-26" canWrite />);
    const field = await screen.findByPlaceholderText('Registre o apontamento da fiscalização...');
    fireEvent.change(field, { target: { value: 'Verificar quadro' } });
    fireEvent.blur(field);
    await waitFor(() => expect(mocks.write).toHaveBeenCalledWith(
      expect.objectContaining({ project_id: 'project-1', report_date: '2026-11-26', author_id: 'fiscal-1', note: 'Verificar quadro' }),
    ));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Salvo'));
  });

  it('atualiza um apontamento existente sem reenviar sua identidade e mantém o rascunho quando o banco recusa', async () => {
    mocks.rows = [{ id: 'note-1', author_id: 'fiscal-1', note: 'Texto anterior', photos: [{ path: 'foto.jpg', caption: 'Anterior' }], updated_at: '2026-11-26T10:00:00Z' }];
    mocks.write.mockReturnValue({ select: () => ({ single: async () => ({ data: null, error: { message: 'A identidade do apontamento não pode ser alterada.' } }) }) });
    const view = render(<FiscalNotes projectId="project-1" date="2026-11-26" canWrite />);
    const field = await screen.findByDisplayValue('Texto anterior');
    fireEvent.change(field, { target: { value: 'Texto revisado' } });
    fireEvent.blur(field);
    expect(await screen.findByRole('alert')).toHaveTextContent('A identidade do apontamento não pode ser alterada.');
    expect(mocks.write).toHaveBeenCalledWith({ note: 'Texto revisado', photos: [{ path: 'foto.jpg', caption: 'Anterior' }] });
    expect(screen.queryByRole('button', { name: 'Salvar apontamento' })).not.toBeInTheDocument();
    view.unmount();
    render(<FiscalNotes projectId="project-1" date="2026-11-26" canWrite />);
    expect(await screen.findByDisplayValue('Texto revisado')).toBeInTheDocument();
  });

  it('não registra foto quando o envio ao armazenamento falha', async () => {
    mocks.upload.mockResolvedValue({ error: new Error('Falha no armazenamento') });
    render(<FiscalNotes projectId="project-1" date="2026-11-26" canWrite />);
    const input = await screen.findByLabelText('Adicionar fotos da fiscalização');
    fireEvent.change(input, { target: { files: [new File(['imagem'], 'foto.jpg', { type: 'image/jpeg' })] } });
    expect(await screen.findByRole('alert')).toHaveTextContent('Falha no armazenamento');
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it('oferece câmera e galeria separadas e salva uma legenda em cada foto fiscal', async () => {
    mocks.upload.mockResolvedValue({ error: null });
    mocks.write.mockImplementation((values: { note: string; photos: Array<{ path: string; caption: string }> }) => ({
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
    await waitFor(() => expect(mocks.write).toHaveBeenLastCalledWith(
      expect.objectContaining({ photos: [expect.objectContaining({ caption: 'Quadro da bomba P5' }), expect.objectContaining({ caption: '' })] }),
    ));
    expect(mocks.write.mock.calls[1][0]).not.toHaveProperty('created_at');
    expect(mocks.write.mock.calls[1][0]).not.toHaveProperty('project_id');
    expect(mocks.storageFrom).toHaveBeenCalledWith('daily-report-fiscal-photos');
    expect(mocks.upload).toHaveBeenCalledWith(expect.stringMatching(/^project-1\/fiscal-1\/.*\.jpg$/), expect.any(File),
      { upsert: false, contentType: 'image/jpeg' });
  });

  it('reabre texto e legenda confirmados e remove somente a foto própria após confirmação', async () => {
    mocks.rows = [{ id: 'note-1', author_id: 'fiscal-1', note: 'Texto salvo', photos: [{ path: 'project-1/fiscal-1/foto.jpg', caption: 'Foto salva' }], updated_at: '2026-11-26T10:00:00Z' }];
    mocks.remove.mockResolvedValue({ error: null });
    mocks.write.mockImplementation((values: { note: string; photos: unknown[] }) => ({
      select: () => ({ single: async () => {
        const updated = { ...mocks.rows[0], ...values };
        mocks.rows = [updated];
        return { data: updated, error: null };
      } }),
    }));
    const view = render(<FiscalNotes projectId="project-1" date="2026-11-26" canWrite />);
    const caption = await screen.findByDisplayValue('Foto salva');
    await waitFor(() => expect(screen.getByRole('img', { name: 'Foto salva' })).toHaveAttribute('src', 'https://example.test/project-1/fiscal-1/foto.jpg'));
    fireEvent.click(screen.getByRole('img', { name: 'Foto salva' }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    fireEvent.change(caption, { target: { value: 'Legenda revisada' } }); fireEvent.blur(caption);
    await waitFor(() => expect(mocks.write).toHaveBeenCalledOnce());
    view.unmount();
    render(<FiscalNotes projectId="project-1" date="2026-11-26" canWrite />);
    expect(await screen.findByDisplayValue('Legenda revisada')).toBeInTheDocument();
    expect(screen.getByDisplayValue('Texto salvo')).toBeInTheDocument();
    fireEvent.click(screen.getByTitle('Remover foto'));
    expect(mocks.remove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /^Remover$/ }));
    await waitFor(() => expect(mocks.remove).toHaveBeenCalledWith(['project-1/fiscal-1/foto.jpg']));
    expect(mocks.write).toHaveBeenLastCalledWith({ note: 'Texto salvo', photos: [] });
  });

  it('obtém GPS antes de abrir a câmera e aplica o carimbo apenas à foto capturada', async () => {
    mocks.upload.mockResolvedValue({ error: null });
    mocks.write.mockImplementation((values: { note: string; photos: unknown[] }) => ({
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
    mocks.write.mockImplementation((values: { note: string; photos: unknown[] }) => ({
      select: () => ({ single: async () => ({ data: { id: 'note-1', author_id: 'fiscal-1', ...values, updated_at: '2026-11-26T10:00:00Z' }, error: null }) }),
    }));
    render(<FiscalNotes projectId="project-1" date="2026-11-26" canWrite />);
    const gallery = await screen.findByLabelText('Adicionar fotos da fiscalização');
    fireEvent.change(gallery, { target: { files: [new File(['imagem'], 'foto.jpg', { type: 'image/jpeg' })] } });
    expect(await screen.findByRole('alert')).toHaveTextContent('Foto registrada, mas a prévia não está disponível');
    expect(mocks.write).toHaveBeenCalledOnce();
    expect(mocks.remove).not.toHaveBeenCalled();
  });
});
