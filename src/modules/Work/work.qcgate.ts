import type { Prisma, WorkQcState } from '../../../generated/prisma/client';
import type { Actor } from '../../authz/types';
import { extraTeamWhere, projectTeamIds, type ProjectSides, type WorkScope } from './work.access';

// T-338 / ADR 0072: an Operation member's Delivery is held for QC (ADR 0102: a Draft no longer is; one held earlier stays held). While it is PENDING or FAILED it never
// reaches Sales: not in the thread, history, changes, log, search, counts, notices, realtime events or AI context.
// Every read that a Sales reader can reach goes through one of the filters below. A held item also has no status
// (null) until QC passes, so every "waiting" count and timer, which all filter on status, leaves it out too.

export const HELD_STATES: readonly WorkQcState[] = ['PENDING', 'FAILED'];
export const isHeld = (s: WorkQcState | null | undefined): boolean => s === 'PENDING' || s === 'FAILED';

/** Items any reader may see: never held, or held and passed. */
export const notHeldWhere: Prisma.WorkItemWhereInput = { OR: [{ qcState: null }, { qcState: 'PASSED' }] };

/**
 * Whether the reader sees held items on this project: Super Admin, or someone on one of the project's Operation teams,
 * main or extra (ADR 0142), or a Lead or Manager above it, who is not also on its Sales team. Viewers and every Sales
 * reader never do.
 */
export const seesHeld = (actor: Actor, scope: WorkScope, p: ProjectSides): boolean => {
  if (actor.systemRole === 'SUPER_ADMIN') return true;
  if (actor.systemRole === 'VIEWER') return false;
  const ops = projectTeamIds(p).some((t) => scope.opsTeams.has(t));
  const sales = !!p.salesTeamId && scope.salesTeams.has(p.salesTeamId);
  return ops && !sales;
};

/** The item filter for one project's reads. */
export const itemGate = (sees: boolean): Prisma.WorkItemWhereInput => (sees ? {} : notHeldWhere);

/**
 * The event filter for one project's reads: a reader who may not see held items gets no event of a held item and no
 * QC send-back line (its note is for the member only).
 */
export const eventGate = (sees: boolean): Prisma.WorkEventWhereInput =>
  sees ? {} : { AND: [{ OR: [{ itemId: null }, { item: notHeldWhere }] }, { type: { not: 'QC_SENT_BACK' } }] };

/**
 * The item filter for reads across many projects: held items only on projects of the reader's Operation teams that
 * are not also their Sales teams (Super Admin: every project).
 */
export const itemGateFor = (actor: Actor, scope: WorkScope): Prisma.WorkItemWhereInput => {
  if (actor.systemRole === 'SUPER_ADMIN') return {};
  const ops = actor.systemRole === 'VIEWER' ? [] : [...scope.opsTeams].filter((t) => !scope.salesTeams.has(t));
  if (ops.length === 0) return notHeldWhere;
  return {
    OR: [
      { qcState: null },
      { qcState: 'PASSED' },
      // ADR 0142 follow-up: a project where one of those teams is an extra team counts the same.
      { project: { AND: [{ OR: [{ teamId: { in: ops } }, extraTeamWhere(ops)] }, { OR: [{ profileId: null }, { profile: { OR: [{ salesTeamId: null }, { salesTeamId: { notIn: [...scope.salesTeams] } }] } }] }] } },
    ],
  };
};
