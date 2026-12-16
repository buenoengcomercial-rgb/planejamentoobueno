import { describe, expect, it } from 'vitest';
import type { Project } from '@/types/project';
import { applyFiscalDistribution, proposeFiscalDistribution } from './measurementFiscalDistribution';
import type { MeasuredService, MeasurementWorkspace } from './measurementWorkspace';
import { entryQuantity } from './measurementWorkspace';
import { buildPhysicalFinancialSchedule } from './physicalFinancialSchedule';
import { applyDatedMeasurementDistribution, previewDatedMeasurementDistribution } from './measurementDatedDistribution';

const dates = [
  ['2026-08-24', '2026-09-29'], ['2026-09-30', '2026-10-29'],
  ['2026-10-30', '2026-11-28'], ['2026-11-29', '2026-12-14'],
  ['2026-12-15', '2026-12-28'], ['2026-12-29', '2027-01-27'],
  ['2027-01-28', '2027-02-26'], ['2027-02-27', '2027-03-28'],
  ['2027-03-29', '2027-04-27'], ['2027-04-28', '2027-05-27'],
  ['2027-05-28', '2027-06-26'],
];
const service = (id: string, item: string, chapter: string, unit = 'M'): MeasuredService => ({
  id, item, description: id, unit, contracted: 100, priceNoBDI: 1, priceWithBDI: 1, bdi: 0,
  importedPrice: true, chapterId: item.split('.')[0], chapter, path: `${chapter} › ${id}`,
  sourceTaskId: id, availableFromNumber: 1,
});
const project: Project = {
  id: 'project', name: 'Obra', startDate: '2026-08-24', endDate: '2027-06-26', totalBudget: 300,
  phases: [{ id: 'phase', name: 'Incêndio', color: '#123', tasks: ['ELETRODUTO DE ALARME', 'ELETRODUTO DE ILUMINAÇÃO', 'SINALIZAÇÃO'].map((name, index) => ({
    id: ['alarm', 'light', 'sign'][index], name, phase: 'phase', startDate: '2026-11-30', duration: 20,
    dependencies: [], responsible: '', percentComplete: 0, materials: [], level: 0, quantity: 100, team: index ? 'bravo' : 'alpha',
  })) }],
};
function fixture(): MeasurementWorkspace {
  return {
    schema: 1, projectId: 'project', projectName: 'Obra', revision: 1, backupId: 'backup',
    services: [service('alarm', '4.3.1', 'INCÊNDIO - RETO 01 › ELETRODUTO (ALARME)'),
      service('light', '6.4.1', 'INCÊNDIO - RETO 04 › ELETRODUTO (ILUMINAÇÃO)'),
      service('sign', '2.9.1', 'INCÊNDIO - PALÁCIO CENTRAL › SINALIZAÇÃO DE EMERGÊNCIA', 'UN')],
    periods: dates.map(([startDate, endDate], index) => ({ id: `period-${index + 1}`, number: index + 1,
      startDate, endDate, status: index === 0 ? 'in_review' as const : 'draft' as const })),
    entries: [{ projectId: 'project', measurementId: 'period-3', serviceId: 'alarm', rows: [{ id: 'measured', formula: 'STANDARD', multiplier: 0, measuredQuantity: 20, dimensionC: 0, dimensionD: 0, comment: '', location: '' }] },
      { projectId: 'project', measurementId: 'period-4', serviceId: 'alarm', rows: [{ id: 'draft', formula: 'STANDARD', multiplier: 0, measuredQuantity: 30, dimensionC: 0, dimensionD: 0, comment: '', location: '' }] }],
    plans: [], audit: [], importedKeys: [],
  };
}

