import type { MeasuredRow, MeasurementWorkspace } from './measurementWorkspace';

type Period = MeasurementWorkspace['periods'][number];

export function scheduleMeasurementTreatment(period: Period, cutoff?: number) {
  if (period.status === 'approved' || period.status === 'in_review') return 'measured';
  if (cutoff === undefined) return 'legacy';
  return period.number <= cutoff ? 'measured' : 'planned';
}

export function scheduleObservedDetail(row: MeasuredRow, treatment: ReturnType<typeof scheduleMeasurementTreatment>) {
  if (treatment === 'measured') return true;
  if (treatment === 'planned') return row.origin?.kind === 'daily' || row.origin?.kind === 'period';
  return row.origin?.kind !== 'fiscal_proposal';
}
