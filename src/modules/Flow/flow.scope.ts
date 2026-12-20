import type { Request } from 'express';
import type { Prisma } from '../../../generated/prisma/client';
import { ancestorsOf, departmentKindOf, flowRoleOf, isAtOrBelow, isLive, type FlowRole } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { listBaseWhere } from '../Project/project.service';
import { projectWhere, workScope, type WorkScope } from '../Work/work.access';
import { boardTeamsOf } from '../Work/work.stage';
import { ISSUE_OPEN, NO_TEAM_WHERE } from './flow.step';

// ADR 0102: who sees which orders on the version 2 screens. Nothing new is opened here: an order is listed only when
// its project already passes `projectWhere` (the rule that opens a project), and then narrowed:
//   - an Operation member (no Lead or Manager role over the team) gets only orders assigned to them, and the current
//     order of projects they help on;
//   - an Operations Manager gets an order with no team only when its service line is theirs, or cannot be known.
// A Sales member's rows come from `projectWhere` itself: only the profiles they hold now.
//
// Every list and count is inside `baseOrderWhere`: the current KAM tab as every projects list decides it
// (`listBaseWhere`), no Cancelled order, no Maintenance project.

export type { FlowRole };
type OW = Prisma.OrderWhereInput;
type PW = Prisma.ProjectWhereInput;

export const baseOrderWhere = (): OW => ({
  kamStatus: { notIn: ['CANCELLED', 'MAINTENANCE'] },
  project: { AND: [listBaseWhere(), { status: { not: 'MAINTENANCE' } }] },
});

/** The same team rule as the board: the order's Delivered By team, else the project's team. */
export const teamOrderWhere = (teams: string[]): OW => ({ OR: [{ deliveredByTeamId: { in: teams } }, { deliveredByTeamId: null, project: { teamId: { in: teams } } }] });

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

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');

export type LineMatcher = {
  /** The service line of a project that has no team, or null when it cannot be known. */
  lineOf: (p: { serviceLineId: string | null; category: string | null }) => string | null;
  /** Projects with no team that belong to one of these lines; with `unknown`, also those whose line cannot be known. */
  where: (lines: string[], unknown: boolean) => PW;
};

/**
 * How an order with no team finds its service line, in this order:
 *   1. the project's own service line, when the sheet or an earlier team gave it one;
 *   2. the Operation service line whose name is the category, or holds it, or is held by it (letters and digits only);
 *   3. the service line most projects of the same category have gone to before.
 * Three bounded queries, whatever the number of orders.
 */
export const buildLineMatcher = async (tree: OrgTree): Promise<LineMatcher> => {
  const lineIds = opsLines(tree);
  const [cats, lines] = await Promise.all([
    prisma.project.findMany({ where: { AND: [listBaseWhere(), { teamId: null, serviceLineId: null, category: { not: null } }] }, distinct: ['category'], select: { category: true } }),
    prisma.orgUnit.findMany({ where: { id: { in: lineIds } }, select: { id: true, name: true }, orderBy: { name: 'asc' } }),
  ]);
  const categories = cats.flatMap((c) => (c.category ? [c.category] : []));
  const history = categories.length
    ? await prisma.project.groupBy({ by: ['category', 'serviceLineId'], where: { category: { in: categories }, serviceLineId: { in: lineIds } }, _count: { _all: true } })
    : [];
  const byCategory = new Map<string, string>();
  for (const category of categories) {
    const key = norm(category);
    const named = key.length >= 3 ? lines.find((l) => norm(l.name) === key) ?? lines.find((l) => norm(l.name).length >= 3 && (norm(l.name).includes(key) || key.includes(norm(l.name)))) : undefined;
    if (named) {
      byCategory.set(category, named.id);
      continue;
    }
    const past = history.filter((h) => h.category === category && h.serviceLineId).sort((a, b) => b._count._all - a._count._all || String(a.serviceLineId).localeCompare(String(b.serviceLineId)));
    if (past[0]?.serviceLineId) byCategory.set(category, past[0].serviceLineId);
  }
  return {
    lineOf: (p) => p.serviceLineId ?? (p.category ? (byCategory.get(p.category) ?? null) : null),
    where: (mine, unknown) => {
      const own = categories.filter((c) => mine.includes(byCategory.get(c) ?? ''));
      const known = [...byCategory.keys()];
      return {
        teamId: null,
        OR: [
          { serviceLineId: { in: mine } },
          ...(own.length ? [{ serviceLineId: null, category: { in: own } }] : []),
          // With no known category every such project counts. An empty object inside OR matches nothing in Prisma, so no OR then.
          ...(unknown ? [known.length ? { serviceLineId: null, OR: [{ category: null }, { category: { notIn: known } }] } : { serviceLineId: null }] : []),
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
    const noTeam: OW[] = scope.opsManager ? [{ AND: [NO_TEAM_WHERE, { project: (await matcher()).where(lines, true) }] }] : [];
    const own: OW[] = me && scope.opsMemberTeams.size > 0 ? [{ assigneeId: me }, { currentFor: { some: {} }, project: { helpers: { some: { userId: me } } } }] : [];
    const usual: OW = {
      AND: [
        // Nothing the project page would refuse.
        { project: projectWhere(scope, { noTeam: true }) },
        { OR: [{ project: projectWhere(led) }, ...own, ...noTeam] },
      ],
    };
    scopeWhere = standIn.length ? { OR: [usual, teamOrderWhere(standIn)] } : usual;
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
