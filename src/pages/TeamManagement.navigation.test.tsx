import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import TeamManagement from './TeamManagement';

const mocks = vi.hoisted(() => ({ navigate: vi.fn(), role: 'owner' }));
vi.mock('react-router-dom', async importOriginal => ({
  ...await importOriginal<typeof import('react-router-dom')>(),
  useNavigate: () => mocks.navigate,
}));
vi.mock('@/hooks/useAuth', () => ({ useAuth: () => ({ user: { id: 'user-1' }, loading: false }) }));
vi.mock('@/hooks/useOrganization', () => ({
  useOrganization: () => ({ membership: { organization: { id: 'org-1', name: 'Empresa' }, role: mocks.role }, loading: false }),
}));
vi.mock('@/lib/organizations', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/organizations')>(),
  listOrgMembers: vi.fn(async () => []),
}));
vi.mock('@/components/ConfirmDeleteDialog', () => ({ useConfirmDelete: () => ({ confirm: vi.fn(), dialog: null }) }));

afterEach(cleanup);
beforeEach(() => { mocks.navigate.mockReset(); mocks.role = 'owner'; });

describe('retorno da página de usuários', () => {
  it.each([undefined, { idx: 0 }])('volta ao trabalho quando não há entrada interna anterior (%j)', async state => {
    window.history.replaceState(state, '');
    await act(async () => { render(<TeamManagement />); });
    fireEvent.click(screen.getByRole('button', { name: 'Voltar' }));
    expect(mocks.navigate).toHaveBeenCalledWith('/', { replace: true });
    expect(mocks.navigate).not.toHaveBeenCalledWith(-1);
  });

  it('preserva o retorno à área anterior quando existe histórico interno', async () => {
    window.history.replaceState({ idx: 1 }, '');
    await act(async () => { render(<TeamManagement />); });
    fireEvent.click(screen.getByRole('button', { name: 'Voltar' }));
    expect(mocks.navigate).toHaveBeenCalledWith(-1);
  });

  it('permite sair do acesso restrito sem histórico anterior', async () => {
    mocks.role = 'viewer';
    window.history.replaceState({ idx: 0 }, '');
    await act(async () => { render(<TeamManagement />); });
    fireEvent.click(screen.getByRole('button', { name: 'Voltar' }));
    expect(mocks.navigate).toHaveBeenCalledWith('/', { replace: true });
  });
});