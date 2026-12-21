import type { Prisma } from '../../../generated/prisma/client';
import type { Actor } from '../../authz/types';
import { prisma } from '../../lib/prisma';
import { projectWhere, type WorkScope } from './work.access';
import { itemGateFor } from './work.qcgate';

// ADR 0102 §20: the unread messages of the Messages page and its menu count. Nothing new is stored: a message is unread
// when someone else wrote it after the person last opened the project (work_project_reads). Only the last 30 days
// count, so a person who joins a team does not start with its whole past as unread. A Delivery that was held for QC
// is new from the moment it passed: Sales may have opened the order while it was still hidden from them.
// Sales people change with the shift, so for them a message is also done once anyone of Sales has dealt with it: they
// wrote after it, or marked it Acknowledged, Done or Sent to client. One that was only read stays unread for the next.

export const UNREAD_DAYS = 30;

/** The messages the person may read: on a project they can open, not cancelled, and never one held for QC for Sales. */
export const readableMessages = (actor: Actor, scope: WorkScope, project: Prisma.ProjectWhereInput = {}): Prisma.WorkItemWhereInput => ({
  AND: [{ cancelledAt: null, project: { AND: [projectWhere(scope, { noTeam: true }), project] } }, itemGateFor(actor, scope)],
});

/** When a message became new to the other side: a held Delivery when it passed QC. */
const newAt = (i: { createdAt: Date; qcState: string | null; qcAt: Date | null }): Date => (i.qcState === 'PASSED' && i.qcAt ? i.qcAt : i.createdAt);

/**
 * Up to when Sales has dealt with each project: their last message, or the newest message they marked. A mark covers
 * the message it is on and those before it, never one that came in between.
 */
const salesDealtWith = async (projectIds: string[], since: Date): Promise<Map<string, Date>> => {
  const [posts, marks] = await Promise.all([
    prisma.workItem.groupBy({ by: ['projectId'], where: { projectId: { in: projectIds }, fromSide: 'SALES', cancelledAt: null, createdAt: { gt: since } }, _max: { createdAt: true } }),
    prisma.workEvent.findMany({
      where: { projectId: { in: projectIds }, type: 'TURN_CLEARED', createdAt: { gt: since }, meta: { path: ['side'], equals: 'SALES' } },
      select: { projectId: true, item: { select: { createdAt: true, qcState: true, qcAt: true } } },
    }),
  ]);
  const out = new Map<string, Date>();
  const add = (id: string, at: Date | null | undefined) => {
    const cur = out.get(id);
    if (at && (!cur || at > cur)) out.set(id, at);
  };
  for (const p of posts) add(p.projectId, p._max.createdAt);
  for (const m of marks) add(m.projectId, m.item && newAt(m.item));
  return out;
};

/** ADR 0104: a delivered BDT order is out of Messages, so nothing in it counts as unread. */
const NOT_DELIVERED_BDT = { NOT: { project: { projectKey: { startsWith: 'bdt|' }, status: 'DELIVERED' } } } satisfies Prisma.WorkItemWhereInput;

export type Unread = { count: number; lastAt: Date };

/** Unread messages per project. Projects with nothing unread are absent. */
export const unreadByProject = async (actor: Actor, scope: WorkScope, project: Prisma.ProjectWhereInput = {}, now: Date = new Date()): Promise<Map<string, Unread>> => {
  const since = new Date(now.getTime() - UNREAD_DAYS * 86_400_000);
  const items = await prisma.workItem.findMany({
    where: { AND: [readableMessages(actor, scope, project), { createdById: { not: actor.id } }, NOT_DELIVERED_BDT, { OR: [{ createdAt: { gt: since } }, { qcState: 'PASSED', qcAt: { gt: since } }] }] },
    select: { projectId: true, createdAt: true, qcState: true, qcAt: true, qcById: true },
  });
  const out = new Map<string, Unread>();
  if (items.length === 0) return out;
  // A read before the window changes nothing, so only the recent ones are asked for.
  const reads = await prisma.workProjectRead.findMany({ where: { userId: actor.id, lastReadAt: { gt: since } }, select: { projectId: true, lastReadAt: true } });
  const readAt = new Map(reads.map((r) => [r.projectId, r.lastReadAt]));
  const salesOnly = !scope.all && scope.salesTeams.size > 0 && scope.opsTeams.size === 0;
  const dealt = salesOnly ? await salesDealtWith([...new Set(items.map((i) => i.projectId))], since) : new Map<string, Date>();
  for (const i of items) {
    const seen = readAt.get(i.projectId);
    const at = i.qcById === actor.id ? i.createdAt : newAt(i);
    if (seen && at <= seen) continue;
    const done = dealt.get(i.projectId);
    if (done && at <= done) continue;
    const u = out.get(i.projectId);
    if (!u) out.set(i.projectId, { count: 1, lastAt: at });
    else {
      u.count++;
      if (at > u.lastAt) u.lastAt = at;
    }
  }
  return out;
};

/** All unread messages together. */
export const unreadTotal = (unread: Map<string, { count: number }>): number => [...unread.values()].reduce((n, u) => n + u.count, 0);
