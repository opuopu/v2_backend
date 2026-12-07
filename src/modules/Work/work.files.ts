import { getOrgTree } from '../../authz/orgTree';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { registerDownloadCheck } from '../File/file.service';
import { projectWhere, workScope } from './work.access';

// ADR 0033: a My Work file is opened by the uploader until it is posted, then by everyone who sees the project.
registerDownloadCheck('WORK_ATTACHMENT', async (actor, file) => {
  const row = await prisma.workItemAttachment.findUnique({
    where: { key: file.key },
    select: { item: { select: { cancelledAt: true, projectId: true } } },
  });
  if (!row) return actor.id === file.uploaderId;
  if (row.item.cancelledAt) return actor.id === file.uploaderId;
  // T-279: a file of a project the person cannot open is "not found", like the project itself. T-294: the same
  // database filter as opening the project, so an Operation member needs the assignee or helper link.
  const visible = await prisma.project.count({ where: { AND: [{ id: row.item.projectId }, projectWhere(workScope(actor, await getOrgTree()))] } });
  if (visible === 0) throw new AppError(404, 'Project not found');
  return true;
});
