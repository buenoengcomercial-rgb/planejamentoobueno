import type { Project, WarehouseMovementType } from '@/types/project';
import { emptyWarehouse } from '@/lib/warehouse';

/** Synthetic, deterministic ledger with the reported size of the operational work. */
export function warehousePerformanceProject(itemCount = 570, movementCount = 2191): Project {
  const types: WarehouseMovementType[] = ['entrada', 'retirada', 'devolucao', 'ajuste_negativo'];
  return {
    id: 'warehouse-performance', name: 'Carga sintética', startDate: '2026-08-01',
    endDate: '2026-12-31', totalBudget: 0, phases: [],
    warehouse: {
      ...emptyWarehouse(),
      items: Array.from({ length: itemCount }, (_, i) => ({
        key: `item-${i}`, description: `Material ${i}`, unit: 'UN', manualItem: true,
        minStock: i % 5, plannedQuantity: 10,
      })),
      movements: Array.from({ length: movementCount }, (_, i) => ({
        id: `movement-${i}`, itemKey: `item-${i % itemCount}`, itemDescription: `Material ${i % itemCount}`,
        itemUnit: 'UN', type: types[Math.floor(i / itemCount) % types.length],
        date: '2026-09-01', createdAt: new Date(Date.UTC(2026, 8, 1, 0, 0, i)).toISOString(),
        quantity: 1 + i % 13, unitPrice: i % 19 === 0 ? undefined : 1 + i % 7,
      })),
    },
  };
}
