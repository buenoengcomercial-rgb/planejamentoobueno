import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadInitialProject } from './projectBootstrap';
const mocks = vi.hoisted(() => ({ load: vi.fn(), draft: vi.fn() }));
vi.mock('@/lib/cloudProjects', () => ({ loadStableCloudProjectRecord: mocks.load, discardCloudProjectRecord: vi.fn(), createCloudProject: vi.fn(), generateUniqueCloudName: vi.fn(), getSampleSeed: vi.fn() }));
vi.mock('@/lib/cloudProjectDraftCore', () => ({ readStoredProjectDraft: mocks.draft }));
vi.mock('@/lib/cloudDraftIndexedDb', () => ({ preloadIndexedDbProjectDraft: vi.fn(async () => undefined) }));
vi.mock('@/lib/appUiSession', () => ({ readAppUiSession: () => null }));
const options = {
  orgId: 'org', creator: false, role: 'owner' as const, routeProjectId: 'one', initialView: 'dailyReport' as const,
  fallbackView: 'gantt' as const, canViewWarehousePanel: true, refreshCloudList: async () => [{ id: 'one', name: 'Obra', createdAt: 'v1', updatedAt: 'v1' }],
  isCancelled: () => false, onAreaSelected: vi.fn(),
};
beforeEach(() => {
  vi.useFakeTimers(); mocks.draft.mockReset();
  mocks.load.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve({ project: { id: 'one' }, updatedAt: 'v1' }), 31_000)));
});
afterEach(() => vi.useRealTimers());
it('abre o Diário com livro de estoque herdado do rascunho sem impor prazo menor que a leitura paginada', async () => {
  mocks.draft.mockReturnValue({ loadedCollections: ['dailyReports', 'warehouseMovements', 'warehouseRequisitions'] });
  const pending = loadInitialProject(options);
  await vi.advanceTimersByTimeAsync(31_100);
  await expect(pending).resolves.toMatchObject({ kind: 'opened', record: { project: { id: 'one' } } });
  expect(mocks.load).toHaveBeenCalledWith('one', expect.objectContaining({ collections: expect.arrayContaining(['dailyReports', 'warehouseMovements', 'warehouseRequisitions']) }));
});
it('preserva o prazo total de abertura quando não há livro de estoque a recuperar', async () => {
  mocks.draft.mockReturnValue({ loadedCollections: ['dailyReports'] });
  const outcome = loadInitialProject({ ...options, initialView: 'gantt' }).then(() => 'opened', error => error.message);
  await vi.advanceTimersByTimeAsync(30_100);
  expect(await outcome).toBe('O servidor demorou para responder. Tente novamente.');
});

it('também respeita a leitura paginada do Almoxarifado exigida pelo próprio Diário', async () => {
  mocks.draft.mockReturnValue(null);
  const pending = loadInitialProject(options);
  await vi.advanceTimersByTimeAsync(31_100);
  await expect(pending).resolves.toMatchObject({ kind: 'opened' });
});
