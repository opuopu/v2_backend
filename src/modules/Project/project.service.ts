import type { Prisma } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import { canAssign, canSeeNoTeamProjects, canSeeProject, leadsSalesTeam, salesTeamScope } from '../../authz/rules';
import type { Actor, OrgTree, Person, ProjectRef } from '../../authz/types';
import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import { safeUserSelect, toSafeUser } from '../../lib/safeUser';
import { buildMeta, getPagination } from '../../utils/pagination';
import { NOTIFICATION_TYPE } from '../Notification/notification.constant';
import { syncProjectGroupSafely } from '../Conversation/projectGroup';
import { notify } from '../Notification/notification.service';
import { workScope } from '../Work/work.access';
import { deniedProject } from '../Work/work.holding';
import type { CountProjectsInput, ListProjectsInput } from './project.validation';
import { searchTerm } from '../../utils/searchTerm';

const FORBIDDEN = 'You are not allowed to do this';
const NOT_FOUND = 'Project not found';
const OPEN_ISSUE = ['OPEN', 'WIP', 'DISPUTE'] as const;

/** T-334 / ADR 0071 §6: the profile fields `refOf` needs, with who holds the profile now. */
export const REF_PROFILE_SELECT = { select: { salesTeamId: true, holds: { where: { endedAt: null }, select: { userId: true } } } } as const;

const select = {
  id: true,
  orderNumber: true,
  orderDate: true,
  profileName: true,
  clientUserId: true,
  orderLink: true,
  instructionUrl: true,
  category: true,
  status: true,
  valueCents: true,
  deadlineAt: true,
  lastSyncedAt: true,
  notInSheetAt: true,
  teamId: true,
  salesPersonId: true,
  profile: REF_PROFILE_SELECT,
  team: { select: { id: true, name: true } },
  serviceLine: { select: { id: true, name: true } },
  salesPerson: { select: safeUserSelect },
  assignees: { select: { user: { select: safeUserSelect } } },
  _count: { select: { issues: { where: { status: { in: [...OPEN_ISSUE] } } } } },
} satisfies Prisma.ProjectSelect;

type Row = Prisma.ProjectGetPayload<{ select: typeof select }>;

const view = (r: Row, actorId: string) => ({
  id: r.id,
  orderNumber: r.orderNumber,
  orderDate: r.orderDate,
  profileName: r.profileName,
  clientUserId: r.clientUserId,
  orderLink: r.orderLink,
  instructionUrl: r.instructionUrl,
  category: r.category,
  status: r.status,
  valueCents: r.valueCents,
  deadlineAt: r.deadlineAt,
  lastSyncedAt: r.lastSyncedAt,
  notInSheetAt: r.notInSheetAt,
  team: r.team,
  // ADR 0128: the Operation team's name, for the Raise an issue project search.
  teamName: r.team?.name ?? null,
  serviceLine: r.serviceLine,
  salesPerson: r.salesPerson ? toSafeUser(r.salesPerson) : null,
  assignees: r.assignees.map((a) => toSafeUser(a.user)),
  assignedToMe: r.assignees.some((a) => a.user.id === actorId),
  openIssues: r._count.issues,
});

type RefSource = {
  teamId: string | null;
  salesPersonId: string | null;
  profile: { salesTeamId: string | null; holds?: { userId: string }[] } | null;
  assignees: { userId: string }[];
  extraTeams?: { teamId: string }[];
};


export const refOf = (r: RefSource): ProjectRef => ({
  teamId: r.teamId,
  salesTeamId: r.profile?.salesTeamId ?? null,
  salesPersonId: r.salesPersonId,
  assigneeIds: r.assignees.map((a) => a.userId),
  noSalesTeam: !r.profile?.salesTeamId,
  holderIds: r.profile?.holds?.map((h) => h.userId) ?? [],
  ...(r.extraTeams?.length ? { extraTeamIds: r.extraTeams.map((t) => t.teamId) } : {}),
});

