import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { performance } from 'node:perf_hooks';
import { computeWarehouseRows, warehouseValuationForItem } from './warehouse';
import { warehousePerformanceProject } from '@/test/fixtures/warehousePerformance';

describe('cálculo do livro do Almoxarifado', () => {
  it('benchmarks the same complete ledger without changing inputs', () => {
    const project = warehousePerformanceProject();
    const original = JSON.stringify(project);
    computeWarehouseRows(project);
    const samples = Array.from({ length: 7 }, () => {
      const start = performance.now();
      computeWarehouseRows(project);
      return performance.now() - start;
    }).sort((a, b) => a - b);
    const rows = computeWarehouseRows(project);
    expect(createHash('sha256').update(JSON.stringify(rows)).digest('hex'))
      .toBe('c8f38c0ccbb5e8feeae6a16225fd133dabb0d9dfdfa95821d275cf4f770dc4be');
    console.info('WAREHOUSE_BENCHMARK', JSON.stringify({ items: 570, movements: 2191,
      medianMs: samples[3], resultHash: createHash('sha256').update(JSON.stringify(rows)).digest('hex') }));
    expect(JSON.stringify(project)).toBe(original);
    expect(rows).toHaveLength(570);
  });

  it('calcula os mesmos custos sem varrer o livro inteiro para cada material', () => {
    const project = warehousePerformanceProject(100, 1000);
    let keyReads = 0;
    project.warehouse!.movements = project.warehouse!.movements.map(movement => ({
      ...movement, get itemKey() { keyReads++; return movement.itemKey; },
    }));
    const rows = computeWarehouseRows(project);
    const readsDuringCalculation = keyReads;
    for (const row of rows) {
      const expected = warehouseValuationForItem(project.warehouse!, row.key);
      expect(row).toMatchObject({ inventoryValue: expected.incomplete ? undefined : expected.inventoryValue,
        averageUnitCost: expected.averageUnitCost, consumedCost: expected.consumedCost,
        valuationIncomplete: expected.incomplete });
    }
    expect(readsDuringCalculation).toBeLessThan(1000 * 10);
  });

  it('o resumo operacional preserva saldos e mínimos sem consultar planejamento nem valorar custos', () => {
    const project = warehousePerformanceProject(10, 100);
    const full = computeWarehouseRows(project);
    const operational = computeWarehouseRows(project, { includePlanning: false, includeValuation: false });
    expect(operational.map(row => [row.key, row.balance, row.received, row.withdrawn, row.returned, row.losses, row.underMin]))
      .toEqual(full.map(row => [row.key, row.balance, row.received, row.withdrawn, row.returned, row.losses, row.underMin]));
    expect(operational.every(row => row.inventoryValue === undefined && row.averageUnitCost === undefined)).toBe(true);
  });

  it('preserva a ordem estável, estornos, custos incompletos e novas entradas após saldo negativo', () => {
    const project = warehousePerformanceProject(2, 0);
    const base = { itemKey: 'item-0', itemDescription: 'Material 0', itemUnit: 'UN', date: '2026-09-01' };
    project.warehouse!.movements = [
      { ...base, id: 'z-entry', type: 'entrada', quantity: 10, unitPrice: 2, createdAt: '2026-09-01T01:00:00Z' },
      { ...base, id: 'a-withdrawal', type: 'retirada', quantity: 15, createdAt: '2026-09-01T01:00:00Z' },
      { ...base, id: 'b-entry', type: 'entrada', quantity: 8, unitPrice: 4, createdAt: '2026-09-02T01:00:00Z' },
      { ...base, id: 'reversed', type: 'retirada', quantity: 100, reversedById: 'reversal', createdAt: '2026-09-03T01:00:00Z' },
      { ...base, id: 'reversal', type: 'estorno', quantity: 100, reversesId: 'reversed', createdAt: '2026-09-04T01:00:00Z' },
      { ...base, itemKey: 'item-1', id: 'unknown-price', type: 'entrada', quantity: 3, createdAt: '2026-09-01T01:00:00Z' },
    ];
    const original = structuredClone(project);
    const rows = computeWarehouseRows(project);
    expect(rows[0]).toMatchObject({ balance: 3, inventoryValue: 12, averageUnitCost: 4, consumedCost: 30 });
    expect(rows[1]).toMatchObject({ balance: 3, inventoryValue: undefined, valuationIncomplete: true });
    expect(project).toEqual(original);
    const later = { ...project, warehouse: { ...project.warehouse!, movements: [
      ...project.warehouse!.movements,
      { ...base, id: 'later-return', type: 'devolucao' as const, quantity: 2, costSnapshot: 4, createdAt: '2026-09-05T01:00:00Z' },
    ] } };
    expect(computeWarehouseRows(later)[0]).toMatchObject({ balance: 5, inventoryValue: 20 });
    expect(warehouseValuationForItem(later.warehouse, 'item-0', '2026-09-02T01:00:00Z').quantity).toBe(-5);
  });
});
