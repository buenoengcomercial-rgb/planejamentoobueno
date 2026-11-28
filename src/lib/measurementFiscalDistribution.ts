import type { Project, Task } from '@/types/project';
import { getAllTasks } from '@/data/sampleProject';
import { detailTotal } from './productionQuantityDetails';
import { resolveObraConfig } from './obraConfig';
import { parseScheduleDate, scheduleWorkdayWeight } from './scheduleCalendar';
import { entryFor, isPeriodLocked, newMeasuredRow, transactMeasurement, type MeasurementActor, type MeasurementWorkspace } from './measurementWorkspace';
import { roundQuantity } from './physicalFinancialSchedule';

export type FiscalDistributionRow = {
  serviceId: string; item: string; description: string; building: string;
  baseBalance: number; targets: Record<number, number>; team?: string;
  dailyProductivity?: number; warnings: string[];
};
export type FiscalDistribution = { rows: FiscalDistributionRow[]; changes: number; warnings: string[] };

function normalized(value: string) { return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase(); }
function finishingService(chapter: string, path: string) { return /SINALIZACAO|EXTINTOR/.test(normalized(`${chapter} ${path}`)); }
function countable(unit: string) { return /^(UN|UND|UNID|UNIDADE|PC|PCA|PECA)$/.test(normalized(unit).replace(/[^A-Z]/g, '')); }
function workdays(start: string, end: string, project: Project) {
  const calendar = project.scheduleCalendar ?? resolveObraConfig(project);
  const date = parseScheduleDate(start);
  let total = 0;
  while (date <= parseScheduleDate(end)) {
    total += scheduleWorkdayWeight(date, calendar);
    date.setDate(date.getDate() + 1);
  }
  return total;
}
function rounded(value: number, integer: boolean) { return integer ? Math.round(value) : roundQuantity(value); }
function weighted(balance: number, weights: number[], integer: boolean) {
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  let used = 0;
  return weights.map((weight, index) => {
    const amount = index === weights.length - 1 ? roundQuantity(balance - used)
      : rounded(balance * weight / total, integer);
    used = roundQuantity(used + amount);
    return amount;
  });
}

