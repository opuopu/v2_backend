import { z } from 'zod';
import type { Prisma } from '../../../generated/prisma/client';
import {
  canSeeIssue,
  departmentKindOf,
  isSalesMember,
  isWriter,
  manages,
} from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { stripTags } from '../../lib/sanitize';
import {
  NOTIFICATION_TYPE,
  type NotificationType,
} from '../Notification/notification.constant';
import { notify } from '../Notification/notification.service';
import {
  checkIssueFiles,
  ISSUE_FILE_NEEDED,
  issueFilesSchema,
  saveIssueFiles,
} from './issue.files';

// ADR 0128: an issue raised from the Issues page for a project that is not in the portal. It goes to the managers of
// the service line picked; a manager (or the Super Admin) gives it to a team, and that team's Lead gives it to members.

const FORBIDDEN = 'You are not allowed to do this';
const NOT_FOUND = 'Issue not found';
const CLOSED = ['RESOLVED', 'CANCELLED'];
export const OFF_PORTAL_ORDER = 'Not in portal';

const REASONS = [
  'LONG_NO_UPDATE',
  'CLIENT_MAY_CANCEL',
  'CLIENT_UNHAPPY',
  'DEADLINE_AT_RISK',
  'CUSTOM',
] as const;
const REASON_TEXT: Record<(typeof REASONS)[number], string> = {
  LONG_NO_UPDATE: 'Long time no update',
  CLIENT_MAY_CANCEL: 'Client may cancel',
  CLIENT_UNHAPPY: 'Client is unhappy',
  DEADLINE_AT_RISK: 'Deadline at risk',
  CUSTOM: 'Custom',
};

export const raiseWithoutProjectSchema = z.object({
  serviceLineId: z.string().uuid(),
  clientName: z.string().trim().min(1, 'Enter the client name').max(200),
  reason: z.enum(REASONS),
  remarks: z.string().max(2000).optional(),
  attachments: issueFilesSchema,
});
export const assignTeamSchema = z.object({ teamId: z.string().uuid() });
export const assignMembersSchema = z.object({
  userIds: z
    .array(z.string().uuid())
    .min(1, 'Pick at least one member')
    .max(50),
});

/** The fields of an issue the rules below read. `members` is the people a Lead gave it to. */
export type OffRow = {
  offPortal: boolean;
  status: string;
  serviceLineId: string;
  teamId: string | null;
  createdById: string;
  members?: { userId: string }[] | null;
};

const memberIds = (r: Pick<OffRow, 'members'>): string[] =>
  (r.members ?? []).map((m) => m.userId);

// ───────────────────────── Rules ─────────────────────────

/** Sales people and the Super Admin raise an issue without a project. */
export const canRaiseWithoutProject = (actor: Actor, tree: OrgTree): boolean =>
  isWriter(actor) &&
  (actor.systemRole === 'SUPER_ADMIN' || isSalesMember(actor, tree));

/** Head or Deputy of the team itself: its Lead. */
export const leadsTeam = (actor: Actor, teamId: string | null): boolean =>
  !!teamId &&
  actor.memberships.some((m) => m.unitId === teamId && m.position !== 'MEMBER');

/** A manager of the service line: Head or Deputy of it or of a unit above it (the Super Admin counts too). */
export const managesLine = (
  actor: Actor,
  tree: OrgTree,
  lineId: string,
): boolean => manages(actor, tree, lineId);

/** The usual no-project rule (Super Admin, Viewer, raiser, Sales Head, the line's manager), plus the assigned team's Lead and members. */
export const canSeeOffPortal = (
  actor: Actor,
  tree: OrgTree,
  r: OffRow,
): boolean =>
  canSeeIssue(
    actor,
    tree,
    { teamId: r.teamId, serviceLineId: r.serviceLineId, project: null },
    r.createdById,
  ) ||
  (actor.accountStatus === 'ACTIVE' &&
    !actor.deleted &&
    (leadsTeam(actor, r.teamId) || memberIds(r).includes(actor.id)));

export const canAssignTeam = (
  actor: Actor,
  tree: OrgTree,
  r: OffRow,
): boolean =>
  r.offPortal &&
  !r.teamId &&
  !CLOSED.includes(r.status) &&
  isWriter(actor) &&
  managesLine(actor, tree, r.serviceLineId);

