import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import FiscalDiary from './FiscalDiary';
vi.mock('@/lib/photoUrl', () => ({ usePhotoSrc: () => 'https://example.test/foto.jpg' }));

const mocks = vi.hoisted(() => ({
  rpc: vi.fn(),
  signOut: vi.fn(),
}));

vi.mock('@/hooks/useAuth', () => ({
  useAuth: () => ({ user: { id: 'fiscal-1', email: 'fiscal@example.com' }, signOut: mocks.signOut }),
}));
vi.mock('@/hooks/useOrganization', () => ({
  useOrganization: () => ({ membership: { role: 'fiscal', organization: { name: 'Bueno Engenharia' } } }),
}));
vi.mock('@/integrations/supabase/client', () => ({ supabase: { rpc: mocks.rpc } }));
vi.mock('@/components/dailyReport/FiscalNotes', () => ({
  FiscalNotes: () => <section aria-label="Apontamentos da fiscalização" />,
}));

function CurrentPath() {
  const location = useLocation();
  return <output data-testid="path">{location.pathname}</output>;
}

describe('Diário da Fiscalização', () => {
  it('usa a navegação da plataforma, restringe os módulos e permite trocar de obra', async () => {
    mocks.rpc.mockImplementation(async (name: string) => name === 'fiscal_diary_projects'
      ? { data: [
        { id: 'obra-1', name: 'Palácio Rio Madeira', updated_at: '2026-11-29T00:00:00Z' },
        { id: 'obra-2', name: 'Outra obra', updated_at: '2026-11-29T00:00:00Z' },
      ], error: null }
      : { data: { report: null, production: [] }, error: null });

    render(<MemoryRouter initialEntries={['/obras/obra-1/medicao']}>
      <Routes><Route path="/obras/:routeProjectId/:routeView" element={<><FiscalDiary /><CurrentPath /></>} /></Routes>
    </MemoryRouter>);

    await waitFor(() => expect(screen.getByTestId('path')).toHaveTextContent('/obras/obra-1/diario'));
    expect(screen.getByText('Bueno Engenharia')).toBeInTheDocument();
    expect(screen.getAllByText('Palácio Rio Madeira').length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'Diário de obra' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Medição' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Dashboard' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Nova obra/i })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Outra obra' }));
    await waitFor(() => expect(screen.getByTestId('path')).toHaveTextContent('/obras/obra-2/diario'));
    expect(mocks.rpc).toHaveBeenCalledWith('fiscal_diary_report', expect.objectContaining({ p_project_id: 'obra-2' }));
  });
  it('mostra a foto inteira e abre a ampliação sem oferecer edição dos registros da equipe', async () => {
    mocks.rpc.mockImplementation(async (name: string) => name === 'fiscal_diary_projects'
      ? { data: [{ id: 'obra-1', name: 'Obra', updated_at: '2026-12-01' }], error: null }
      : { data: { report: { attachments: [{ id: 'photo-1', caption: 'Foto vertical completa' }] }, production: [] }, error: null });
    render(<MemoryRouter initialEntries={['/obras/obra-1/diario']}><Routes><Route path="/obras/:routeProjectId/:routeView" element={<FiscalDiary />} /></Routes></MemoryRouter>);
    const image = await screen.findByRole('img', { name: 'Foto vertical completa' });
    expect(image).toHaveClass('object-contain');
    expect(image).not.toHaveClass('object-cover');
    fireEvent.click(screen.getByRole('button', { name: 'Ampliar foto: Foto vertical completa' }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getAllByRole('img', { name: 'Foto vertical completa' })).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Remover foto' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

});