describe('distribuição das minutas fiscais', () => {
  it('distribui pela data real da competência e mantém intactas as quatro medições de base', () => {
    const before = fixture();
    const plan = { projectId: before.projectId, rows: [{ eap: '4.3.1', balance: 50, latest: '2027-01-29',
      installments: [{ date: '2026-12-28', quantity: 10 }, { date: '2026-12-29', quantity: 15 },
        { date: '2027-01-28', quantity: 25 }] }] };
    const preview = previewDatedMeasurementDistribution(plan, before);
    const after = applyDatedMeasurementDistribution(before, { id: 'user', name: 'Engenheiro', canEdit: true }, plan, preview);
    expect(after.periods).toEqual(before.periods);
    expect(after.entries.filter(entry => ['period-1','period-2','period-3','period-4'].includes(entry.measurementId))).toEqual(before.entries);
    expect([5, 6, 7].map(number => entryQuantity(after, `period-${number}`, 'alarm'))).toEqual([10, 15, 25]);
    expect(previewDatedMeasurementDistribution(plan, after).changes).toBe(0);
    plan.rows[0].installments[0].date = '2026-12-14';
    expect(() => previewDatedMeasurementDistribution(plan, before)).toThrow(/fora do prazo/);
  });

  it('rejeita uma previsão que apagaria execução vinculada em um rascunho', () => {
    const before = fixture();
    before.entries.push({ projectId: before.projectId, measurementId: 'period-5', serviceId: 'alarm', rows: [{
      ...before.entries[0].rows[0], measuredQuantity: 12, origin: { kind: 'daily', date: '2026-12-21', logId: 'actual' },
    }] });
    const plan = { projectId: before.projectId, rows: [{ eap: '4.3.1', balance: 50, latest: '2027-01-29',
      installments: [{ date: '2027-01-27', quantity: 50 }] }] };
    expect(() => previewDatedMeasurementDistribution(plan, before)).toThrow(/execução vinculada/);
  });
  it('confirma lotes pequenos sem perder saldos nem repetir parcelas', () => {
    let current = fixture();
    const actor = { id: 'user', name: 'Engenheiro', canEdit: true };
    const initial = proposeFiscalDistribution(current, project);
    let commits = 0;
    while (proposeFiscalDistribution(current, project).changes) {
      current = applyFiscalDistribution(current, actor, project, proposeFiscalDistribution(current, project), 1);
      commits++;
      expect(commits).toBeLessThanOrEqual(initial.rows.length);
    }
    expect(commits).toBe(3);
    expect(current.audit).toHaveLength(commits);
    expect(entryQuantity(current, 'period-3', 'alarm')).toBe(20);
    expect(entryQuantity(current, 'period-4', 'alarm')).toBe(8);
    expect(entryQuantity(current, 'period-11', 'sign')).toBe(100);
  });
  it('aplica 10% do saldo por item na 4ª e 5ª e prioriza eletrodutos na 6ª', () => {
    const before = fixture();
    const proposal = proposeFiscalDistribution(before, project);
    const alarm = proposal.rows.find(row => row.serviceId === 'alarm')!;
    const light = proposal.rows.find(row => row.serviceId === 'light')!;
    expect(alarm.baseBalance).toBe(80);
    expect(alarm.targets[4]).toBe(8);
    expect(alarm.targets[5]).toBe(8);
    expect(light.targets[4]).toBe(10);
    expect(light.targets[5]).toBe(10);
    expect(alarm.targets[6]).toBeGreaterThan(alarm.targets[8]);
    expect(alarm.targets[6] + alarm.targets[7] + alarm.targets[8]).toBe(64);
    expect(proposal.rows.find(row => row.serviceId === 'sign')?.targets[11]).toBe(100);
    const after = applyFiscalDistribution(before, { id: 'user', name: 'Engenheiro', canEdit: true }, project, proposal);
    expect(entryQuantity(after, 'period-4', 'alarm')).toBe(8);
    expect(entryQuantity(after, 'period-5', 'alarm')).toBe(8);
    expect(entryQuantity(after, 'period-11', 'sign')).toBe(100);
    expect(entryQuantity(after, 'period-3', 'alarm')).toBe(20);
    expect(after.audit.at(-1)?.before.find(entry => entry.measurementId === 'period-4' && entry.serviceId === 'alarm')?.rows[0].measuredQuantity).toBe(30);
    expect(before.entries.find(entry => entry.measurementId === 'period-4')?.rows[0].measuredQuantity).toBe(30);
    const financial = buildPhysicalFinancialSchedule(project, after, []);
    const alarmView = financial.rows.find(row => row.id === 'alarm')!;
    expect(alarmView.measured['2026-12']).toBeUndefined();
    expect(alarmView.planned['2026-12'].quantity).toBe(16);
    expect(alarmView.balance).toBe(80);
    expect(financial.rows.find(row => row.id === 'sign')?.planned['2027-06'].quantity).toBe(100);
  });

  it('recusa aplicação se as quantidades mudaram após a prévia', () => {
    const before = fixture();
    const preview = proposeFiscalDistribution(before, project);
    before.services[0].contracted = 90;
    expect(() => applyFiscalDistribution(before, { id: 'user', name: 'Engenheiro', canEdit: true }, project, preview)).toThrow('mudou');
  });
  it('preserva parcelas originadas da Produção e bloqueia meta inferior ao já executado', () => {
    const before = fixture();
    before.entries.find(entry => entry.measurementId === 'period-4')!.rows = [{
      ...before.entries.find(entry => entry.measurementId === 'period-4')!.rows[0],
      measuredQuantity: 3, origin: { kind: 'period', logId: 'production-4', originalRowId: 'row-4' },
    }];
    const proposal = proposeFiscalDistribution(before, project);
    const after = applyFiscalDistribution(before, { id: 'user', name: 'Engenheiro', canEdit: true }, project, proposal);
    const rows = after.entries.find(entry => entry.measurementId === 'period-4')!.rows;
    expect(rows.find(row => row.origin?.kind === 'period')?.measuredQuantity).toBe(3);
    expect(rows.find(row => row.origin?.kind === 'fiscal_proposal')?.measuredQuantity).toBe(5);
    before.entries.find(entry => entry.measurementId === 'period-4')!.rows[0].measuredQuantity = 9;
    const blocked = proposeFiscalDistribution(before, project);
    expect(() => applyFiscalDistribution(before, { id: 'user', name: 'Engenheiro', canEdit: true }, project, blocked)).toThrow('Produção');
  });
});
