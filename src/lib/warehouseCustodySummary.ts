import { supabase } from '@/integrations/supabase/client';
import { readVersionedProjectRow } from './warehouseProjectState';
import { withReadDeadline } from './readDeadline';
import { warehouseOperationalDate } from './warehouse';
import type { Database } from '@/integrations/supabase/types';

type Row = Database['public']['Views']['warehouse_custody_summary']['Row'];
export interface WarehouseCustodySummary { open: number; overdue: number; version: number }

export function summarizeCustodyStatuses(rows: readonly Row[], today: string) {
  let open = 0, overdue = 0;
  for (const row of rows) {
    const statuses = Array.isArray(row.equipment_statuses) ? row.equipment_statuses : [];
    const active = statuses.length ? statuses.some(status => status === 'em_uso')
      : row.status === 'em_uso' || (['parcial', 'encerrado_com_ocorrencia'].includes(row.status ?? '') && !row.returned_at);
    if (!active) continue;
    open++;
    if (row.due_date && row.due_date < today) overdue++;
  }
  return { open, overdue };
}

async function currentVersion(projectId: string) {
  const result = await readVersionedProjectRow(projectId);
  const version = result.data?.warehouse_version;
  if (result.error || !Number.isSafeInteger(version)) {
    throw result.error ?? new Error('Não foi possível conferir a versão das cautelas.');
  }
  return version!;
}

/** Separate read model: never installs partial custody records in Project or its save snapshot. */
export async function loadWarehouseCustodySummary(projectId: string): Promise<WarehouseCustodySummary> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = await currentVersion(projectId);
    const rows: Row[] = [];
    let cursor: string | undefined;
    while (true) {
      let query = supabase.from('warehouse_custody_summary')
        .select('id,status,due_date,returned_at,equipment_statuses')
        .eq('project_id', projectId).order('id').limit(500);
      if (cursor) query = query.gt('id', cursor);
      const { data, error } = await withReadDeadline(query);
      if (error) throw error;
      if (!Array.isArray(data)) throw new Error('Os contadores de cautelas não foram conferidos.');
      if (!data.length) break;
      for (const row of data) {
        if (!row.id || (cursor && row.id <= cursor)) throw new Error('A consulta de cautelas retornou registros repetidos.');
        rows.push(row as Row);
        cursor = row.id;
      }
    }
    const after = await currentVersion(projectId);
    if (before === after) return { ...summarizeCustodyStatuses(rows, warehouseOperationalDate()), version: after };
  }
  throw new Error('As cautelas mudaram durante a consulta. Tente conferir novamente.');
}
