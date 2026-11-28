import type { Project, Task } from '@/types/project';
import { getAllTasks } from '@/data/sampleProject';
import { logToProject } from './audit';
import { replaceProjectTasksById } from './taskTree';

export function registerScheduleExtensionProposal(project: Project, actor: { id: string; name: string }, recordedAt = new Date().toISOString()): Project {
  if (!actor.id) throw Error('Identifique o responsável pela proposta de prazo.');
  const proposedEndDate = '2027-06-26';
  if (project.scheduleExtensionProposal?.proposedOperationalEndDate === proposedEndDate && project.endDate === proposedEndDate) return project;
  if (project.endDate > proposedEndDate) throw Error('O prazo operacional atual ultrapassa 26/06/2027. Confira a revisão antes de alterar.');
  const previous = project.endDate;
  const updates = new Map<string, Task>(getAllTasks(project).flatMap(task => task.operationalReschedule?.closingDeadline === previous
    ? [[task.id, { ...task, operationalReschedule: { ...task.operationalReschedule, closingDeadline: proposedEndDate } }] as const] : []));
  const next = replaceProjectTasksById(project, updates);
  const proposal = { requestedDays: 120, previousOperationalEndDate: previous,
    proposedOperationalEndDate: proposedEndDate, status: 'requested' as const, recordedAt };
  return logToProject({ ...next, endDate: proposedEndDate, scheduleExtensionProposal: proposal }, {
    userId: actor.id, userName: actor.name, entityType: 'project', entityId: project.id, action: 'updated',
    title: 'Prazo operacional proposto até 26/06/2027',
    description: 'Pedido de dilação de 120 dias registrado; aprovação contratual não informada.',
    before: { endDate: previous, proposal: project.scheduleExtensionProposal },
    after: { endDate: proposedEndDate, proposal },
  });
}