/** An audited fiscal-draft proposal; it never changes Production or the contract. */
export function proposeFiscalDistribution(w: MeasurementWorkspace, project: Project): FiscalDistribution {
  const periods = new Map(w.periods.map(period => [period.number, period]));
  if (w.periods.length !== 11 || ![4, 5, 6, 7, 8, 9, 10, 11].every(number => {
    const period = periods.get(number);
    return period && !isPeriodLocked(period) && period.status !== 'in_review';
  })) throw Error('Confira as onze medições e seus rascunhos antes de distribuir o saldo.');
  const taskById = new Map(getAllTasks(project).map(task => [task.id, task]));
  const rows: FiscalDistributionRow[] = [];
  const warnings: string[] = [];
  let changes = 0;
  for (const service of w.services) {
    const root = service.item.split('.')[0];
    const finish = finishingService(service.chapter, service.path);
    if (!finish && root !== '4' && root !== '6') continue;
    const measuredToThird = [1, 2, 3].reduce((sum, number) => {
      const period = periods.get(number);
      if (!period) return sum;
      const frozen = period.status === 'approved' ? period.frozen?.find(line => line.service.id === service.id)?.qty : undefined;
      return sum + (frozen ?? detailTotal(entryFor(w, period.id, service.id).rows));
    }, 0);
    const baseBalance = roundQuantity(Math.max(0, service.contracted - measuredToThird));
    if (!baseBalance) continue;
    const integer = countable(service.unit);
    const rowWarnings: string[] = [];
    const targets: Record<number, number> = {};
    let dailyProductivity: number | undefined;
    if (finish) {
      for (let number = 4; number <= 10; number++) targets[number] = 0;
      targets[11] = baseBalance;
    } else {
      targets[4] = rounded(baseBalance * 0.1, integer);
      targets[5] = rounded(baseBalance * 0.1, integer);
      const remaining = roundQuantity(baseBalance - targets[4] - targets[5]);
      const task: Task | undefined = taskById.get(service.sourceTaskId ?? service.id);
      const duration = task?.operationalReschedule?.duration ?? task?.duration;
      dailyProductivity = duration && duration > 0 ? roundQuantity((task?.quantity ?? service.contracted) / duration) : undefined;
      if (!dailyProductivity || dailyProductivity <= 0) dailyProductivity = undefined;
      const conduit = /ELETRODUTO/.test(normalized(`${service.chapter} ${service.path} ${service.description}`));
      const capacities = [6, 7, 8].map(number => {
        const period = periods.get(number)!;
        return workdays(period.startDate, period.endDate, project) * (dailyProductivity ?? 1);
      });
      const bias = conduit ? [3, 2, 1] : [1, 2, 3];
      const weights = capacities.map((capacity, index) => capacity * bias[index]);
      const amounts = weighted(remaining, weights, integer);
      [6, 7, 8].forEach((number, index) => { targets[number] = amounts[index]; });
      targets[9] = 0; targets[10] = 0; targets[11] = 0;
      if (!dailyProductivity) rowWarnings.push('Produtividade não informada; divisão pelos dias úteis estimada.');
      else if (amounts.some((amount, index) => amount > capacities[index] + 1e-8)) rowWarnings.push('Equipe/produtividade insuficiente para uma das parcelas; requer reforço.');
      if (integer && (Math.abs(targets[4] - baseBalance * 0.1) > 1e-8 || Math.abs(targets[5] - baseBalance * 0.1) > 1e-8))
        rowWarnings.push('Unidade indivisível: 10% arredondado para quantidade inteira.');
    }
    const plannedTotal = roundQuantity(Object.values(targets).reduce((sum, amount) => sum + amount, 0));
    if (Math.abs(plannedTotal - baseBalance) > 1e-8) throw Error(`Saldo não conciliado: ${service.item}.`);
    for (const [number, amount] of Object.entries(targets)) {
      const period = periods.get(Number(number))!;
      const protectedQuantity = roundQuantity(entryFor(w, period.id, service.id).rows
        .filter(entry => entry.origin?.kind === 'daily' || entry.origin?.kind === 'period')
        .reduce((sum, entry) => sum + detailTotal([entry]), 0));
      if (protectedQuantity > amount + 1e-8) rowWarnings.push(`${number}ª medição: execução vinculada à Produção (${protectedQuantity}) supera a parcela proposta (${amount}).`);
      if (Math.abs(detailTotal(entryFor(w, period.id, service.id).rows) - amount) > 1e-8) changes++;
    }
    if (rowWarnings.length) warnings.push(`${service.item}: ${rowWarnings.join(' ')}`);
    rows.push({ serviceId: service.id, item: service.item, description: service.description,
      building: root === '4' ? 'Reto 1' : root === '6' ? 'Reto 4' : 'Outros prédios',
      baseBalance, targets, team: taskById.get(service.sourceTaskId ?? service.id)?.team,
      dailyProductivity, warnings: rowWarnings });
  }
  const teamLoads = new Map<string, number>();
  for (const row of rows) if (row.team && row.dailyProductivity) {
    for (let number = 4; number <= 8; number++) {
      const amount = row.targets[number] ?? 0;
      if (amount <= 0) continue;
      const key = `${row.team}:${number}`;
      teamLoads.set(key, (teamLoads.get(key) ?? 0) + amount / row.dailyProductivity);
    }
  }
  for (const [key, load] of teamLoads) {
    const [team, numberText] = key.split(':');
    const number = Number(numberText), period = periods.get(number)!;
    const capacity = workdays(period.startDate, period.endDate, project);
    if (load > capacity + 1e-8) warnings.push(`${number}ª medição · equipe ${team}: ${load.toFixed(1)} dias de carga para ${capacity.toFixed(1)} dias úteis; reforçar ou redistribuir.`);
  }
  return { rows, changes, warnings };
}

export function applyFiscalDistribution(w: MeasurementWorkspace, actor: MeasurementActor, project: Project, proposal: FiscalDistribution, maxRows = Number.POSITIVE_INFINITY) {
  const fresh = proposeFiscalDistribution(w, project);
  if (JSON.stringify(fresh) !== JSON.stringify(proposal)) throw Error('A Medição mudou desde a prévia. Confira os saldos novamente.');
  if (proposal.rows.some(row => row.warnings.some(warning => warning.includes('execução vinculada à Produção'))))
    throw Error('Há execução da Produção acima de uma parcela proposta. Concilie os itens indicados antes de aplicar.');
  const pendingRows = proposal.rows.filter(row => Object.entries(row.targets).some(([key, target]) => {
    const period = w.periods.find(period => period.number === Number(key))!;
    return Math.abs(detailTotal(entryFor(w, period.id, row.serviceId).rows) - target) > 1e-8;
  }));
  if (!pendingRows.length) return w;
  return transactMeasurement(w, actor, 'Distribuir saldo fiscal proposto', next => {
    for (const row of pendingRows.slice(0, maxRows)) for (const [key, target] of Object.entries(row.targets)) {
      const period = next.periods.find(period => period.number === Number(key))!;
      const previous = entryFor(next, period.id, row.serviceId);
      if (Math.abs(detailTotal(previous.rows) - target) <= 1e-8) continue;
      const preserved = previous.rows.filter(entry => entry.origin?.kind === 'daily' || entry.origin?.kind === 'period');
      const planned = roundQuantity(target - detailTotal(preserved));
      const replacement = { ...previous, rows: planned > 0 ? [...preserved, { ...newMeasuredRow(), origin: { kind: 'fiscal_proposal' as const }, measuredQuantity: planned,
        comment: 'Parcela proposta para a medição; conferir execução antes do envio fiscal.' }] : preserved };
      const index = next.entries.findIndex(entry => entry.measurementId === period.id && entry.serviceId === row.serviceId);
      if (index < 0) next.entries.push(replacement); else next.entries[index] = replacement;
    }
  });
}
