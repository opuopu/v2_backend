import type { Prisma } from '../../../generated/prisma/client';
import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { canSeeDcClient, dcClientScopeWhere } from './dc.access';
import {
  dcContext,
  FORBIDDEN,
  linesHeadedBy,
  mayManageClients,
  NOT_FOUND,
  opsLineHeadIds,
  requireClientsPage,
  salesManages,
  seesClientsPage,
  teamsUnderLines,
  unitsOfKind,
  type DcCtx,
} from './dc.context';
import { dcUnreadTotal, publishDcClient, publishDcMessage } from './dc.events';
import { applyRouting, type DcRouting } from './dc.membership';
import { checkDcNumber, type DcPhoneInput } from './dc.phone';
import { checkRoutingRequest, routingNotices, type RoutingNotices } from './dc.people.service';
import { createTemplateMessage, loadSendableTemplate, queueSend } from './dc.chat.service';
import { dcClientInclude, dcClientLabel, dcClientView, dcSearchWhere, withContactAccess, type DcClientDetail, type DcClientInput, type Ref } from './dc.view';
import type { CreateClientBody, ListClientsQuery, PatchClientBody, PhoneBody } from './dc.validation';

export const ctxOf = (actor: Actor, tree: OrgTree) => dcContext(prisma, actor, tree);

// ---------------------------------------------------------------- loading and the view

export const clientDetailInclude = (viewerId: string) =>
  ({
    ...dcClientInclude,
    createdBy: { select: { id: true, fullName: true, memberships: { where: { unit: { type: 'TEAM' as const } }, select: { unit: { select: { name: true } } }, take: 1 } } },
    members: { where: { userId: viewerId, leftAt: null }, select: { id: true } },
  }) satisfies Prisma.DirectClientInclude;

type DetailRow = Prisma.DirectClientGetPayload<{ include: ReturnType<typeof clientDetailInclude> }>;

export const toInput = (c: DetailRow): DcClientInput => ({
  ...c,
  createdBy: c.createdBy ? { id: c.createdBy.id, fullName: c.createdBy.fullName, team: c.createdBy.memberships[0]?.unit.name ?? null } : null,
  viewerIsMember: c.members.length > 0,
});

export const loadClientRow = (id: string, viewerId: string) => prisma.directClient.findUnique({ where: { id }, include: clientDetailInclude(viewerId) });

/** The client if the viewer sees it on the Clients page or in Chats; otherwise 404. */
export const loadVisibleClient = async (ctx: DcCtx, id: string): Promise<DcClientInput> => {
  const row = await loadClientRow(id, ctx.roles.userId);
  if (!row) throw new AppError(404, NOT_FOUND);
  const c = toInput(row);
  const member = ctx.access.useChats && c.viewerIsMember;
  if (!ctx.roles.superAdmin && !(seesClientsPage(ctx) && canSeeDcClient(ctx.roles, c)) && !member) throw new AppError(404, NOT_FOUND);
  return c;
};

export const detailFor = async (ctx: DcCtx, id: string): Promise<DcClientDetail> => {
  const c = await loadVisibleClient(ctx, id);
  return dcClientView(await withContactAccess(prisma, ctx, [id]), c, { detail: true });
};

// ---------------------------------------------------------------- me and unread

const ROLE_LABEL: Record<string, string> = {
  SUPER_ADMIN: 'Super Admin',
  OPS_MANAGER: 'Ops Manager',
  TEAM_LEADER: 'Team Leader',
  OPS_MEMBER: 'Ops member',
  SALES_LEADER: 'Sales Leader',
  SALES_MEMBER: 'Sales member',
};
export const roleLabel = (tags: string[]): string => (tags.length ? ROLE_LABEL[tags[0]] : 'No role');

export const getMe = async (ctx: DcCtx) => {
  const { roles, access } = ctx;
  const opsMemberOnly = !roles.superAdmin && !roles.isOpsManager && !roles.isTeamLeader && !roles.isSalesLeader && roles.opsMemberTeams.length > 0;
  return {
    roles: roles.roleTags,
    access,
    nav: {
      chats: access.useChats,
      clients: seesClientsPage(ctx),
      automation: access.automation,
      access: roles.superAdmin,
      settings: roles.superAdmin,
      topLevelTab: opsMemberOnly,
    },
    unread: access.useChats ? await dcUnreadTotal(prisma, roles.userId) : 0,
  };
};

export const getUnread = async (ctx: DcCtx) => ({ count: ctx.access.useChats ? await dcUnreadTotal(prisma, ctx.roles.userId) : 0 });

// ---------------------------------------------------------------- scope of the filters