export const canAssignMembers = (actor: Actor, r: OffRow): boolean =>
  r.offPortal &&
  !!r.teamId &&
  !CLOSED.includes(r.status) &&
  isWriter(actor) &&
  leadsTeam(actor, r.teamId);

/**
 * Status changes on an issue without a project: the line's manager, the Super Admin and the assigned team's Lead move
 * it to any status; an assigned member only starts work (Open to WIP); the raiser may cancel it while it is Open.
 */
export const offPortalMayChange = (
  actor: Actor,
  tree: OrgTree,
  r: OffRow,
  to?: string,
): boolean => {
  if (!isWriter(actor) || !canSeeOffPortal(actor, tree, r)) return false;
  if (actor.systemRole === 'SUPER_ADMIN') return true;
  if (managesLine(actor, tree, r.serviceLineId) || leadsTeam(actor, r.teamId))
    return true;
  if (
    r.createdById === actor.id &&
    r.status === 'OPEN' &&
    (to === undefined || to === 'CANCELLED')
  )
    return true;
  // 2026-12-31: an assigned Operation member moves it to any status.
  return memberIds(r).includes(actor.id);
};

/** The Issues list filter for issues without a project the person may see; null when none can show. */
export const offPortalWhere = (
  actor: Actor,
  tree: OrgTree,
  teamIds: string[],
): Prisma.IssueEntryWhereInput | null => {
  if (actor.accountStatus !== 'ACTIVE' || actor.deleted) return null;
  const team: Prisma.IssueEntryWhereInput = teamIds.length
    ? { teamId: { in: teamIds } }
    : {};
  const all =
    actor.systemRole === 'SUPER_ADMIN' ||
    actor.systemRole === 'VIEWER' ||
    actor.memberships.some(
      (m) =>
        m.position === 'HEAD' &&
        tree.get(m.unitId)?.type === 'DEPARTMENT' &&
        tree.get(m.unitId)?.departmentKind === 'SALES',
    );
  if (all) return { AND: [{ offPortal: true }, team] };
  const lines = [...tree.values()]
    .filter((n) => n.type === 'SERVICE_LINE' && managesLine(actor, tree, n.id))
    .map((n) => n.id);
  const led = actor.memberships
    .filter(
      (m) => m.position !== 'MEMBER' && tree.get(m.unitId)?.type === 'TEAM',
    )
    .map((m) => m.unitId);
  const or: Prisma.IssueEntryWhereInput[] = [
    { createdById: actor.id },
    { members: { some: { userId: actor.id } } },
  ];
  if (lines.length) or.push({ serviceLineId: { in: lines } });
  if (led.length) or.push({ teamId: { in: led } });
  return { AND: [{ offPortal: true }, { OR: or }, team] };
};

// ───────────────────────── People ─────────────────────────

type Person = { id: string; fullName: string };
const live = { accountStatus: 'ACTIVE', deletedAt: null } as const;

/** The Heads and Deputies of each service line: the managers who get its issues. */
const lineManagers = async (
  lineIds: string[],
): Promise<Map<string, Person[]>> => {
  const rows = lineIds.length
    ? await prisma.membership.findMany({
        where: {
          unitId: { in: lineIds },
          position: { in: ['HEAD', 'DEPUTY'] },
          user: live,
        },
        select: {
          unitId: true,
          user: { select: { id: true, fullName: true } },
        },
      })
    : [];
  const out = new Map<string, Person[]>();
  for (const r of rows)
    out.set(r.unitId, [...(out.get(r.unitId) ?? []), r.user]);
  return out;
};

/** The Lead (Head, else Deputy) of each team, by name. */
export const teamLeads = async (
  teamIds: string[],
): Promise<Map<string, Person>> => {
  const rows = teamIds.length
    ? await prisma.membership.findMany({
        where: {
          unitId: { in: teamIds },
          position: { in: ['HEAD', 'DEPUTY'] },
          user: live,
        },
        select: {
          unitId: true,
          position: true,
          user: { select: { id: true, fullName: true } },
        },
      })
    : [];
  const out = new Map<string, Person>();
  for (const r of rows
    .filter((x) => x.position === 'HEAD')
    .concat(rows.filter((x) => x.position !== 'HEAD')))
    if (!out.has(r.unitId)) out.set(r.unitId, r.user);
  return out;
};