/**
 * The projects the actor may see, as a database filter. It asks the same rule as a single project
 * (`canSeeProject`): once with nothing set for the people who see everything, then once per delivering team,
 * and adds the projects whose profile belongs to one of the actor's sales teams (ADR 0025).
 */
export const visibleWhere = (actor: Actor, tree: OrgTree): Prisma.ProjectWhereInput => {
  const none: ProjectRef = { teamId: null, salesTeamId: null, salesPersonId: null, assigneeIds: [] };
  if (canSeeProject(actor, tree, none)) return {};
  const teamIds = [...tree.values()]
    .filter((n) => n.type === 'TEAM' && canSeeProject(actor, tree, { ...none, teamId: n.id }))
    .map((n) => n.id);
  // T-334 / ADR 0071 §6: on a Sales team the person reaches only as a plain member, only profiles they hold now.
  const salesTeamIds = salesTeamScope(actor, tree).teamIds;
  const led = salesTeamIds.filter((t) => leadsSalesTeam(actor, tree, t));
  const member = salesTeamIds.filter((t) => !leadsSalesTeam(actor, tree, t));
  // ADR 0035: an Operation manager also sees the projects with no Operation team (blank Delivered By), so every
  // manager sees the same "not assigned to a team yet" list and can sync it from the sheet (E2E finding).
  const noTeam = workScope(actor, tree).opsManager;
  return {
    OR: [
      { teamId: { in: teamIds } },
      // ADR 0142: an extra Operation team of the project sees it like the main team does (same people, same rule).
      ...(teamIds.length > 0 ? [{ extraTeams: { some: { teamId: { in: teamIds } } } }] : []),
      ...(noTeam ? [{ teamId: null }] : []),
      ...(led.length > 0 ? [{ profile: { salesTeamId: { in: led } } }] : []),
      ...(member.length > 0 ? [{ profile: { salesTeamId: { in: member }, holds: { some: { userId: actor.id, endedAt: null } } } }] : []),
    ],
  };
};

// Current month only (KAM-24). Rows the sheet dropped are hidden unless asked for.
/**
 * ADR 0048: the "No team" filter - projects with no profile or whose profile has no sales team - for Super Admin,
 * the Sales Head and Sales Managers, so they can be fixed. Anyone else gets nothing.
 */
const NOTHING: Prisma.ProjectWhereInput = { id: { in: [] } };
const scopeWhere = (actor: Actor, tree: OrgTree, f: CountProjectsInput): Prisma.ProjectWhereInput =>
  f.salesTeam === 'none'
    ? canSeeNoTeamProjects(actor, tree)
      ? { OR: [{ profileId: null }, { profile: { salesTeamId: null } }] }
      : NOTHING
    : visibleWhere(actor, tree);

/**
 * T-322: what every projects list applies before its own filters: the current sheet tab only, and no row the sheet
 * dropped (unless asked for). The dashboard counts inside the same set, so a box equals the list it opens.
 */
// ADR 0040: a maintenance project made in the portal has no sheet tab and behaves like any other project, so it
// is listed and counted too.
export const listBaseWhere = (includeGone = false): Prisma.ProjectWhereInput => ({
  AND: [{ OR: [{ source: { isCurrent: true } }, { sourceId: null }] }, includeGone ? {} : { notInSheetAt: null }],
});

/**
 * ADR 0147: an order synced from the tab marked Current, or made in the portal. Every order list and count uses it,
 * next to `listBaseWhere` on its project. Follows the Current flag live; a direct link to an older order still opens.
 */
export const currentTabOrderWhere = (): Prisma.OrderWhereInput => ({ OR: [{ source: { isCurrent: true } }, { sourceId: null }] });

/** T-322: the `status=open` filter of the list: every KAM status that is not Delivered or Cancelled. */
export const OPEN_PROJECT_WHERE: Prisma.ProjectWhereInput = { status: { notIn: ['DELIVERED', 'CANCELLED'] } };

