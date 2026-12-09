import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CustodyTerm } from '@/types/project';
import { isCustodyTermOpen } from './warehouse';
import { loadWarehouseCustodySummary, summarizeCustodyStatuses } from './warehouseCustodySummary';

const { from, version } = vi.hoisted(() => ({ from: vi.fn(), version: vi.fn() }));
vi.mock('@/integrations/supabase/client', () => ({ supabase: { from } }));
vi.mock('./warehouseProjectState', () => ({ readVersionedProjectRow: version }));

const row = (id: string, status = 'em_uso') => ({ id, project_id: 'work', status,
  due_date: '2026-01-01', returned_at: null, equipment_statuses: [] });

beforeEach(() => { from.mockReset(); version.mockReset(); version.mockResolvedValue({ data: { warehouse_version: 4 }, error: null }); });

describe('resumo de cautelas sem documentos', () => {
  it('mantém a regra dos termos legados, devoluções parciais e ocorrências', () => {
    const terms = [
      { status: 'em_uso' }, { status: 'devolvido' }, { status: 'parcial' },
      { status: 'parcial', returnedAt: '2026-01-01' }, { status: 'encerrado_com_ocorrencia' },
      { status: 'encerrado_com_ocorrencia', returnedAt: '2026-01-01' },
      { status: 'em_uso', equipments: [{ status: 'devolvido' }] },
      { status: 'parcial', equipments: [{ status: 'em_uso' }, { status: 'extraviado' }] },
    ] as CustodyTerm[];
    const summaries = terms.map((term, i) => ({ ...row(String(i), term.status), returned_at: term.returnedAt ?? null,
      equipment_statuses: term.equipments?.map(item => item.status) ?? [] }));
    expect(summarizeCustodyStatuses(summaries, '2026-12-08')).toEqual({
      open: terms.filter(isCustodyTermOpen).length, overdue: terms.filter(isCustodyTermOpen).length,
    });
    expect(summarizeCustodyStatuses([{ ...row('future'), due_date: '2027-01-01' }], '2026-12-08')).toEqual({ open: 1, overdue: 0 });
  });

  function pages(results: Array<{ data: unknown; error: unknown }>) {
    const selects: string[] = [];
    const projects: string[] = [];
    from.mockImplementation(table => {
      expect(table).toBe('warehouse_custody_summary');
      const result = results.shift();
      const query = { select: vi.fn((value: string) => { selects.push(value); return query; }),
        eq: vi.fn((_key: string, value: string) => { projects.push(value); return query; }),
        order: vi.fn(() => query), limit: vi.fn(() => query), gt: vi.fn(() => query),
        then: (resolve: (value: unknown) => void) => Promise.resolve(result).then(resolve) };
      return query;
    });
    return { selects, projects };
  }

  it('lê todas as páginas e confirma a revisão, sem selecionar data, fotos ou assinaturas', async () => {
    const calls = pages([{ data: [row('a')], error: null }, { data: [row('b', 'devolvido')], error: null }, { data: [], error: null }]);
    expect(await loadWarehouseCustodySummary('work')).toMatchObject({ open: 1, overdue: 1, version: 4 });
    expect(calls.selects).toEqual(Array(3).fill('id,status,due_date,returned_at,equipment_statuses'));
    expect(calls.projects).toEqual(['work', 'work', 'work']);
    expect(version).toHaveBeenCalledTimes(2);
  });

  it('não apresenta zero quando a consulta falha ou devolve IDs repetidos', async () => {
    pages([{ data: null, error: { message: 'timeout' } }]);
    await expect(loadWarehouseCustodySummary('work')).rejects.toMatchObject({ message: 'timeout' });
    pages([{ data: [row('a')], error: null }, { data: [row('a')], error: null }]);
    await expect(loadWarehouseCustodySummary('work')).rejects.toThrow('registros repetidos');
  });

  it('descarta o resumo parcial quando uma cautela muda durante a leitura', async () => {
    version.mockReset().mockResolvedValueOnce({ data: { warehouse_version: 4 } })
      .mockResolvedValueOnce({ data: { warehouse_version: 5 } })
      .mockResolvedValue({ data: { warehouse_version: 5 } });
    pages([{ data: [row('a')], error: null }, { data: [], error: null },
      { data: [row('a', 'devolvido')], error: null }, { data: [], error: null }]);
    expect(await loadWarehouseCustodySummary('work')).toEqual({ open: 0, overdue: 0, version: 5 });
  });
});