const isOpsLine = (tree: OrgTree, id: string): boolean => {
  const n = tree.get(id);
  return (
    !!n &&
    n.isActive &&
    n.type === 'SERVICE_LINE' &&
    departmentKindOf(tree, id) === 'OPERATION'
  );
};

/**
 * The teams a person may give an issue without a project to: every active Operation team whose parent unit is active
 * and managed by them (the Super Admin manages all). `lineId` is that parent, usually a service line; `isLine` is false
 * for a team with no service line above it. The issue's own line comes first, then the other lines, then the rest.
 * The dropdown and the assignTeam check both read this list.
 */
export const teamChoicesFor = (
  actor: Actor,
  tree: OrgTree,
  issueLineId: string,
): { id: string; lineId: string; isLine: boolean }[] => {
  const rank = (c: { lineId: string; isLine: boolean }) =>
    c.lineId === issueLineId ? 0 : c.isLine ? 1 : 2;
  return [...tree.values()]
    .filter((t) => {
      const parent = t.parentId ? tree.get(t.parentId) : undefined;
      return (
        t.type === 'TEAM' &&
        t.isActive &&
        !!parent?.isActive &&
        departmentKindOf(tree, t.id) === 'OPERATION' &&
        managesLine(actor, tree, parent.id)
      );
    })
    .map((t) => {
      const lineId = t.parentId as string;
      return { id: t.id, lineId, isLine: isOpsLine(tree, lineId) };
    })
    .sort((a, b) => rank(a) - rank(b));
};

const actorName = async (tx: Prisma.TransactionClient, id: string) =>
  (await tx.user.findUnique({ where: { id }, select: { fullName: true } }))
    ?.fullName ?? 'Someone';

const noticePayload = (
  issueId: string,
  clientName: string,
  name: string,
  extra: Record<string, unknown>,
) => ({
  issueId,
  projectId: null,
  clientName,
  projectName: clientName,
  actorName: name,
  popup: true,
  url: `/issues?issue=${issueId}`,
  ...extra,
});

const tell = (
  tx: Prisma.TransactionClient,
  to: string[],
  actorId: string,
  type: NotificationType,
  payload: Record<string, unknown>,
) =>
  notify(
    tx,
    [...new Set(to)].filter((id) => id !== actorId),
    type,
    payload as Prisma.InputJsonValue,
  );

// ───────────────────────── Reads ─────────────────────────

/** Service lines to raise on, with the managers who will get the issue. */
export const raiseOptions = async (actor: Actor, tree: OrgTree) => {
  if (!canRaiseWithoutProject(actor, tree)) throw new AppError(403, FORBIDDEN);
  const ids = [...tree.values()]
    .filter((n) => isOpsLine(tree, n.id))
    .map((n) => n.id);
  const [units, managers] = await Promise.all([
    prisma.orgUnit.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
    }),
    lineManagers(ids),
  ]);
  return {
    serviceLines: units.map((u) => ({
      id: u.id,
      name: u.name,
      managers: managers.get(u.id) ?? [],
    })),
  };
};

