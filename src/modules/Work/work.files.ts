import { getOrgTree } from '../../authz/orgTree';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { requireKept } from '../File/file.retention';
import { registerDownloadCheck } from '../File/file.service';
import { projectWhere, workScope } from './work.access';
import { notHeldError } from './work.holding';
import { isHeld, seesHeld } from './work.qcgate';

// ADR 0033: a My Work file is opened by the uploader until it is posted, then by everyone who sees the project.
registerDownloadCheck('WORK_ATTACHMENT', async (actor, file) => {
  const row = await prisma.workItemAttachment.findUnique({
    where: { key: file.key },
    select: { removedAt: true, item: { select: { cancelledAt: true, projectId: true, qcState: true, project: { select: { teamId: true, extraTeams: { select: { teamId: true } }, profile: { select: { salesTeamId: true } } } } } } },
  });
  if (!row) return actor.id === file.uploaderId;
  if (row.item.cancelledAt) return actor.id === file.uploaderId;
  // T-279: a file of a project the person cannot open is "not found", like the project itself. T-294: the same
  // database filter as opening the project, so an Operation member needs the assignee or helper link.
  // T-334 / ADR 0071 §6: a Sales member needs the project's profile held now (403 otherwise).
  const scope = workScope(actor, await getOrgTree());
  const visible = await prisma.project.count({ where: { AND: [{ id: row.item.projectId }, projectWhere(scope, { noTeam: true })] } });
  if (visible === 0) throw (await notHeldError(scope, row.item.projectId)) ?? new AppError(404, 'Project not found');
  // T-338 / ADR 0072: a file of a message held for QC is not found for anyone who may not see the message (ADR 0142:
  // a member of an extra Operation team sees it as a main-team member does).
  if (isHeld(row.item.qcState) && !seesHeld(actor, scope, { teamId: row.item.project.teamId, extraTeamIds: row.item.project.extraTeams.map((e) => e.teamId), salesTeamId: row.item.project.profile?.salesTeamId ?? null })) {
    throw new AppError(404, 'File not found');
  }
  requireKept(row.removedAt);
  return true;
});

// ADR 0103: the proof Sales added with Sent to client. Opened by the uploader, and by everyone who sees the project
// once it is on the record.
registerDownloadCheck('SENT_PROOF', async (actor, file) => {
  const row = await prisma.workEvent.findFirst({ where: { type: 'TURN_CLEARED', meta: { path: ['proof', 'key'], equals: file.key } }, select: { projectId: true, meta: true } });
  if (!row) return actor.id === file.uploaderId;
  const removed = (row.meta as { proof?: { removed?: boolean } } | null)?.proof?.removed;
  if (actor.id === file.uploaderId) {
    requireKept(removed ? 'removed' : null);
    return true;
  }
  const scope = workScope(actor, await getOrgTree());
  const visible = await prisma.project.count({ where: { AND: [{ id: row.projectId }, projectWhere(scope, { noTeam: true })] } });
  if (visible === 0) throw (await notHeldError(scope, row.projectId)) ?? new AppError(404, 'Project not found');
  requireKept(removed ? 'removed' : null);
  return true;
});
