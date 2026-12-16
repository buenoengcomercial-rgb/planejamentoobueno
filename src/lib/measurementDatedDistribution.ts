import { z } from 'zod';
import { MONTHLY_EPSILON, roundQuantity } from './physicalFinancialSchedule';
import { detailTotal } from './productionQuantityDetails';
import { entryFor, monthlyLines, newMeasuredRow, sourceFields, transactMeasurement, type MeasuredEntry,
  type MeasuredPeriod, type MeasurementActor, type MeasurementWorkspace } from './measurementWorkspace';

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => {
  const date = new Date(`${value}T12:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
});
const schema = z.object({
  projectId: z.string(),
  rows: z.array(z.object({
    eap: z.string().min(1),
    balance: z.number().finite().nonnegative(),
    latest: day,
    installments: z.array(z.object({ date: day, quantity: z.number().finite().positive() }).strict()),
  }).strict()).min(1).max(5000),
}).strict();

const editable = (period: MeasuredPeriod) => period.number >= 5 && (period.status === 'draft' || period.status === 'generated');
const preserve = (row: MeasuredEntry['rows'][number]) => row.origin?.kind !== 'fiscal_proposal'
  && (!!row.origin?.date || !!row.origin?.logId || !!row.sharedRecordId || sourceFields.some(field => !!row[field])
    || ['daily', 'period', 'snapshot'].includes(row.origin?.kind ?? ''));

export function previewDatedMeasurementDistribution(input: unknown, workspace: MeasurementWorkspace) {
  const plan = schema.parse(input);
  if (plan.projectId !== workspace.projectId) throw Error('A programação pertence a outra obra.');
  const cutoff = workspace.periods.find(period => period.number === 4);
  if (!cutoff || ![1, 2, 3].every(number => workspace.periods.some(period => period.number === number))) {
    throw Error('Confira as quatro primeiras medições antes de aplicar.');
  }
  const fixed = new Map(monthlyLines(workspace, cutoff.id).map(line => [line.service.id, line.accumulated]));
  const periods = workspace.periods.filter(editable);
  const seen = new Set<string>();
  const rows = plan.rows.map(row => {
    if (seen.has(row.eap)) throw Error(`A EAP ${row.eap} aparece mais de uma vez.`);
    seen.add(row.eap);
    const matches = workspace.services.filter(item => item.item === row.eap);
    if (matches.length !== 1) throw Error(`A EAP ${row.eap} está ausente ou duplicada.`);
    const service = matches[0];
    const lockedFuture = workspace.periods.filter(period => period.number >= 5 && !editable(period))
      .reduce((total, period) => total + (period.frozen?.find(line => line.service.id === service.id)?.qty
        ?? detailTotal(entryFor(workspace, period.id, service.id).rows)), 0);
    const balance = roundQuantity(Math.max(0, service.contracted - (fixed.get(service.id) ?? 0) - lockedFuture));
    if (Math.abs(balance - row.balance) > MONTHLY_EPSILON
      || Math.abs(balance - row.installments.reduce((sum, part) => sum + part.quantity, 0)) > MONTHLY_EPSILON) {
      throw Error(`Saldo divergente na EAP ${row.eap}. A Medição registra saldo de ${balance} ${service.unit}.`);
    }
    const targets = new Map<string, number>();
    for (const part of row.installments) {
      const matching = periods.filter(period => part.date >= period.startDate && part.date <= period.endDate);
      if (part.date <= cutoff.endDate || part.date > row.latest || matching.length !== 1 || matching[0].number < service.availableFromNumber) {
        throw Error(`A data ${part.date} da EAP ${row.eap} está fora do prazo ou de uma medição editável.`);
      }
      const [period] = matching;
      targets.set(period.id, roundQuantity((targets.get(period.id) ?? 0) + part.quantity));
    }
    const changes = periods.flatMap(period => {
      const entry = entryFor(workspace, period.id, service.id);
      const kept = entry.rows.filter(preserve);
      const quantity = targets.get(period.id) ?? 0;
      const protectedQuantity = detailTotal(kept);
      if (protectedQuantity > quantity + MONTHLY_EPSILON) {
        throw Error(`A EAP ${row.eap} tem execução vinculada acima da previsão na ${period.number}ª medição.`);
      }
      const planned = roundQuantity(quantity - protectedQuantity);
      const existing = entry.rows.filter(item => !preserve(item));
      if (Math.abs(detailTotal(existing) - planned) <= MONTHLY_EPSILON
          && existing.every(item => item.origin?.kind === 'fiscal_proposal')) return [];
      return [{ entry, kept, planned, period: period.number }];
    });
    return { eap: row.eap, balance, changes };
  });
  return { rows, changes: rows.reduce((sum, row) => sum + row.changes.length, 0) };
}

export function applyDatedMeasurementDistribution(
  workspace: MeasurementWorkspace, actor: MeasurementActor, input: unknown,
  preview: ReturnType<typeof previewDatedMeasurementDistribution>, maxRows = 8,
) {
  const current = previewDatedMeasurementDistribution(input, workspace);
  if (JSON.stringify(current) !== JSON.stringify(preview)) throw Error('A Medição mudou desde a prévia. Confira os saldos novamente.');
  if (!current.changes) return workspace;
  return transactMeasurement(workspace, actor, 'Distribuir saldo fiscal proposto', next => {
    for (const row of current.rows.filter(item => item.changes.length).slice(0, maxRows)) {
      for (const { entry, kept, planned } of row.changes) {
        const replacement = { ...entry, rows: [...kept] };
        if (planned > 0) replacement.rows.push({ ...newMeasuredRow(), measuredQuantity: planned,
          origin: { kind: 'fiscal_proposal' }, comment: 'Previsão da competência. Conferir execução antes do envio fiscal.' });
        const index = next.entries.findIndex(item => item.measurementId === entry.measurementId && item.serviceId === entry.serviceId);
        if (index < 0) next.entries.push(replacement);
        else next.entries[index] = replacement;
      }
    }
  });
}
