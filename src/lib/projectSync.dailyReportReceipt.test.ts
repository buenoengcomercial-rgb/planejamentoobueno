import { afterEach, expect, it, vi } from 'vitest';
import { acknowledgeDailyReportSave, setCloudSnapshot, clearCloudSnapshot, syncProjectMetadataAtomically } from './projectSync';
import type { DailyReport, Project } from '@/types/project';
vi.mock('@/integrations/supabase/client', () => ({ supabase: { rpc: vi.fn() } }));
const report = (id: string, date: string, occurrences: string) => ({ id, date, occurrences, attachments: [], teamsPresent: [], equipment: [] } as unknown as DailyReport);
const base = { id: 'diary-receipt', name: 'Obra', phases: [], dailyReports: [report('r1', '2026-12-01', 'Antes'), report('r2', '2026-11-30', 'Anterior')] } as unknown as Project;
const options = { actorId: 'actor', expectedUpdatedAt: 'v1', onConfirmed: vi.fn() };
afterEach(() => clearCloudSnapshot(base.id));
it('reproduz o bloqueio do salvamento geral e reconhece somente o Diário confirmado', async () => {
  setCloudSnapshot(base.id, base);
  const confirmed = report('r1', '2026-12-01', 'Confirmado na nuvem');
  const next = { ...base, dailyReports: [confirmed, base.dailyReports[1]] };
  await expect(syncProjectMetadataAtomically(next, 'org', options)).rejects.toThrow('Esta área exige uma operação própria');
  acknowledgeDailyReportSave(base.id, confirmed.date, confirmed);
  await expect(syncProjectMetadataAtomically(next, 'org', options)).resolves.toBe('v1');
  const otherPending = { ...next, dailyReports: [confirmed, { ...base.dailyReports[1], occurrences: 'Ainda pendente' }] };
  await expect(syncProjectMetadataAtomically(otherPending, 'org', options)).rejects.toThrow('Esta área exige uma operação própria');
});
it('uma limpeza confirmada não reconhece alterações de outras datas', async () => {
  setCloudSnapshot(base.id, base);
  acknowledgeDailyReportSave(base.id, '2026-12-01', null);
  await expect(syncProjectMetadataAtomically({ ...base, dailyReports: [base.dailyReports[1]] }, 'org', options)).resolves.toBe('v1');
});