/** One query's worth of extra fields for the rows of a page: names, choices and the assignment history. */
export type OffSource = OffRow & { id: string; clientName: string };
export const offPortalExtras = async (
  actor: Actor,
  tree: OrgTree,
  rows: OffSource[],
) => {
  const off = rows.filter((r) => r.offPortal);
  const out = new Map<string, ReturnType<typeof blank>>();
  if (off.length === 0) return out;
  const lineIds = [...new Set(off.map((r) => r.serviceLineId))];
  const assignTeamOn = off.filter((r) => canAssignTeam(actor, tree, r));
  const choicesOf = new Map<string, ReturnType<typeof teamChoicesFor>>();
  for (const r of assignTeamOn)
    if (!choicesOf.has(r.serviceLineId))
      choicesOf.set(
        r.serviceLineId,
        teamChoicesFor(actor, tree, r.serviceLineId),
      );
  const allChoices = [...choicesOf.values()].flat();
  const choiceTeams = [...new Set(allChoices.map((c) => c.id))];
  const choiceLines = [...new Set(allChoices.map((c) => c.lineId))];
  const teamIds = [
    ...new Set([
      ...off.map((r) => r.teamId).filter((t): t is string => !!t),
      ...choiceTeams,
    ]),
  ];
  const memberTeams = [
    ...new Set(
      off
        .filter((r) => canAssignMembers(actor, r))
        .map((r) => r.teamId as string),
    ),
  ];
  const userIds = [...new Set(off.flatMap(memberIds))];
  const [units, leads, teamPeople, users, log] = await Promise.all([
    prisma.orgUnit.findMany({
      where: { id: { in: [...new Set([...lineIds, ...choiceLines, ...teamIds])] } },
      select: { id: true, name: true },
    }),
    teamLeads(teamIds),
    memberTeams.length
      ? prisma.membership.findMany({
          where: {
            unitId: { in: memberTeams },
            position: 'MEMBER',
            user: live,
          },
          select: {
            unitId: true,
            user: { select: { id: true, fullName: true } },
          },
          orderBy: { user: { fullName: 'asc' } },
        })
      : Promise.resolve([]),
    userIds.length
      ? prisma.user.findMany({
          where: { id: { in: userIds } },
          select: { id: true, fullName: true },
        })
      : Promise.resolve([]),
    prisma.issueActivity.findMany({
      where: {
        issueId: { in: off.map((r) => r.id) },
        type: { in: ['ISSUE_CREATED', 'TEAM_ASSIGNED', 'MEMBERS_ASSIGNED'] },
      },
      orderBy: { id: 'asc' },
      select: {
        issueId: true,
        type: true,
        meta: true,
        createdAt: true,
        actor: { select: { fullName: true } },
      },
    }),
  ]);
  const name = new Map(units.map((u) => [u.id, u.name]));
  const person = new Map(users.map((u) => [u.id, u]));
  const team = (id: string) => ({
    id,
    name: name.get(id) ?? 'Team',
    leadName: leads.get(id)?.fullName ?? null,
  });
  for (const r of off) {
    const m = (meta: unknown) =>
      meta && typeof meta === 'object' ? (meta as Record<string, unknown>) : {};
    out.set(r.id, {
      offPortal: true,
      serviceLine: {
        id: r.serviceLineId,
        name: name.get(r.serviceLineId) ?? 'Service line',
      },
      clientName: r.clientName,
      team: r.teamId ? team(r.teamId) : null,
      members: memberIds(r)
        .map((id) => person.get(id))
        .filter((p): p is Person => !!p),
      canAssignTeam: canAssignTeam(actor, tree, r),
      // The issue's own line first, then the other lines by name, then teams with no line above them (grouped by their
      // parent unit); teams by name inside each group.
      teamChoices: canAssignTeam(actor, tree, r)
        ? (choicesOf.get(r.serviceLineId) ?? [])
            .map((c) => ({
              ...team(c.id),
              rank: c.lineId === r.serviceLineId ? 0 : c.isLine ? 1 : 2,
              serviceLine: {
                id: c.lineId,
                name: name.get(c.lineId) ?? 'Service line',
              },
            }))
            .sort(
              (a, b) =>
                a.rank - b.rank ||
                a.serviceLine.name.localeCompare(b.serviceLine.name) ||
                a.serviceLine.id.localeCompare(b.serviceLine.id) ||
                a.name.localeCompare(b.name),
            )
            .map((t) => ({
              id: t.id,
              name: t.name,
              leadName: t.leadName,
              serviceLine: t.serviceLine,
            }))
        : [],
      canAssignMembers: canAssignMembers(actor, r),
      memberChoices: canAssignMembers(actor, r)
        ? teamPeople.filter((p) => p.unitId === r.teamId).map((p) => p.user)
        : [],
      // The routing lines of the Activity list: raised and sent to the managers, team assigned by X, members assigned by X.
      assignLog: log
        .filter((a) => a.issueId === r.id)
        .map((a) => {
          const meta = m(a.meta);
          const names = Array.isArray(meta.names)
            ? (meta.names as string[]).join(', ')
            : '';
          const text =
            a.type === 'ISSUE_CREATED'
              ? names
                ? `Sent to ${names} (${String(meta.line ?? '')} managers)`
                : 'Sent to the service line managers'
              : a.type === 'TEAM_ASSIGNED'
                ? `Team ${String(meta.teamName ?? '')} assigned by ${
                    a.actor.fullName
                  }`
                : `${names || 'Members'} assigned by ${a.actor.fullName}`;
          return { type: a.type, text, at: a.createdAt };
        }),
    });
  }
  return out;
};