const refsOfUnits = (tree: OrgTree, ids: Iterable<string>): NonNullable<Ref>[] =>
  [...new Set(ids)]
    .map((id) => tree.get(id))
    .filter((n): n is NonNullable<typeof n> => !!n)
    .map((n) => ({ id: n.id, name: n.name ?? '' }))
    .sort((a, b) => a.name.localeCompare(b.name));

/** Ops teams on the clients a Sales Leader sees. */
const salesLeaderClientTeams = async (ctx: DcCtx): Promise<string[]> => {
  const rows = await prisma.directClient.findMany({
    where: { AND: [dcClientScopeWhere({ ...ctx.roles, isOpsManager: false }), { teamId: { not: null } }] },
    select: { teamId: true },
    distinct: ['teamId'],
  });
  return rows.map((r) => r.teamId as string);
};

const filterScope = async (ctx: DcCtx) => {
  const { roles } = ctx;
  if (roles.superAdmin) return { all: true as const, teams: [] as string[], salesTeams: [] as string[] };
  const teams = new Set<string>();
  if (roles.isOpsManager) roles.opsManagedTeams.forEach((t) => teams.add(t));
  if (roles.isSalesLeader) (await salesLeaderClientTeams(ctx)).forEach((t) => teams.add(t));
  return { all: false as const, teams: [...teams], salesTeams: roles.isSalesLeader ? roles.salesLeaderTeams : [] };
};

