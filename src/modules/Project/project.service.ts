import type { Prisma } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import { canAssign, canSeeNoTeamProjects, canSeeProject, salesTeamScope } from '../../authz/rules';
import type { Actor, OrgTree, Person, ProjectRef } from '../../authz/types';
import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import { safeUserSelect, toSafeUser } from '../../lib/safeUser';
import { buildMeta, getPagination } from '../../utils/pagination';
import { NOTIFICATION_TYPE } from '../Notification/notification.constant';
import { syncProjectGroupSafely } from '../Conversation/projectGroup';
import { notify } from '../Notification/notification.service';
import type { CountProjectsInput, ListProjectsInput } from './project.validation';

const FORBIDDEN = 'You are not allowed to do this';
const NOT_FOUND = 'Project not found';
const OPEN_ISSUE = ['OPEN', 'WIP', 'DISPUTE'] as const;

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
  profile: { select: { salesTeamId: true } },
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
  serviceLine: r.serviceLine,
  salesPerson: r.salesPerson ? toSafeUser(r.salesPerson) : null,
  assignees: r.assignees.map((a) => toSafeUser(a.user)),
  assignedToMe: r.assignees.some((a) => a.user.id === actorId),
  openIssues: r._count.issues,
});

type RefSource = {
  teamId: string | null;
  salesPersonId: string | null;
  profile: { salesTeamId: string | null } | null;
  assignees: { userId: string }[];
};

export const refOf = (r: RefSource): ProjectRef => ({
  teamId: r.teamId,
  salesTeamId: r.profile?.salesTeamId ?? null,
  salesPersonId: r.salesPersonId,
  assigneeIds: r.assignees.map((a) => a.userId),
  noSalesTeam: !r.profile?.salesTeamId,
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
  const salesTeamIds = salesTeamScope(actor, tree).teamIds;
  return {
    OR: [
      { teamId: { in: teamIds } },
      ...(salesTeamIds.length > 0 ? [{ profile: { salesTeamId: { in: salesTeamIds } } }] : []),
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

const listWhere = (actor: Actor, tree: OrgTree, f: CountProjectsInput): Prisma.ProjectWhereInput => ({
  AND: [
    scopeWhere(actor, tree, f),
    { source: { isCurrent: true } },
    f.includeGone ? {} : { notInSheetAt: null },
    f.teamId ? { teamId: f.teamId } : {},
    f.mine ? { assignees: { some: { userId: actor.id } } } : {},
    f.search
      ? {
          OR: [
            { orderNumber: { contains: f.search, mode: 'insensitive' } },
            { profileName: { contains: f.search, mode: 'insensitive' } },
            { clientUserId: { contains: f.search, mode: 'insensitive' } },
          ],
        }
      : {},
  ],
});

export const listProjects = async (actor: Actor, tree: OrgTree, input: ListProjectsInput) => {
  const { page, limit, skip, take } = getPagination(input);
  const where: Prisma.ProjectWhereInput = { AND: [listWhere(actor, tree, input), input.status ? { status: input.status } : {}] };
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
      profile: { select: { salesTeamId: true } },
      assignees: { select: { userId: true } },
    },
  });

export const getProject = async (actor: Actor, tree: OrgTree, id: string) => {
  const row = await prisma.project.findUnique({ where: { id }, select });
  // A project the person cannot see looks the same as one that does not exist.
  if (!row || !canSeeProject(actor, tree, refOf({ ...row, assignees: row.assignees.map((a) => ({ userId: a.user.id })) }))) {
    throw new AppError(404, NOT_FOUND);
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
  if (!project || !canSeeProject(actor, tree, refOf(project))) throw new AppError(404, NOT_FOUND);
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
  if (!project || !canSeeProject(actor, tree, refOf(project))) throw new AppError(404, NOT_FOUND);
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
