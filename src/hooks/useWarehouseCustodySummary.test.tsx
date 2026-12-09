import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { loadWarehouseCustodySummary } from '@/lib/warehouseCustodySummary';
import { useWarehouseCustodySummary } from './useWarehouseCustodySummary';
vi.mock('@/lib/warehouseCustodySummary', () => ({ loadWarehouseCustodySummary: vi.fn() }));
beforeEach(() => vi.mocked(loadWarehouseCustodySummary).mockReset());

it('mostra consulta pendente e permite recuperar uma falha sem inventar zero', async () => {
  vi.mocked(loadWarehouseCustodySummary).mockRejectedValueOnce(new Error('timeout'))
    .mockResolvedValueOnce({ open: 24, overdue: 1, version: 4 });
  const { result } = renderHook(() => useWarehouseCustodySummary('work', 4, true));
  expect(result.current).toMatchObject({ value: null, loading: true });
  await waitFor(() => expect(result.current.error).toBe('timeout'));
  expect(result.current.value).toBeNull();
  act(() => result.current.retry());
  await waitFor(() => expect(result.current.value).toEqual({ open: 24, overdue: 1, version: 4 }));
});

it('ignora resposta atrasada de outra obra e consulta novamente após mudança de revisão', async () => {
  let finish!: (value: { open: number; overdue: number; version: number }) => void;
  vi.mocked(loadWarehouseCustodySummary).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
    .mockResolvedValue({ open: 2, overdue: 0, version: 5 });
  const { result, rerender } = renderHook(({ id, version }) => useWarehouseCustodySummary(id, version, true),
    { initialProps: { id: 'work-a', version: 4 } });
  rerender({ id: 'work-b', version: 5 });
  await waitFor(() => expect(result.current.value?.open).toBe(2));
  await act(async () => finish({ open: 99, overdue: 99, version: 4 }));
  expect(result.current.value?.open).toBe(2);
  rerender({ id: 'work-b', version: 6 });
  await waitFor(() => expect(loadWarehouseCustodySummary).toHaveBeenCalledTimes(3));
});
