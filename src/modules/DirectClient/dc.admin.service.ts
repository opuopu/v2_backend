import type { Prisma } from '../../../generated/prisma/client';
import { departmentKindOf } from '../../authz/rules';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { FORBIDDEN, loadDcViewers, type DcCtx } from './dc.context';
import { dcResyncUser } from './dc.resync';
import { dcClientLabel } from './dc.view';
import { templateView } from './dc.chat.service';
import { roleLabel } from './dc.client.service';
import { ACCESS_ROLES, type AccessFilter, type AccessQuery, type PutAutomationBody } from './dc.validation';

// ADR 0140 §3, §10, §13: the Access page (Super Admin), Automation settings and the Direct Clients audit log.

const requireSuperAdmin = (ctx: DcCtx, write = false) => {
  if (!ctx.roles.superAdmin || (write && !ctx.roles.writer)) throw new AppError(403, FORBIDDEN);
};

// ---------------------------------------------------------------- access

type AccessRow =
  | { kind: 'group'; teamId: string; teamName: string }
  | { kind: 'person'; userId: string; name: string; role: string; useChats: boolean; manageClients: boolean; automation: boolean };

const DEPTH: Record<string, number> = { DEPARTMENT: 0, SERVICE_LINE: 1, TEAM: 2 };

type AccessPerson = Extract<AccessRow, { kind: 'person' }>;
type AccessUnit = { id: string; name?: string | null; type: string };

/** The minimal people list behind the Access page: active, not Super Admin, filtered by search, team and role. */
const collectAccess = async (ctx: DcCtx, q: AccessFilter): Promise<{ unit: AccessUnit; people: AccessPerson[] }[]> => {
  const kind = q.tab === 'sales' ? 'SALES' : 'OPERATION';
  const units = [...ctx.tree.values()]
    .filter((n) => n.isActive && departmentKindOf(ctx.tree, n.id) === kind)
    .sort((a, b) => DEPTH[a.type] - DEPTH[b.type] || (a.name ?? '').localeCompare(b.name ?? ''));
  const teamId = q.team && q.team !== 'managers' && q.team !== 'none' ? q.team : null;
  // A team from the other tab, a closed team or a line is not a team filter: nobody matches.
  if (teamId && !units.some((u) => u.id === teamId && u.type === 'TEAM')) return [];
  const mems = await prisma.membership.findMany({
    where: {
      unitId: { in: units.map((u) => u.id) },
      user: { accountStatus: 'ACTIVE', deletedAt: null, systemRole: { not: 'SUPER_ADMIN' }, ...(q.search ? { fullName: { contains: q.search, mode: 'insensitive' as const } } : {}) },
    },
    select: { unitId: true, user: { select: { id: true, fullName: true } } },
    orderBy: { user: { fullName: 'asc' } },
  });
  const viewers = await loadDcViewers(prisma, mems.map((m) => m.user.id), ctx.tree);
  const unitsOf = new Map<string, Set<string>>();
  for (const m of mems) {
    const set = unitsOf.get(m.user.id) ?? new Set<string>();
    set.add(m.unitId);
    unitsOf.set(m.user.id, set);
  }
  const typeOf = new Map(units.map((u) => [u.id, u.type]));
  const matches = (userId: string): boolean => {
    const v = viewers.get(userId);
    if (!v) return false;
    const own = unitsOf.get(userId) ?? new Set<string>();
    if (q.role && !(v.roles.roleTags as string[]).includes(q.role)) return false;
    if (teamId) return own.has(teamId);
    if (q.team === 'managers') return v.roles.isOpsManager;
    if (q.team === 'none') return !v.roles.isOpsManager && ![...own].some((u) => typeOf.get(u) === 'TEAM');
    return true;
  };
  // Each person once, under the first unit they sit in (department, then lines, then teams); with a team filter, under that team.
  const placed = new Set<string>();
  const groups: { unit: AccessUnit; people: AccessPerson[] }[] = [];
  for (const u of teamId ? units.filter((x) => x.id === teamId) : units) {
    const people: AccessPerson[] = [];
    for (const m of mems.filter((x) => x.unitId === u.id)) {
      if (placed.has(m.user.id) || !matches(m.user.id)) continue;
      const v = viewers.get(m.user.id)!;
      placed.add(m.user.id);
      people.push({ kind: 'person', userId: m.user.id, name: m.user.fullName, role: roleLabel(v.roles.roleTags), ...v.access });
    }
    if (people.length) groups.push({ unit: u, people });
  }
  return groups;
};

