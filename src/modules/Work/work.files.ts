import { getOrgTree } from '../../authz/orgTree';
import { prisma } from '../../lib/prisma';
import { registerDownloadCheck } from '../File/file.service';
import { canSeeWorkProject, workScope } from './work.access';

// ADR 0033: a My Work file is opened by the uploader until it is posted, then by everyone who sees the project.
registerDownloadCheck('WORK_ATTACHMENT', async (actor, file) => {
  const row = await prisma.workItemAttachment.findUnique({
    where: { key: file.key },
    select: { item: { select: { cancelledAt: true, project: { select: { teamId: true, profile: { select: { salesTeamId: true } } } } } } },
  });
  if (!row) return actor.id === file.uploaderId;
  if (row.item.cancelledAt) return actor.id === file.uploaderId;
  const p = row.item.project;
  return canSeeWorkProject(workScope(actor, await getOrgTree()), { teamId: p.teamId, salesTeamId: p.profile?.salesTeamId ?? null });
});