/** Line Heads, as Refs. */
export const opsManagerRefs = async (tree: OrgTree): Promise<NonNullable<Ref>[]> => {
  const rows = await prisma.membership.findMany({
    where: { unitId: { in: opsLineHeadIds(tree) }, position: 'HEAD', user: { accountStatus: 'ACTIVE', deletedAt: null } },
    select: { user: { select: { id: true, fullName: true } } },
  });
  const map = new Map(rows.map((r) => [r.user.id, { id: r.user.id, name: r.user.fullName }]));
  return [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
};

export const getFilters = async (ctx: DcCtx) => {
  requireClientsPage(ctx);
  const s = await filterScope(ctx);
  if (s.all) {
    return {
      opsManagers: await opsManagerRefs(ctx.tree),
      teams: refsOfUnits(ctx.tree, unitsOfKind(ctx.tree, 'OPERATION')),
      salesTeams: refsOfUnits(ctx.tree, unitsOfKind(ctx.tree, 'SALES')),
    };
  }
  return { opsManagers: [], teams: refsOfUnits(ctx.tree, s.teams), salesTeams: refsOfUnits(ctx.tree, s.salesTeams) };
};

// ---------------------------------------------------------------- list

export const listClients = async (ctx: DcCtx, q: ListClientsQuery) => {
  requireClientsPage(ctx);
  const s = await filterScope(ctx);
  const filters: Prisma.DirectClientWhereInput[] = [];
  // A filter value outside the viewer's scope is ignored.
  if (q.opsManagerId && s.all) filters.push({ opsManagerId: q.opsManagerId });
  if (q.teamId && (s.all || s.teams.includes(q.teamId))) filters.push({ teamId: q.teamId });
  if (q.salesTeamId && (s.all || s.salesTeams.includes(q.salesTeamId))) filters.push({ salesTeamId: q.salesTeamId });
  const scope = dcClientScopeWhere(ctx.roles);
  const tab: Prisma.DirectClientWhereInput =
    q.tab === 'archived' ? { status: 'ARCHIVED' } : q.tab === 'unassigned' ? { status: 'UNASSIGNED' } : { status: { not: 'ARCHIVED' } };
  const where: Prisma.DirectClientWhereInput = { AND: [scope, tab, dcSearchWhere(ctx.roles, q.search), ...filters] };
  const [rows, total, unassignedCount, needsTeam] = await Promise.all([
    prisma.directClient.findMany({
      where,
      include: clientDetailInclude(ctx.roles.userId),
      orderBy: [{ lastMessageAt: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }, { id: 'desc' }],
      skip: (q.page - 1) * q.limit,
      take: q.limit,
    }),
    prisma.directClient.count({ where }),
    prisma.directClient.count({ where: { AND: [scope, { status: 'UNASSIGNED' }] } }),
    ctx.roles.isOpsManager
      ? prisma.directClient.findMany({
          where: { opsManagerId: ctx.roles.userId, teamId: null, status: { not: 'ARCHIVED' } },
          select: { id: true, name: true },
          orderBy: { createdAt: 'asc' },
          take: 50,
        })
      : Promise.resolve([]),
  ]);
  return {
    data: rows.map((r) => dcClientView(ctx, toInput(r))),
    meta: {
      page: q.page,
      limit: q.limit,
      total,
      totalPage: Math.ceil(total / q.limit),
      unassignedCount,
      needsTeam: needsTeam.map((c) => ({ id: c.id, label: dcClientLabel(ctx.roles, c) })),
    },
  };
};

// ---------------------------------------------------------------- check number, create, edit

const phoneInput = (b: PhoneBody): DcPhoneInput => ('raw' in b ? { raw: b.raw } : { country: b.country ?? null, number: b.number });

export const checkNumber = async (ctx: DcCtx, body: PhoneBody) => {
  requireClientsPage(ctx);
  return checkDcNumber(prisma, ctx.roles, phoneInput(body));
};

/** 422 for an invalid number, 409 for a duplicate; otherwise the E.164 number and country. */
const requireNumber = async (ctx: DcCtx, input: DcPhoneInput, excludeId?: string) => {
  const r = await checkDcNumber(prisma, ctx.roles, input, excludeId);
  if (r.duplicate) throw new AppError(409, r.error ?? 'This number already belongs to another client');
  if (!r.valid || !r.e164) throw new AppError(422, r.error ?? 'This is not a valid number');
  return { e164: r.e164, country: r.country };
};

export const createClient = async (ctx: DcCtx, body: CreateClientBody): Promise<DcClientDetail> => {
  if (!mayManageClients(ctx)) throw new AppError(403, FORBIDDEN);
  const phone = await requireNumber(ctx, { country: body.country ?? null, number: body.number });

  let salesTeamId = body.salesTeamId ?? null;
  // ADR 0140 §7: a Sales Leader's own team is the default.
  if (!salesTeamId && !ctx.roles.superAdmin && ctx.roles.isSalesLeader && ctx.roles.salesLeaderTeams.length === 1) salesTeamId = ctx.roles.salesLeaderTeams[0];
  const routing: DcRouting = { opsManagerId: body.opsManagerId ?? null, teamId: body.teamId ?? null, salesTeamId };
  const shape = { opsManagerId: null, teamId: null, salesTeamId: null, createdById: ctx.roles.userId, status: 'ACTIVE' as const };
  await checkRoutingRequest(ctx, shape, { opsManagerId: null, teamId: null, salesTeamId: null }, routing);

  const template = 'templateId' in body.firstMessage ? await loadSendableTemplate(body.firstMessage.templateId, body.firstMessage.variables, { name: body.name, projectName: body.projectName }) : null;

  let notices: RoutingNotices | null = null;
  let messageId: bigint | null = null;
  const id = await prisma.$transaction(async (tx) => {
    const created = await tx.directClient.create({
      data: { name: body.name, whatsappNumber: phone.e164, countryCode: phone.country, projectName: body.projectName, status: 'ACTIVE', createdById: ctx.roles.userId },
      select: { id: true, name: true, projectName: true },
    });
    await tx.dcAuditLog.create({
      data: { clientId: created.id, actorId: ctx.roles.userId, action: 'CLIENT_ADDED', changes: { name: body.name, whatsappNumber: phone.e164, projectName: body.projectName } },
    });
    if (routing.opsManagerId || routing.teamId || routing.salesTeamId) {
      const result = await applyRouting(tx, { clientId: created.id, actorId: ctx.roles.userId, routing });
      notices = await routingNotices(tx, created, result, ctx.roles.userId);
    }
    if (template) messageId = await createTemplateMessage(tx, ctx, created.id, template, `first-${created.id}`);
    return created.id;
  });
  if (notices) await (notices as RoutingNotices).publish(prisma, id);
  if (messageId !== null) {
    await queueSend(messageId);
    await publishDcMessage(prisma, id, messageId);
  }
  return detailFor(ctx, id);
};

export const patchClient = async (ctx: DcCtx, id: string, body: PatchClientBody): Promise<DcClientDetail> => {
  const c = await loadVisibleClient(ctx, id);
  if (!(ctx.roles.writer && (ctx.roles.superAdmin || salesManages(ctx, c)))) throw new AppError(403, FORBIDDEN);
  const data: Prisma.DirectClientUpdateInput = {};
  const edited: Record<string, [string | null, string | null]> = {};
  if (body.name !== undefined && body.name !== c.name) {
    data.name = body.name;
    edited.name = [c.name, body.name];
  }
  if (body.projectName !== undefined && body.projectName !== c.projectName) {
    data.projectName = body.projectName;
    edited.projectName = [c.projectName, body.projectName];
  }
  let numberChange: [string, string] | null = null;
  if (body.number !== undefined) {
    const phone = await requireNumber(ctx, { country: body.country ?? c.countryCode, number: body.number }, id);
    if (phone.e164 !== c.whatsappNumber) {
      numberChange = [c.whatsappNumber, phone.e164];
      data.whatsappNumber = phone.e164;
      data.countryCode = phone.country;
      data.reachability = 'UNKNOWN';
    }
  }
  // An UNASSIGNED client becomes ACTIVE once someone who may route saves it with a project name.
  if (c.status === 'UNASSIGNED' && edited.projectName) data.status = 'ACTIVE';
  if (Object.keys(data).length) {
    await prisma.$transaction(async (tx) => {
      await tx.directClient.update({ where: { id }, data });
      if (Object.keys(edited).length) await tx.dcAuditLog.create({ data: { clientId: id, actorId: ctx.roles.userId, action: 'CLIENT_EDITED', changes: edited } });
      if (numberChange) await tx.dcAuditLog.create({ data: { clientId: id, actorId: ctx.roles.userId, action: 'NUMBER_CHANGED', changes: { whatsappNumber: numberChange } } });
    });
    await publishDcClient(prisma, id);
  }
  return detailFor(ctx, id);
};

export const setArchived = async (ctx: DcCtx, id: string, archive: boolean): Promise<DcClientDetail> => {
  if (!(ctx.roles.superAdmin && ctx.roles.writer)) throw new AppError(403, FORBIDDEN);
  const c = await loadVisibleClient(ctx, id);
  if (archive === (c.status === 'ARCHIVED')) return detailFor(ctx, id);
  await prisma.$transaction(async (tx) => {
    await tx.directClient.update({ where: { id }, data: archive ? { status: 'ARCHIVED', archivedAt: new Date() } : { status: 'ACTIVE', archivedAt: null } });
    await tx.dcAuditLog.create({ data: { clientId: id, actorId: ctx.roles.userId, action: archive ? 'CLIENT_ARCHIVED' : 'CLIENT_REOPENED', changes: { status: [c.status, archive ? 'ARCHIVED' : 'ACTIVE'] } } });
  });
  await publishDcClient(prisma, id);
  return detailFor(ctx, id);
};

// ---------------------------------------------------------------- options

export const optionOpsManagers = async (ctx: DcCtx) => {
  requireClientsPage(ctx);
  return opsManagerRefs(ctx.tree);
};

export const optionTeams = async (ctx: DcCtx, opsManagerId?: string) => {
  requireClientsPage(ctx);
  if (opsManagerId) return refsOfUnits(ctx.tree, teamsUnderLines(ctx.tree, await linesHeadedBy(prisma, ctx.tree, opsManagerId)));
  if (ctx.roles.superAdmin) return refsOfUnits(ctx.tree, unitsOfKind(ctx.tree, 'OPERATION'));
  return refsOfUnits(ctx.tree, ctx.roles.opsManagedTeams);
};

export const optionSalesTeams = async (ctx: DcCtx) => {
  requireClientsPage(ctx);
  if (ctx.roles.superAdmin || ctx.roles.isOpsManager) return refsOfUnits(ctx.tree, unitsOfKind(ctx.tree, 'SALES'));
  return refsOfUnits(ctx.tree, ctx.roles.salesLeaderTeams);
};

/** "Add someone from another team": active Operation people who use chats, 20 at most. */
export const optionPeople = async (ctx: DcCtx, q: { search?: string; excludeTeamId?: string }) => {
  if (!(ctx.roles.superAdmin || ctx.roles.isOpsManager)) throw new AppError(403, FORBIDDEN);
  const teams = unitsOfKind(ctx.tree, 'OPERATION').filter((t) => t !== q.excludeTeamId);
  const rows = await prisma.membership.findMany({
    where: {
      unitId: { in: teams },
      user: {
        accountStatus: 'ACTIVE',
        deletedAt: null,
        systemRole: { not: 'SUPER_ADMIN' },
        ...(q.search ? { fullName: { contains: q.search, mode: 'insensitive' as const } } : {}),
        OR: [{ dcAccess: null }, { dcAccess: { useChats: true } }],
        ...(q.excludeTeamId ? { memberships: { none: { unitId: q.excludeTeamId } } } : {}),
      },
    },
    select: { unitId: true, user: { select: { id: true, fullName: true, systemRole: true, dcAccess: { select: { useChats: true } } } } },
    orderBy: { user: { fullName: 'asc' } },
    take: 60,
  });
  const out = new Map<string, { id: string; name: string; team: string }>();
  for (const r of rows) {
    // A Viewer uses chats only with an access row that turns it on.
    if (r.user.systemRole === 'VIEWER' && !r.user.dcAccess?.useChats) continue;
    if (!out.has(r.user.id)) out.set(r.user.id, { id: r.user.id, name: r.user.fullName, team: ctx.tree.get(r.unitId)?.name ?? '' });
    if (out.size >= 20) break;
  }
  return [...out.values()];
};