const blank = () => ({
  offPortal: false as boolean,
  serviceLine: null as { id: string; name: string } | null,
  clientName: null as string | null,
  team: null as { id: string; name: string; leadName: string | null } | null,
  members: [] as Person[],
  canAssignTeam: false,
  teamChoices: [] as {
    id: string;
    name: string;
    leadName: string | null;
    serviceLine: { id: string; name: string };
  }[],
  canAssignMembers: false,
  memberChoices: [] as Person[],
  assignLog: [] as { type: string; text: string; at: Date }[],
});
/** The same keys on a normal project issue, empty. */
export const noOffPortal = blank;

// ───────────────────────── Writes ─────────────────────────

const offSelect = {
  id: true,
  offPortal: true,
  status: true,
  serviceLineId: true,
  teamId: true,
  createdById: true,
  clientName: true,
  version: true,
  members: { select: { userId: true } },
} as const;

const loadOff = async (actor: Actor, tree: OrgTree, id: string) => {
  const row = await prisma.issueEntry.findUnique({
    where: { id },
    select: offSelect,
  });
  if (!row || !row.offPortal || !canSeeOffPortal(actor, tree, row))
    throw new AppError(404, NOT_FOUND);
  return row;
};

export const raiseWithoutProject = async (
  actor: Actor,
  tree: OrgTree,
  body: z.infer<typeof raiseWithoutProjectSchema>,
) => {
  if (!canRaiseWithoutProject(actor, tree)) throw new AppError(403, FORBIDDEN);
  if (!isOpsLine(tree, body.serviceLineId))
    throw new AppError(400, 'Pick the service line');
  const remarks = body.remarks ? stripTags(body.remarks).trim() : '';
  if (body.reason === 'CUSTOM' && !remarks)
    throw new AppError(400, 'Write remarks for a custom reason');
  const clientName = stripTags(body.clientName).trim();
  if (!clientName) throw new AppError(400, 'Enter the client name');
  if (body.attachments.length === 0) throw new AppError(400, ISSUE_FILE_NEEDED);
  checkIssueFiles(actor.id, body.attachments);
  const managers =
    (await lineManagers([body.serviceLineId])).get(body.serviceLineId) ?? [];
  const line =
    (
      await prisma.orgUnit.findUnique({
        where: { id: body.serviceLineId },
        select: { name: true },
      })
    )?.name ?? '';
  const { id, publish } = await prisma.$transaction(async (tx) => {
    const created = await tx.issueEntry.create({
      data: {
        orderNumber: OFF_PORTAL_ORDER,
        offPortal: true,
        clientName,
        serviceLineId: body.serviceLineId,
        sbu: line || null,
        summary: remarks || REASON_TEXT[body.reason],
        reason: body.reason,
        createdById: actor.id,
      },
      select: { id: true },
    });
    await tx.issueActivity.create({
      data: {
        issueId: created.id,
        type: 'ISSUE_CREATED',
        actorId: actor.id,
        meta: { names: managers.map((m) => m.fullName), line },
      },
    });
    await saveIssueFiles(tx, created.id, actor.id, body.attachments);
    const sent = await tell(
      tx,
      managers.map((m) => m.id),
      actor.id,
      NOTIFICATION_TYPE.ISSUE_RAISED,
      noticePayload(created.id, clientName, await actorName(tx, actor.id), {
        reason: body.reason,
        text: `Issue raised · ${clientName} (not in portal)`,
      }),
    );
    return { id: created.id, publish: sent.publish };
  });
  await publish();
  return id;
};

