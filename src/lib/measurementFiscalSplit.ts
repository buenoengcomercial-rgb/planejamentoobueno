import { isPeriodLocked, measurementBulletin, type MeasurementActor, type MeasurementWorkspace } from './measurementWorkspace';
import type { Project } from '@/types/project';
import { getAllTasks } from '@/data/sampleProject';

export const FISCAL_SPLIT_ACTION = 'Desdobrar fechamento fiscal de dezembro';

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Insert the exceptional December period without moving any existing entries. */
export function splitDecemberMeasurement(w: MeasurementWorkspace, actor: MeasurementActor, id: string = crypto.randomUUID(), at = new Date().toISOString(), project?: Project): MeasurementWorkspace {
  if (!actor.canEdit || !actor.id) throw Error('Seu perfil não permite editar a Medição.');
  const periods = [...w.periods].sort((a, b) => a.number - b.number);
  if (periods.length !== 10 || periods.some((p, i) => p.number !== i + 1)) throw Error('Confira as dez medições antes do desdobramento.');
  const fourth = periods[3], fifth = periods[4], last = periods[9];
  if (fourth.startDate !== '2026-11-29' || fourth.endDate !== '2026-12-28'
    || fifth.startDate !== '2026-12-29' || last.endDate !== '2027-06-26') throw Error('As datas atuais diferem da sequência prevista. Confira a nuvem.');
  if (periods.slice(3).some(p => isPeriodLocked(p) || p.status === 'in_review' || p.originalSnapshot)) throw Error('Há medição posterior enviada ou protegida; não é possível renumerá-la.');
  if (project && getAllTasks(project).some(task => task.dailyLogs?.some(log =>
    (log.actualQuantity ?? 0) > 0 && log.measurementPeriod
      && (log.measurementPeriod.measurementId === fourth.id
        || !log.measurementPeriod.measurementId && log.measurementPeriod.number === 4))))
    throw Error('Há Produção vinculada à 4ª medição original sem dia comprovado. Concilie a divisão de dezembro antes de desdobrar.');
  if (w.services.some(service => service.availableFromNumber === 5
    || (service.additiveAdjustments ?? []).some(adjustment => adjustment.firstNumber === 5)
    || periods.slice(4).some(p =>
      (service.availableFromNumber <= p.number) !== (service.availableFromNumber <= p.number + 1)
      || (service.additiveAdjustments ?? []).some(adjustment =>
        (adjustment.firstNumber <= p.number) !== (adjustment.firstNumber <= p.number + 1))))) {
    throw Error('A renumeração alteraria a disponibilidade de um item do aditivo. Concilie a competência antes.');
  }
  if (w.periods.some(p => p.id === id)) throw Error('Identificador da nova medição já utilizado.');
  const bulletin = measurementBulletin(w, fourth.id);
  const next = structuredClone(w);
  next.periods = periods.flatMap(p => p.number === 4
    ? [{ ...p, endDate: '2026-12-14' }, {
      id, number: 5, startDate: '2026-12-15', endDate: '2026-12-28', status: 'draft' as const, bulletin,
    }]
    : [{ ...p, number: p.number >= 5 ? p.number + 1 : p.number }]);
  if (same(next.periods, w.periods)) return w;
  next.revision = w.revision + 1;
  next.audit.push({
    id: crypto.randomUUID(), at, actor: { id: actor.id, name: actor.name }, action: FISCAL_SPLIT_ACTION,
    affected: [], before: [], after: [], beforePeriods: structuredClone(w.periods), afterPeriods: structuredClone(next.periods),
  });
  return next;
}
