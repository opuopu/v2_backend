import type { Request } from 'express';
import type { Prisma } from '../../../generated/prisma/client';
import { linesOfCategory } from '../Work/work.lines';
import { ancestorsOf, departmentKindOf, flowRoleOf, isAtOrBelow, isLive, type FlowRole } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { listBaseWhere } from '../Project/project.service';
import { extraTeamWhere, projectWhere, workScope, type WorkScope } from '../Work/work.access';
import { teamOrderWhere } from '../Work/work.orderTeam';
import { boardTeamsOf } from '../Work/work.stage';
import { ISSUE_OPEN, NO_TEAM_WHERE } from './flow.step';

// ADR 0102: who sees which orders on the version 2 screens. Nothing new is opened here: an order is listed only when
// its project already passes `projectWhere` (the rule that opens a project), and then narrowed:
//   - an Operation member (no Lead or Manager role over the team) gets only orders assigned to them, and the current
//     order of projects they help on;
//   - an Operations Manager gets an order with no team only when its one service line is theirs (2026-12-30).
// A Sales member's rows come from `projectWhere` itself: only the profiles they hold now.
//
// Every list and count is inside `baseOrderWhere`: the current KAM tab as every projects list decides it
// (`listBaseWhere`), no Cancelled order. A Maintenance project is listed like any other.
// ADR 0147: the same tab rule holds for each order, so an order last synced from an older tab (a December delivery in
// a thread that also has January orders) is never counted. An order made in the portal has no tab and stays.

export type { FlowRole };
type OW = Prisma.OrderWhereInput;
type PW = Prisma.ProjectWhereInput;

/** ADR 0147: an order synced from the tab marked Current, or made in the portal. Follows the Current flag live. */
export const currentTabOrderWhere = (): OW => ({ OR: [{ source: { isCurrent: true } }, { sourceId: null }] });

export const baseOrderWhere = (): OW => ({
  kamStatus: { not: 'CANCELLED' },
  project: listBaseWhere(),
  ...currentTabOrderWhere(),
});

/** The same team rule as the board. */
export { teamOrderWhere };

export const lineOfTeam = (tree: OrgTree, teamId: string | null): string | null => (teamId ? (ancestorsOf(tree, teamId).find((n) => n.type === 'SERVICE_LINE')?.id ?? null) : null);

/** Active Operation service lines. */
export const opsLines = (tree: OrgTree): string[] => [...tree.values()].filter((n) => n.type === 'SERVICE_LINE' && n.isActive && departmentKindOf(tree, n.id) === 'OPERATION').map((n) => n.id);

/** The Operation service lines the person manages: Head or Deputy of the line, or of the Operation department above it. */
export const managedLines = (actor: Actor, tree: OrgTree): string[] => {
  if (!isLive(actor)) return [];
  const led = actor.memberships.filter((m) => m.position !== 'MEMBER').map((m) => m.unitId);
  return opsLines(tree).filter((line) => led.some((u) => isAtOrBelow(tree, line, u)));
};

// ───────────────────────── The service line of an order with no team ─────────────────────────

export type LineMatcher = {
  /** The one service line of a project that has no team, or null when its service maps to no line or to more than one. */
  lineOf: (p: { serviceLineId: string | null; category: string | null }) => string | null;
  /** ADR 0106: every line the project may wait for. */
  linesOf: (p: { serviceLineId: string | null; category: string | null }) => string[];
  /**
   * Projects of these lines, for orders with no team (the caller adds `NO_TEAM_WHERE`); with `unknown`, also those whose
   * line cannot be known. A category that names more than one line is no line's (2026-12-30: Super Admin chooses).
   */
  where: (lines: string[], unknown: boolean) => PW;
};

/**
 * How an order with no team finds its service line: the project's own line, when an earlier team gave it one; else the
 * Operation service line named as its category (ADR 0106, work.lines.ts). Any other order is every Manager's.
 */
export const buildLineMatcher = async (tree: OrgTree): Promise<LineMatcher> => {
  const linesOf: LineMatcher['linesOf'] = (p) => (p.serviceLineId ? [p.serviceLineId] : linesOfCategory(tree, p.category));
  return {
    linesOf,
    lineOf: (p) => {
      const lines = linesOf(p);
      return lines.length === 1 ? lines[0] : null;
    },
    where: (mine, unknown) => {
      const names = (ids: string[]) => [...new Set(ids.map((id) => tree.get(id)?.name?.trim()).filter((n): n is string => !!n))];
      // Only a name one line alone carries finds that line.
      const carriers = new Map<string, number>();
      for (const id of opsLines(tree)) {
        const n = tree.get(id)?.name?.trim().toLowerCase();
        if (n) carriers.set(n, (carriers.get(n) ?? 0) + 1);
      }
      const own = names(mine).filter((n) => carriers.get(n.toLowerCase()) === 1);
      const known = names(opsLines(tree));
      return {
        OR: [
          { serviceLineId: { in: mine } },
          ...(own.length ? [{ serviceLineId: null, category: { in: own, mode: 'insensitive' as const } }] : []),
          // With no known category every such project counts. An empty object inside OR matches nothing in Prisma, so no OR then.
          ...(unknown ? [known.length ? { serviceLineId: null, OR: [{ category: null }, { category: { notIn: known, mode: 'insensitive' as const } }] } : { serviceLineId: null }] : []),
        ],
      };
    },
  };
};

