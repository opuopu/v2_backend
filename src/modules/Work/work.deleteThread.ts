import type { Request } from 'express';
import { z } from 'zod';
import type { Prisma } from '../../../generated/prisma/client';
import { isSuperAdmin } from '../../authz/rules';
import type { Actor } from '../../authz/types';
import AppError from '../../errors/AppError';
import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import { deleteObject } from '../../lib/storage';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { SYNC_LOCK_KEY } from '../Sync/kam.sync';
import { deleteProjectRows, filesOf } from './work.bdtCleanup';
import { normaliseOrderKey } from './work.orders';

// ADR 0109: a thread made by mistake. Until one of its orders has a team, the Super Admin deletes all of it: messages,
// orders, issues, meetings and files. The KAM sheet is not touched, so Sales can create the thread again.

export const HAS_TEAM = 'This thread has a team now, so it cannot be deleted.';

/** No team on the project, nor on any of its orders. */
export const isTeamless = (teamId: string | null, orders: { deliveredByTeamId: string | null }[]): boolean => !teamId && orders.every((o) => !o.deliveredByTeamId);
const teamless = { teamId: null, orders: { none: { deliveredByTeamId: { not: null } } } } as const satisfies Prisma.ProjectWhereInput;

/** Files of its issues, meetings and group chat; the rest are in filesOf. */
const otherFiles = async (projectId: string): Promise<string[]> => {
  const [issues, shots, recordings, chat] = await Promise.all([
    prisma.issueAttachment.findMany({ where: { issue: { projectId }, removedAt: null }, select: { key: true } }),
    prisma.issueEntry.findMany({ where: { projectId, screenshotUrl: { startsWith: 'ISSUE_SCREENSHOT/' } }, select: { screenshotUrl: true } }),
    prisma.meetingRecording.findMany({ where: { meeting: { projectId } }, select: { key: true } }),
    prisma.messageAttachment.findMany({ where: { message: { conversation: { projectId } } }, select: { fileKey: true } }),
  ]);
  return [...issues.map((f) => f.key), ...shots.map((i) => i.screenshotUrl!), ...recordings.map((r) => r.key), ...chat.map((f) => f.fileKey)];
};

export const deleteThread = async (actor: Actor, projectId: string): Promise<void> => {
  if (!isSuperAdmin(actor)) throw new AppError(403, 'Only the Super Admin can delete a thread');
  // Forwarding copies a file, so every key here is this thread's own.
  const keys = [...new Set([...(await filesOf(projectId)), ...(await otherFiles(projectId))])];
  await prisma.$transaction(
    async (tx) => {
      // Giving a team, the sync and the import all take this lock, so none of them runs in the middle.
      await tx.$executeRaw`select pg_advisory_xact_lock(${SYNC_LOCK_KEY})`;
      const p = await tx.project.findUnique({ where: { id: projectId }, select: { teamId: true, projectKey: true, name: true, orders: { select: { orderKey: true, orderNumber: true, deliveredByTeamId: true } } } });
      if (!p) throw new AppError(404, 'Thread not found');
      if (!isTeamless(p.teamId, p.orders)) throw new AppError(409, HAS_TEAM);
      await tx.issueEntry.deleteMany({ where: { projectId } });
      await tx.updateRequest.deleteMany({ where: { projectId } });
      await tx.conversation.updateMany({ where: { projectId }, data: { lastMessageId: null } });
      await tx.message.deleteMany({ where: { conversation: { projectId } } });
      await tx.conversation.deleteMany({ where: { projectId } });
      await deleteProjectRows(tx, projectId, teamless);
      // The automatic KAM run reads these keys, so it does not make the thread again (deletedOrders).
      await writeAudit(tx, { entity: 'PROJECT', entityId: projectId, action: 'DELETE', actorId: actor.id, meta: { projectKey: p.projectKey, name: p.name, orderKeys: p.orders.map((o) => o.orderKey) } });
    },
    { timeout: 60_000, maxWait: 60_000 },
  );
  // After the commit: a thread that got a team meanwhile keeps its files. A file that fails is only left in storage.
  for (const key of keys) await deleteObject(key).catch((err: Error) => console.error('Removing a file of a deleted thread failed', err.message));
};

/** The orders of threads the Super Admin deleted, as "projectKey orderKey". A tab holds one month; 100 days cover it. */
export const deletedOrders = async (now: Date): Promise<Set<string>> => {
  const rows = await prisma.auditLog.findMany({ where: { entity: 'PROJECT', action: 'DELETE', createdAt: { gt: new Date(now.getTime() - 100 * 86_400_000) } }, select: { meta: true } });
  return new Set(
    rows.flatMap(({ meta }) => {
      const m = meta as { projectKey?: string; orderKeys?: string[] } | null;
      return m?.projectKey && m.orderKeys ? m.orderKeys.map((k) => `${m.projectKey} ${normaliseOrderKey(k)}`) : [];
    }),
  );
};

/** DELETE /flow/projects/:projectId */
export const deleteThreadHandler = catchAsync(async (req: Request, res) => {
  const id = z.string().uuid().safeParse(req.params.projectId);
  if (!id.success) throw new AppError(404, 'Thread not found');
  await deleteThread(req.actor!, id.data);
  sendResponse(res, { statusCode: 200, success: true, message: 'Thread deleted', data: null });
});
