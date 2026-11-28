import { describe, expect, it } from 'vitest';
import { splitDecemberMeasurement } from './measurementFiscalSplit';
import type { MeasurementWorkspace } from './measurementWorkspace';
import type { Project } from '@/types/project';

const actor = { id: 'user', name: 'Engenheiro', canEdit: true };
const dates = [
  ['2026-08-24', '2026-09-29'], ['2026-09-30', '2026-10-29'],
  ['2026-10-30', '2026-11-28'], ['2026-11-29', '2026-12-28'],
  ['2026-12-29', '2027-01-27'], ['2027-01-28', '2027-02-26'],
  ['2027-02-27', '2027-03-28'], ['2027-03-29', '2027-04-27'],
  ['2027-04-28', '2027-05-27'], ['2027-05-28', '2027-06-26'],
];
function fixture(): MeasurementWorkspace {
  return {
    schema: 1, projectId: 'project', projectName: 'Palácio Rio Madeira', revision: 12,
    backupId: 'backup', services: [{ id: 'service', item: '4.1', description: 'Eletroduto', unit: 'M', contracted: 100,
      priceNoBDI: 1, priceWithBDI: 1, bdi: 0, importedPrice: true, chapterId: 'reto-1', chapter: 'RETO 01', path: 'RETO 01', availableFromNumber: 3 }],
    periods: dates.map(([startDate, endDate], index) => ({ id: `period-${index + 1}`, number: index + 1,
      startDate, endDate, status: index === 0 ? 'in_review' as const : 'draft' as const })),
    entries: [{ projectId: 'project', measurementId: 'period-5', serviceId: 'service', rows: [{ id: 'row', formula: 'STANDARD', measuredQuantity: 4, multiplier: 0, dimensionC: 0, dimensionD: 0, comment: '', location: '' }] }],
    plans: [], audit: [], importedKeys: [],
  };
}

describe('desdobramento fiscal de dezembro', () => {
  it('insere a 5ª sem mover datas, IDs, lançamentos nem o período fiscal protegido', () => {
    const before = fixture();
    const after = splitDecemberMeasurement(before, actor, 'new-period', '2026-11-28T12:00:00Z');
    expect(after.revision).toBe(13);
    expect(after.periods).toHaveLength(11);
    expect(after.periods[0]).toEqual(before.periods[0]);
    expect(after.periods[3]).toEqual({ ...before.periods[3], endDate: '2026-12-14' });
    expect(after.periods[4]).toMatchObject({ id: 'new-period', number: 5, startDate: '2026-12-15', endDate: '2026-12-28', status: 'draft' });
    expect(after.periods.slice(5)).toEqual(before.periods.slice(4).map(p => ({ ...p, number: p.number + 1 })));
    expect(after.entries).toEqual(before.entries);
    expect(after.services).toEqual(before.services);
    expect(after.audit.at(-1)).toMatchObject({ action: 'Desdobrar fechamento fiscal de dezembro', affected: [], before: [], after: [] });
    expect(before.periods).toHaveLength(10);
  });

  it('bloqueia renumeração que altera a disponibilidade do aditivo', () => {
    const before = fixture();
    before.services[0].availableFromNumber = 6;
    expect(() => splitDecemberMeasurement(before, actor)).toThrow('disponibilidade');
  });

  it('bloqueia medição posterior protegida', () => {
    const before = fixture();
    before.periods[5].status = 'approved';
    expect(() => splitDecemberMeasurement(before, actor)).toThrow('protegida');
  });
  it('exige conciliação da Produção antiga da 4ª antes de separar dezembro', () => {
    const before = fixture();
    const project = { phases: [{ tasks: [{ id: 'task', dailyLogs: [{ id: 'log', date: '', actualQuantity: 2,
      measurementPeriod: { number: 4, startDate: '2026-11-29', endDate: '2026-12-28' } }] }] }] } as unknown as Project;
    expect(() => splitDecemberMeasurement(before, actor, undefined, undefined, project)).toThrow('Produção vinculada');
    expect(before.periods).toHaveLength(10);
  });
});