/** The open issues of a person: the number of the menu and of the Open tab of the Issues page, so every screen says the same. */
export const openIssueCount = (scope: WorkScope): Promise<number> => prisma.issueEntry.count({ where: { status: { in: [...ISSUE_OPEN] }, project: projectWhere(scope, { followers: false }) } });

// ───────────────────────── The caller ─────────────────────────

export type FlowCtx = {
  actor: Actor;
  tree: OrgTree;
  now: Date;
  scope: WorkScope;
  role: FlowRole;
  /** Operation teams the person leads, manages or stands in for today (the board rule). */
  boardTeams: string[];
  /** Of those, the teams the person only stands in for today. */
  standIn: string[];
  /** Operation service lines the person manages. */
  lines: string[];
  matcher: () => Promise<LineMatcher>;
  /** The orders the person may list: `baseOrderWhere` and their own scope. */
  where: OW;
  /** The scope alone, for an order outside the lists (an older tab, a Cancelled order). */
  scopeWhere: OW;
};

export const flowCtx = async (actor: Actor, tree: OrgTree, now: Date = new Date()): Promise<FlowCtx> => {
  const scope = workScope(actor, tree);
  const boardTeams = scope.all || scope.opsTeams.size === 0 ? [] : await boardTeamsOf(actor, tree, now);
  // A member standing in for an away Leader today leads that team's screens and reads its orders (the board rule).
  const standIn = boardTeams.filter((t) => scope.opsMemberTeams.has(t));
  const plain = flowRoleOf(actor, tree);
  const role: FlowRole = plain === 'OPS_MEMBER' && standIn.length > 0 ? 'OPS_LEADER' : plain;
  const lines = managedLines(actor, tree);
  let cached: Promise<LineMatcher> | null = null;
  const matcher = () => (cached ??= buildLineMatcher(tree));

  let scopeWhere: OW = {};
  if (!scope.all) {
    const me = scope.userId;
    // The person's scope without the teams they reach only as a member: on those, only their own orders count.
    const led: WorkScope = { ...scope, opsTeams: new Set([...scope.opsTeams].filter((t) => !scope.opsMemberTeams.has(t))), opsMemberTeams: new Set() };
    // 2026-12-30: an order that needs a team is only for the Managers of its one service line; one whose service maps to
    // no line (or several) is the Super Admin's alone.
    const noTeam: OW[] = scope.opsManager ? [{ AND: [NO_TEAM_WHERE, { project: (await matcher()).where(lines, false) }] }] : [];
    const own: OW[] = me && scope.opsMemberTeams.size > 0 ? [{ assigneeId: me }, { currentFor: { some: {} }, project: { helpers: { some: { userId: me } } } }] : [];
    const usual: OW = {
      AND: [
        // Nothing the project page would refuse.
        { project: projectWhere(scope, { noTeam: true }) },
        // A Manager reaches an order that needs a team only through its line (noTeam), never through the project's team.
        { OR: [scope.opsManager ? { AND: [{ project: projectWhere(led) }, { NOT: NO_TEAM_WHERE }] } : { project: projectWhere(led) }, ...own, ...noTeam] },
      ],
    };
    // ADR 0142: the stand-in also reads the orders of projects where that team is an extra team.
    scopeWhere = standIn.length ? { OR: [usual, teamOrderWhere(standIn), { project: extraTeamWhere(standIn) }] } : usual;
  }
  return { actor, tree, now, scope, role, boardTeams, standIn, lines, matcher, scopeWhere, where: { AND: [baseOrderWhere(), scopeWhere] } };
};

export const callerOf = (req: Request) => {
  if (!req.actor || !req.orgTree) throw new AppError(401, 'You are not logged in');
  return { actor: req.actor, tree: req.orgTree };
};

/** Active Heads of these units (a team's Leader, a service line's Operations Manager), the oldest membership first. */
export const headsOf = async (unitIds: string[]): Promise<Map<string, { id: string; name: string }>> => {
  const ids = [...new Set(unitIds)];
  const out = new Map<string, { id: string; name: string }>();
  if (ids.length === 0) return out;
  const rows = await prisma.membership.findMany({
    where: { unitId: { in: ids }, position: 'HEAD', user: { accountStatus: 'ACTIVE', deletedAt: null } },
    select: { unitId: true, user: { select: { id: true, fullName: true } } },
    orderBy: [{ createdAt: 'asc' }, { userId: 'asc' }],
  });
  for (const r of rows) if (!out.has(r.unitId)) out.set(r.unitId, { id: r.user.id, name: r.user.fullName });
  return out;
};