const DUE_SOON_MS = 2 * 24 * 60 * 60 * 1000;

/** ADR 0098: the sheet deadline the list shows. Delivered and Cancelled projects are never late or due. */
export const projectDueWhere = (due: 'late' | 'soon', now: Date = new Date()): Prisma.ProjectWhereInput => ({
  AND: [OPEN_PROJECT_WHERE, { deadlineAt: due === 'late' ? { lt: now } : { gte: now, lte: new Date(now.getTime() + DUE_SOON_MS) } }],
});

const CLIENT_ISSUE_OPEN = { status: 'OPEN', type: 'CLIENT_ISSUE' } as const;

/** ADR 0098: the thread rule of ADR 0070 (`groupOf` in work.threads.ts) as a filter. An open Client issue waits on Operation. */
export const projectWaitingWhere = (side: 'ops' | 'sales'): Prisma.ProjectWhereInput =>
  side === 'ops'
    ? { workOpen: true, OR: [{ threadTurn: { side: 'OPERATION' } }, { tickets: { some: CLIENT_ISSUE_OPEN } }] }
    : { workOpen: true, threadTurn: { side: 'SALES' }, tickets: { none: CLIENT_ISSUE_OPEN } };

const listWhere = (actor: Actor, tree: OrgTree, f: CountProjectsInput): Prisma.ProjectWhereInput => ({
  AND: [
    scopeWhere(actor, tree, f),
    listBaseWhere(f.includeGone),
    // T-322: a team is the project's Operation team or the Sales team of its profile. Both filters only narrow the scope above.
    f.teamId ? { OR: [{ teamId: f.teamId }, { profile: { salesTeamId: { in: [f.teamId] } } }] } : {},
    // ADR 0098: the two sides are joined with AND.
    f.opsTeamIds?.length ? { teamId: { in: f.opsTeamIds } } : {},
    f.salesTeamIds?.length ? { profile: { salesTeamId: { in: f.salesTeamIds } } } : {},
    f.operationTeam === 'none' ? { teamId: null } : {},
    f.missingAmount ? { totalValueCents: null } : {},
    f.due ? projectDueWhere(f.due) : {},
    f.waiting ? projectWaitingWhere(f.waiting) : {},
    f.mine ? { assignees: { some: { userId: actor.id } } } : {},
    searchTerm(f.search)
      ? {
          OR: [
            { orderNumber: { contains: searchTerm(f.search), mode: 'insensitive' } },
            { profileName: { contains: searchTerm(f.search), mode: 'insensitive' } },
            { clientUserId: { contains: searchTerm(f.search), mode: 'insensitive' } },
          ],
        }
      : {},
  ],
});

/** T-322: `open` is every KAM status that is not Delivered or Cancelled (the dashboard's Open projects). */
const statusWhere = (status: ListProjectsInput['status']): Prisma.ProjectWhereInput =>
  !status ? {} : status === 'open' ? OPEN_PROJECT_WHERE : { status };

export const listProjects = async (actor: Actor, tree: OrgTree, input: ListProjectsInput) => {
  const { page, limit, skip, take } = getPagination(input);
  const where: Prisma.ProjectWhereInput = { AND: [listWhere(actor, tree, input), statusWhere(input.status)] };
  const [rows, total] = await Promise.all([
    prisma.project.findMany({
      where,
      select,
      orderBy: [{ deadlineAt: { sort: 'asc', nulls: 'last' } }, { orderNumber: 'asc' }],
      skip,
      take,
    }),
    prisma.project.count({ where }),
  ]);
  return { data: rows.map((r) => view(r, actor.id)), meta: buildMeta(page, limit, total) };
};

