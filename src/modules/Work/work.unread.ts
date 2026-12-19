import type { Prisma } from '../../../generated/prisma/client';
import type { Actor } from '../../authz/types';
import { prisma } from '../../lib/prisma';
import { projectWhere, type WorkScope } from './work.access';
import { itemGateFor } from './work.qcgate';

// ADR 0102 §20: the unread messages of the Messages page and its menu count. Nothing new is stored: a message is unread
// when someone else wrote it after the person last opened the project (work_project_reads). Only the last 30 days
// count, so a person who joins a team does not start with its whole past as unread. A Delivery that was held for QC
// is new from the moment it passed: Sales may have opened the order while it was still hidden from them.

export const UNREAD_DAYS = 30;

/** The messages the person may read: on a project they can open, not cancelled, and never one held for QC for Sales. */
export const readableMessages = (actor: Actor, scope: WorkScope, project: Prisma.ProjectWhereInput = {}): Prisma.WorkItemWhereInput => ({
  AND: [{ cancelledAt: null, project: { AND: [projectWhere(scope, { noTeam: true }), project] } }, itemGateFor(actor, scope)],
});

export type Unread = { count: number; lastAt: Date };

/** Unread messages per project. Projects with nothing unread are absent. */
export const unreadByProject = async (actor: Actor, scope: WorkScope, project: Prisma.ProjectWhereInput = {}, now: Date = new Date()): Promise<Map<string, Unread>> => {
  const since = new Date(now.getTime() - UNREAD_DAYS * 86_400_000);
  const items = await prisma.workItem.findMany({
    where: { AND: [readableMessages(actor, scope, project), { createdById: { not: actor.id } }, { OR: [{ createdAt: { gt: since } }, { qcState: 'PASSED', qcAt: { gt: since } }] }] },
    select: { projectId: true, createdAt: true, qcState: true, qcAt: true, qcById: true },
  });
  const out = new Map<string, Unread>();
  if (items.length === 0) return out;
  // A read before the window changes nothing, so only the recent ones are asked for.
  const reads = await prisma.workProjectRead.findMany({ where: { userId: actor.id, lastReadAt: { gt: since } }, select: { projectId: true, lastReadAt: true } });
  const readAt = new Map(reads.map((r) => [r.projectId, r.lastReadAt]));
  for (const i of items) {
    const seen = readAt.get(i.projectId);
    const at = i.qcState === 'PASSED' && i.qcAt && i.qcById !== actor.id ? i.qcAt : i.createdAt;
    if (seen && at <= seen) continue;
    const u = out.get(i.projectId);
    if (!u) out.set(i.projectId, { count: 1, lastAt: at });
    else {
      u.count++;
      if (at > u.lastAt) u.lastAt = at;
    }
  }
  return out;
};