export const listAccess = async (ctx: DcCtx, q: AccessQuery) => {
  requireSuperAdmin(ctx);
  const groups = await collectAccess(ctx, q);
  const total = groups.reduce((n, g) => n + g.people.length, 0);
  const start = (q.page - 1) * q.limit;
  const end = start + q.limit;
  const rows: AccessRow[] = [];
  let i = 0;
  for (const g of groups) {
    const slice = g.people.filter((_, k) => i + k >= start && i + k < end);
    if (slice.length) rows.push({ kind: 'group', teamId: g.unit.id, teamName: g.unit.name ?? '' }, ...slice);
    i += g.people.length;
  }
  return { data: rows, meta: { page: q.page, limit: q.limit, total, totalPage: Math.ceil(total / q.limit) } };
};

/** Most people a header tick can change at once. */
export const ACCESS_ALL_CAP = 2000;

/** Every person matching the filter (not just one page), with their current flags, for the header ticks. */
export const listAccessAll = async (ctx: DcCtx, q: AccessFilter) => {
  requireSuperAdmin(ctx);
  const people = (await collectAccess(ctx, q)).flatMap((g) => g.people);
  return {
    total: people.length,
    truncated: people.length > ACCESS_ALL_CAP,
    items: people.slice(0, ACCESS_ALL_CAP).map((p) => ({ userId: p.userId, name: p.name, useChats: p.useChats, manageClients: p.manageClients, automation: p.automation })),
  };
};

type TeamRef = { id: string; name: string };
const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);

/** Filter options from the org tree (active units only). Sales: every Sales team. Operations: teams grouped by Ops Manager. */
export const getAccessFilters = async (ctx: DcCtx, tab: 'sales' | 'operations') => {
  requireSuperAdmin(ctx);
  const kind = tab === 'sales' ? 'SALES' : 'OPERATION';
  const active = [...ctx.tree.values()].filter((n) => n.isActive && departmentKindOf(ctx.tree, n.id) === kind);
  const ref = (n: { id: string; name?: string | null }): TeamRef => ({ id: n.id, name: n.name ?? '' });
  const roles = ACCESS_ROLES[tab].map((value) => ({ value, label: ROLE_FILTER_LABEL[value] }));
  if (tab === 'sales') return { tab, teams: active.filter((n) => n.type === 'TEAM').map(ref).sort(byName), groups: [], roles };
  const lines = active.filter((n) => n.type === 'SERVICE_LINE');
  const heads = await prisma.membership.findMany({
    where: { unitId: { in: lines.map((l) => l.id) }, position: 'HEAD', user: { accountStatus: 'ACTIVE', deletedAt: null } },
    select: { unitId: true, user: { select: { id: true, fullName: true } } },
    orderBy: { user: { fullName: 'asc' } },
  });
  const headOf = new Map<string, { id: string; fullName: string }>();
  for (const h of heads) if (!headOf.has(h.unitId)) headOf.set(h.unitId, h.user);
  const lineIds = new Set(lines.map((l) => l.id));
  // One group per Ops Manager (a manager of two lines gets one group); a line without a Head is listed by its own name.
  const groups = new Map<string, { label: string; teams: TeamRef[] }>();
  for (const t of active.filter((n) => n.type === 'TEAM')) {
    const lineId = t.parentId && lineIds.has(t.parentId) ? t.parentId : null;
    const head = lineId ? headOf.get(lineId) : undefined;
    const keyOf = head ? `u:${head.id}` : lineId ? `l:${lineId}` : 'none';
    const label = head ? head.fullName : lineId ? (ctx.tree.get(lineId)?.name ?? '') : 'No Ops Manager';
    const g = groups.get(keyOf) ?? { label, teams: [] };
    g.teams.push(ref(t));
    groups.set(keyOf, g);
  }
  const list = [...groups.values()].map((g) => ({ label: g.label, teams: g.teams.sort(byName) }));
  list.sort((a, b) => (a.label === 'No Ops Manager' ? 1 : b.label === 'No Ops Manager' ? -1 : a.label.localeCompare(b.label)));
  return { tab, teams: [], groups: list, roles };
};

const ROLE_FILTER_LABEL: Record<string, string> = {
  SALES_LEADER: 'Sales Leader',
  SALES_MEMBER: 'Sales member',
  OPS_MANAGER: 'Ops Manager',
  TEAM_LEADER: 'Team Leader',
  OPS_MEMBER: 'Member',
};