/** How many projects sit in each status, for the grouped view (KAM-20). */
export const countProjects = async (actor: Actor, tree: OrgTree, input: CountProjectsInput) => {
  const groups = await prisma.project.groupBy({
    by: ['status'],
    where: listWhere(actor, tree, input),
    _count: { _all: true },
  });
  const counts = { NRA: 0, WIP: 0, DELIVERED: 0, REVISION: 0, ISSUES: 0, CANCELLED: 0, MAINTENANCE: 0 };
  for (const g of groups) counts[g.status] = g._count._all;
  return counts;
};

const loadRef = async (id: string) =>
  prisma.project.findUnique({
    where: { id },
    select: {
      id: true,
      teamId: true,
      salesPersonId: true,
      profile: REF_PROFILE_SELECT,
      assignees: { select: { userId: true } },
      extraTeams: { select: { teamId: true } }, // ADR 0142
    },
  });

export const getProject = async (actor: Actor, tree: OrgTree, id: string) => {
  const row = await prisma.project.findUnique({ where: { id }, select });
  // A project the person cannot see looks the same as one that does not exist.
  const noTeamForManager = !!row && !row.teamId && workScope(actor, tree).opsManager;
  if (!row || (!noTeamForManager && !canSeeProject(actor, tree, refOf({ ...row, assignees: row.assignees.map((a) => ({ userId: a.user.id })) })))) {
    throw await deniedProject(actor, tree, row ? id : null, NOT_FOUND);
  }
  return view(row, actor.id);
};

const personOf = async (userId: string): Promise<Person | null> => {
  const u = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      systemRole: true,
      accountStatus: true,
      deletedAt: true,
      memberships: { select: { unitId: true, position: true } },
    },
  });
  return u && { id: u.id, systemRole: u.systemRole, accountStatus: u.accountStatus, deleted: u.deletedAt !== null, memberships: u.memberships };
};

export const assignMember = async (actor: Actor, tree: OrgTree, projectId: string, userId: string) => {
  const project = await loadRef(projectId);
  if (!project || !canSeeProject(actor, tree, refOf(project))) throw await deniedProject(actor, tree, project ? projectId : null, NOT_FOUND);
  const assignee = await personOf(userId);
  if (!assignee) throw new AppError(404, 'Person not found');
  if (!canAssign(actor, tree, refOf(project), assignee)) throw new AppError(403, FORBIDDEN);

  const done = await prisma.$transaction(async (tx) => {
    const already = await tx.projectAssignee.findUnique({
      where: { projectId_userId: { projectId, userId } },
      select: { id: true },
    });
    if (already) return null;
    const row = await tx.projectAssignee.create({
      data: { projectId, userId, assignedById: actor.id },
      select: { id: true },
    });
    await writeAudit(tx, {
      entity: 'PROJECT_ASSIGNEE',
      entityId: row.id,
      action: 'CREATE',
      actorId: actor.id,
      changes: { projectId, userId },
    });
    return notify(tx, [userId], NOTIFICATION_TYPE.PROJECT_ASSIGNED, { projectId, assignedById: actor.id });
  });
  await done?.publish();
  if (done !== null) await syncProjectGroupSafely(projectId);
  return { assigned: done !== null };
};

export const unassignMember = async (actor: Actor, tree: OrgTree, projectId: string, userId: string) => {
  const project = await loadRef(projectId);
  if (!project || !canSeeProject(actor, tree, refOf(project))) throw await deniedProject(actor, tree, project ? projectId : null, NOT_FOUND);
  if (!canAssign(actor, tree, refOf(project))) throw new AppError(403, FORBIDDEN);

  await prisma.$transaction(async (tx) => {
    const found = await tx.projectAssignee.findUnique({
      where: { projectId_userId: { projectId, userId } },
      select: { id: true },
    });
    if (!found) throw new AppError(404, 'This person is not assigned');
    await tx.projectAssignee.delete({ where: { id: found.id } });
    await writeAudit(tx, {
      entity: 'PROJECT_ASSIGNEE',
      entityId: found.id,
      action: 'DELETE',
      actorId: actor.id,
      changes: { projectId, userId },
    });
  });
  await syncProjectGroupSafely(projectId);
};
