/**
 * Cálculos financeiros puros da Planilha de Medição.
 *
 * Regra fundamental: TRUNCAR (nunca arredondar) em 2 casas decimais
 * em cada etapa intermediária — preço c/ BDI, totais por linha — antes
 * de somar totais gerais.
 */

// Reexporta do motor financeiro único (src/lib/financialEngine.ts).
// Não duplicar regras de truncamento/BDI aqui.
export { trunc2, money2, calculateUnitPriceWithBDI } from './financialEngine';
import { trunc2, money2, calculateUnitPriceWithBDI } from './financialEngine';

export interface MeasurementLineInput {
  quantityContracted: number;
  quantityPeriod: number;
  quantityPriorAccum: number;
  fiscalGlosaQuantity?: number;
  unitPriceNoBDI: number;
  bdiPercent: number;
}

export interface MeasurementLineResult {
  unitPriceNoBDI: number;
  unitPriceWithBDI: number;
  quantityCurrentAccum: number;
  quantityBalance: number;
  totalContracted: number;
  totalPeriod: number;
  totalAccumulated: number;
  totalBalance: number;
  totalContractedNoBDI: number;
  totalPeriodNoBDI: number;
  totalAccumulatedNoBDI: number;
  totalBalanceNoBDI: number;
  percentExecuted: number;
}

/** Calcula uma linha completa da planilha de medição. */
export function calculateMeasurementLine(input: MeasurementLineInput): MeasurementLineResult {
  const qtyContracted = Math.max(0, Number(input.quantityContracted) || 0);
  const qtyPeriod = Math.max(0, Number(input.quantityPeriod) || 0) + (input.fiscalGlosaQuantity ?? 0);
  const qtyPrior = Math.max(0, Number(input.quantityPriorAccum) || 0);

  const unitPriceNoBDI = trunc2(input.unitPriceNoBDI);
  const unitPriceWithBDI = calculateUnitPriceWithBDI(unitPriceNoBDI, input.bdiPercent);

  const quantityCurrentAccum = qtyPrior + qtyPeriod;
  const quantityBalance = Math.max(0, qtyContracted - quantityCurrentAccum);

  const totalContracted = trunc2(unitPriceWithBDI * qtyContracted);
  const totalPeriod = trunc2(unitPriceWithBDI * qtyPeriod);
  const totalAccumulated = trunc2(unitPriceWithBDI * quantityCurrentAccum);
  const totalBalance = Math.max(0, trunc2(totalContracted - totalAccumulated));

  const totalContractedNoBDI = trunc2(unitPriceNoBDI * qtyContracted);
  const totalPeriodNoBDI = trunc2(unitPriceNoBDI * qtyPeriod);
  const totalAccumulatedNoBDI = trunc2(unitPriceNoBDI * quantityCurrentAccum);
  const totalBalanceNoBDI = Math.max(0, trunc2(totalContractedNoBDI - totalAccumulatedNoBDI));

  const percentExecuted = qtyContracted > 0
    ? trunc2((quantityCurrentAccum / qtyContracted) * 100)
    : 0;

  return {
    unitPriceNoBDI,
    unitPriceWithBDI,
    quantityCurrentAccum,
    quantityBalance,
    totalContracted,
    totalPeriod,
    totalAccumulated,
    totalBalance,
    totalContractedNoBDI,
    totalPeriodNoBDI,
    totalAccumulatedNoBDI,
    totalBalanceNoBDI,
    percentExecuted,
  };
}

export interface MeasurementContractBasis {
  quantity: number;
  withBDI: number;
  noBDI: number;
}

type AccumulatedAmount = Pick<MeasurementLineResult, 'totalAccumulated' | 'totalAccumulatedNoBDI'>;

/** Value the contracted quantity on the approved financial basis, including
 * additive cents. Physical excess remains visible at the existing unit price. */
export function measurementAmount(quantity: number, contracted: number, total: number, unitPrice: number): number {
  if (contracted <= 0) return trunc2(unitPrice * quantity);
  if (quantity >= contracted - 1e-8)
    return money2(total + trunc2(unitPrice * Math.max(0, quantity - contracted)));
  const amount = total === trunc2(unitPrice * contracted) ? unitPrice * quantity : total * quantity / contracted;
  return trunc2(amount);
}

/** A period is the difference between two cumulative amounts. Truncate on
 * the cumulative basis so splitting the same work into periods never loses cents. */
export function reconcileMeasurementAmounts(
  line: MeasurementLineResult, contract: MeasurementContractBasis, priorQuantity: number,
  priorContract: MeasurementContractBasis = contract, frozenPrior?: AccumulatedAmount,
): MeasurementLineResult {
  const accumulated = measurementAmount(line.quantityCurrentAccum, contract.quantity, contract.withBDI, line.unitPriceWithBDI);
  const accumulatedNoBDI = measurementAmount(line.quantityCurrentAccum, contract.quantity, contract.noBDI, line.unitPriceNoBDI);
  const prior = frozenPrior?.totalAccumulated
    ?? measurementAmount(priorQuantity, priorContract.quantity, priorContract.withBDI, line.unitPriceWithBDI);
  const priorNoBDI = frozenPrior?.totalAccumulatedNoBDI
    ?? measurementAmount(priorQuantity, priorContract.quantity, priorContract.noBDI, line.unitPriceNoBDI);
  return {
    ...line, totalContracted: contract.withBDI, totalContractedNoBDI: contract.noBDI,
    totalAccumulated: accumulated, totalAccumulatedNoBDI: accumulatedNoBDI,
    totalPeriod: money2(accumulated - prior), totalPeriodNoBDI: money2(accumulatedNoBDI - priorNoBDI),
    totalBalance: Math.max(0, money2(contract.withBDI - accumulated)),
    totalBalanceNoBDI: Math.max(0, money2(contract.noBDI - accumulatedNoBDI)),
  };
}

export interface MeasurementTotals {
  totalContracted: number;
  totalPeriod: number;
  totalAccumulated: number;
  totalBalance: number;
}

/** Soma totais usando os valores já truncados de cada linha. */
export function calculateMeasurementTotals(lines: MeasurementLineResult[]): MeasurementTotals {
  const totals: MeasurementTotals = {
    totalContracted: 0,
    totalPeriod: 0,
    totalAccumulated: 0,
    totalBalance: 0,
  };
  for (const l of lines) {
    totals.totalContracted = trunc2(totals.totalContracted + l.totalContracted);
    totals.totalPeriod = trunc2(totals.totalPeriod + l.totalPeriod);
    totals.totalAccumulated = trunc2(totals.totalAccumulated + l.totalAccumulated);
    totals.totalBalance = trunc2(totals.totalBalance + l.totalBalance);
  }
  return totals;
}