export const assignTeam = async (
  actor: Actor,
  tree: OrgTree,
  id: string,
  teamId: string,
) => {
  const row = await loadOff(actor, tree, id);
  if (!canAssignTeam(actor, tree, row))
    throw new AppError(
      row.teamId ? 409 : 403,
      row.teamId ? 'A team already has this issue' : FORBIDDEN,
    );
  if (
    !teamChoicesFor(actor, tree, row.serviceLineId).some((c) => c.id === teamId)
  )
    throw new AppError(400, 'Pick a team of this service line');
  const teamName =
    (
      await prisma.orgUnit.findUnique({
        where: { id: teamId },
        select: { name: true },
      })
    )?.name ?? '';
  const lead = (await teamLeads([teamId])).get(teamId);
  const publish = await prisma.$transaction(async (tx) => {
    const { count } = await tx.issueEntry.updateMany({
      where: { id, teamId: null },
      data: { teamId, version: { increment: 1 } },
    });
    if (count !== 1) throw new AppError(409, 'A team already has this issue');
    await tx.issueActivity.create({
      data: {
        issueId: id,
        type: 'TEAM_ASSIGNED',
        actorId: actor.id,
        meta: { teamId, teamName },
      },
    });
    const leads = await tx.membership.findMany({
      where: {
        unitId: teamId,
        position: { in: ['HEAD', 'DEPUTY'] },
        user: live,
      },
      select: { userId: true },
    });
    const sent = await tell(
      tx,
      leads.map((l) => l.userId),
      actor.id,
      NOTIFICATION_TYPE.ISSUE_RAISED,
      noticePayload(id, row.clientName, await actorName(tx, actor.id), {
        teamName,
        text: `Issue for your team · ${row.clientName} (not in portal)`,
      }),
    );
    return sent.publish;
  });
  await publish();
  return { teamId, leadName: lead?.fullName ?? null };
};

export const assignMembers = async (
  actor: Actor,
  tree: OrgTree,
  id: string,
  userIds: string[],
) => {
  const row = await loadOff(actor, tree, id);
  if (!canAssignMembers(actor, row)) throw new AppError(403, FORBIDDEN);
  const wanted = [...new Set(userIds)];
  const ok = await prisma.membership.findMany({
    where: { unitId: row.teamId as string, userId: { in: wanted }, user: live },
    select: { userId: true, user: { select: { fullName: true } } },
  });
  if (ok.length !== wanted.length)
    throw new AppError(400, 'Pick members of your team');
  const fresh = ok.filter((m) => !memberIds(row).includes(m.userId));
  const publish = await prisma.$transaction(async (tx) => {
    await tx.issueMember.createMany({
      data: fresh.map((m) => ({
        issueId: id,
        userId: m.userId,
        assignedById: actor.id,
      })),
      skipDuplicates: true,
    });
    await tx.issueEntry.update({
      where: { id },
      data: { version: { increment: 1 } },
    });
    await tx.issueActivity.create({
      data: {
        issueId: id,
        type: 'MEMBERS_ASSIGNED',
        actorId: actor.id,
        meta: {
          userIds: ok.map((m) => m.userId),
          names: ok.map((m) => m.user.fullName),
        },
      },
    });
    const sent = await tell(
      tx,
      fresh.map((m) => m.userId),
      actor.id,
      NOTIFICATION_TYPE.ISSUE_RAISED,
      noticePayload(id, row.clientName, await actorName(tx, actor.id), {
        text: `Issue assigned to you · ${row.clientName} (not in portal)`,
      }),
    );
    return sent.publish;
  });
  await publish();
};

/** Who hears a status change on an issue without a project: the line's managers, the team's Lead, the members and the raiser. */
export const offPortalRecipients = async (
  row: OffRow,
  actorId: string,
): Promise<string[]> => {
  const units = [row.serviceLineId, ...(row.teamId ? [row.teamId] : [])];
  const heads = await prisma.membership.findMany({
    where: {
      unitId: { in: units },
      position: { in: ['HEAD', 'DEPUTY'] },
      user: live,
    },
    select: { userId: true },
  });
  return [
    ...new Set([
      ...heads.map((h) => h.userId),
      ...memberIds(row),
      row.createdById,
    ]),
  ].filter((id) => id !== actorId);
};