export const putAccess = async (ctx: DcCtx, changes: { userId: string; useChats: boolean; manageClients: boolean; automation: boolean }[]) => {
  requireSuperAdmin(ctx, true);
  const byUser = new Map(changes.map((c) => [c.userId, c]));
  const users = await prisma.user.findMany({
    where: { id: { in: [...byUser.keys()] }, deletedAt: null, systemRole: { not: 'SUPER_ADMIN' } },
    select: { id: true },
  });
  const viewers = await loadDcViewers(prisma, users.map((u) => u.id), ctx.tree);
  const turnedOff: string[] = [];
  let saved = 0;
  await prisma.$transaction(async (tx) => {
    for (const u of users) {
      const next = byUser.get(u.id)!;
      const before = viewers.get(u.id)?.access;
      const flags = { useChats: next.useChats, manageClients: next.manageClients, automation: next.automation };
      if (before && before.useChats === flags.useChats && before.manageClients === flags.manageClients && before.automation === flags.automation) continue;
      await tx.dcAccess.upsert({ where: { userId: u.id }, create: { userId: u.id, ...flags, updatedById: ctx.roles.userId }, update: { ...flags, updatedById: ctx.roles.userId } });
      await tx.dcAuditLog.create({ data: { actorId: ctx.roles.userId, action: 'ACCESS_CHANGED', changes: { userId: u.id, before: before ?? null, after: flags } } });
      if (before?.useChats && !flags.useChats) turnedOff.push(u.id);
      saved += 1;
    }
  });
  // ADR 0140 §6: turning off useChats ends that person's member rows.
  for (const id of turnedOff) await dcResyncUser(id);
  return { saved };
};

// ---------------------------------------------------------------- automation

const requireAutomation = (ctx: DcCtx, write = false) => {
  if (!ctx.access.automation || (write && !ctx.roles.writer)) throw new AppError(403, FORBIDDEN);
};

const settingsInclude = { restartTemplate: true } satisfies Prisma.DcSettingsInclude;

const automationView = (s: Prisma.DcSettingsGetPayload<{ include: typeof settingsInclude }> | null) => ({
  reminders: Array.isArray(s?.reminders) ? s!.reminders : [],
  autoReplyEnabled: s?.autoReplyEnabled ?? false,
  autoReplyText: s?.autoReplyText ?? '',
  restartTemplateId: s?.restartTemplateId ?? null,
  restartTemplate: s?.restartTemplate ? templateView(s.restartTemplate) : null,
});

export const getAutomation = async (ctx: DcCtx) => {
  requireAutomation(ctx);
  return automationView(await prisma.dcSettings.findUnique({ where: { id: 1 }, include: settingsInclude }));
};

export const putAutomation = async (ctx: DcCtx, body: PutAutomationBody) => {
  requireAutomation(ctx, true);
  if (new Set(body.reminders.map((r) => r.id)).size !== body.reminders.length) throw new AppError(422, 'Each reminder needs its own id');
  if (body.autoReplyEnabled && !body.autoReplyText.trim()) throw new AppError(422, 'Write the auto reply first');
  if (body.restartTemplateId) {
    const t = await prisma.waTemplate.findUnique({ where: { id: body.restartTemplateId }, select: { status: true } });
    if (!t || t.status !== 'APPROVED') throw new AppError(422, 'Pick an approved template');
  }
  await prisma.$transaction(async (tx) => {
    const before = await tx.dcSettings.findUnique({ where: { id: 1 } });
    const data = { reminders: body.reminders, autoReplyEnabled: body.autoReplyEnabled, autoReplyText: body.autoReplyText, restartTemplateId: body.restartTemplateId, updatedById: ctx.roles.userId };
    await tx.dcSettings.upsert({ where: { id: 1 }, create: { id: 1, ...data }, update: data });
    await tx.dcAuditLog.create({
      data: {
        actorId: ctx.roles.userId,
        action: 'AUTOMATION_CHANGED',
        changes: {
          before: before ? { reminders: before.reminders, autoReplyEnabled: before.autoReplyEnabled, autoReplyText: before.autoReplyText, restartTemplateId: before.restartTemplateId } : null,
          after: { reminders: body.reminders, autoReplyEnabled: body.autoReplyEnabled, autoReplyText: body.autoReplyText, restartTemplateId: body.restartTemplateId },
        },
      },
    });
  });
  return getAutomation(ctx);
};

// ---------------------------------------------------------------- audit

export const listAudit = async (ctx: DcCtx, q: { page: number; limit: number; clientId?: string }) => {
  requireSuperAdmin(ctx);
  const where: Prisma.DcAuditLogWhereInput = q.clientId ? { clientId: q.clientId } : {};
  const [rows, total] = await Promise.all([
    prisma.dcAuditLog.findMany({
      where,
      include: { actor: { select: { id: true, fullName: true } }, client: { select: { id: true, name: true } } },
      orderBy: { id: 'desc' },
      skip: (q.page - 1) * q.limit,
      take: q.limit,
    }),
    prisma.dcAuditLog.count({ where }),
  ]);
  return {
    data: rows.map((r) => ({
      id: r.id.toString(),
      action: r.action,
      actor: r.actor ? { id: r.actor.id, name: r.actor.fullName } : null,
      client: r.client ? { id: r.client.id, label: dcClientLabel(ctx.roles, r.client) } : null,
      changes: r.changes,
      createdAt: r.createdAt.toISOString(),
    })),
    meta: { page: q.page, limit: q.limit, total, totalPage: Math.ceil(total / q.limit) },
  };
};
