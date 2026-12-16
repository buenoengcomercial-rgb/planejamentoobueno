import { z } from 'zod';
import type { Additive, Project } from '@/types/project';
import type { MeasurementWorkspace } from './measurementWorkspace';
import type { MonthlyEdit } from './monthlyScheduleCommand';
import { buildPhysicalFinancialSchedule, MONTHLY_EPSILON } from './physicalFinancialSchedule';

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => {
  const parsed = new Date(`${value}T12:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
});
const planSchema = z.object({
  projectId: z.string(),
  measuredThrough: z.number().int().positive(),
  rows: z.array(z.object({
    eap: z.string().min(1),
    balance: z.number().finite().positive(),
    earliest: date,
    latest: date,
    allocations: z.record(z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/), z.number().finite().positive()),
  }).strict()).min(1).max(5000),
}).strict();

export function readMonthlyScheduleImport(input: unknown, project: Project, measurement: MeasurementWorkspace, additives: readonly Additive[]): MonthlyEdit[] {
  const plan = planSchema.parse(input);
  if (plan.projectId !== project.id || plan.measuredThrough !== project.uiState?.ganttMeasurementCutoff) {
    throw Error('Confira a obra e a medição selecionada como base antes de importar.');
  }
  const period = measurement.periods.find(period => period.number === plan.measuredThrough);
  if (!period) throw Error('A medição escolhida como base não foi localizada.');
  const rows = buildPhysicalFinancialSchedule(project, measurement, additives).rows;
  return plan.rows.map(row => {
    const matches = rows.filter(service => service.code === row.eap);
    if (matches.length !== 1) throw Error(`A EAP ${row.eap} está ausente ou possui duplicidade.`);
    const [service] = matches;
    const months = Object.keys(row.allocations);
    const total = Object.values(row.allocations).reduce((sum, quantity) => sum + quantity, 0);
    if (Math.abs(service.balance - row.balance) > MONTHLY_EPSILON || Math.abs(total - row.balance) > MONTHLY_EPSILON) {
      throw Error(`O saldo da EAP ${row.eap} diverge da Medição confirmada. Saldo atual: ${service.balance}.`);
    }
    if (row.earliest <= period.endDate || row.earliest > row.latest || months.some(month =>
      month < row.earliest.slice(0, 7) || month > row.latest.slice(0, 7))) {
      throw Error(`A janela de programação da EAP ${row.eap} é inválida.`);
    }
    return { serviceId: service.id, allocations: row.allocations, earliest: row.earliest, latest: row.latest };
  });
}
