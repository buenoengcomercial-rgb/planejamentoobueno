import { expect, it } from 'vitest';
import type { Project } from '@/types/project';
import { registerScheduleExtensionProposal } from './scheduleExtensionProposal';

it('registra o pedido de 120 dias e move apenas o prazo operacional proposto', () => {
  const task = { id: 'a', name: 'Alarme', phase: 'p', startDate: '2027-05-01', duration: 5,
    dependencies: [], responsible: '', percentComplete: 0, materials: [], level: 0,
    baseline: { startDate: '2027-05-01', endDate: '2027-05-14', duration: 5 },
    operationalReschedule: { closingDeadline: '2027-05-14', startDate: '2027-05-01', endDate: '2027-05-14', duration: 5, quantity: 1, reason: 'Entrega', approvedAt: '2026-11-13' },
  } as Project['phases'][number]['tasks'][number];
  const project = { id: 'project', name: 'Obra', startDate: '2026-08-24', endDate: '2027-05-14',
    totalBudget: 100, phases: [{ id: 'p', name: 'Prédio', color: '#123', tasks: [task] }],
    contractInfo: { contractNumber: '270/2026' },
  } as Project;
  const next = registerScheduleExtensionProposal(project, { id: 'user', name: 'Engenheiro' }, '2026-11-28T12:00:00Z');
  expect(next.endDate).toBe('2027-06-26');
  expect(next.scheduleExtensionProposal).toMatchObject({ requestedDays: 120, status: 'requested', previousOperationalEndDate: '2027-05-14' });
  expect(next.phases[0].tasks[0].operationalReschedule?.closingDeadline).toBe('2027-06-26');
  expect(next.phases[0].tasks[0].baseline).toEqual(task.baseline);
  expect(next.contractInfo).toEqual(project.contractInfo);
  expect(registerScheduleExtensionProposal(next, { id: 'user', name: 'Engenheiro' })).toBe(next);
});
