import type { Prisma } from '../../../generated/prisma/client';
import { departmentKindOf } from '../../authz/rules';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { FORBIDDEN, loadDcViewers, type DcCtx } from './dc.context';
import { dcResyncUser } from './dc.resync';
import { dcClientLabel } from './dc.view';
import { templateView } from './dc.chat.service';
import { roleLabel } from './dc.client.service';
import type { PutAutomationBody } from './dc.validation';

// ADR 0140 §3, §10, §13: the Access page (Super Admin), Automation settings and the Direct Clients audit log.

const requireSuperAdmin = (ctx: DcCtx, write = false) => {
  if (!ctx.roles.superAdmin || (write && !ctx.roles.writer)) throw new AppError(403, FORBIDDEN);
};

// ---------------------------------------------------------------- access

type AccessRow =
  | { kind: 'group'; teamId: string; teamName: string }
  | { kind: 'person'; userId: string; name: string; role: string; useChats: boolean; manageClients: boolean; automation: boolean };

const DEPTH: Record<string, number> = { DEPARTMENT: 0, SERVICE_LINE: 1, TEAM: 2 };

export const listAccess = async (ctx: DcCtx, q: { tab: 'sales' | 'operations'; page: number; limit: number; search?: string }) => {
  requireSuperAdmin(ctx);
  const kind = q.tab === 'sales' ? 'SALES' : 'OPERATION';
  const units = [...ctx.tree.values()]
    .filter((n) => n.isActive && departmentKindOf(ctx.tree, n.id) === kind)
    .sort((a, b) => DEPTH[a.type] - DEPTH[b.type] || (a.name ?? '').localeCompare(b.name ?? ''));
  const mems = await prisma.membership.findMany({
    where: {
      unitId: { in: units.map((u) => u.id) },
      user: { accountStatus: 'ACTIVE', deletedAt: null, systemRole: { not: 'SUPER_ADMIN' }, ...(q.search ? { fullName: { contains: q.search, mode: 'insensitive' as const } } : {}) },
    },
    select: { unitId: true, user: { select: { id: true, fullName: true } } },
    orderBy: { user: { fullName: 'asc' } },
  });
  const viewers = await loadDcViewers(prisma, mems.map((m) => m.user.id), ctx.tree);
  // Each person once, under the first unit they sit in (department, then lines, then teams).
  const placed = new Set<string>();
  const groups: { unit: (typeof units)[number]; people: AccessRow[] }[] = [];
  for (const u of units) {
    const people: AccessRow[] = [];
    for (const m of mems.filter((x) => x.unitId === u.id)) {
      if (placed.has(m.user.id)) continue;
      const v = viewers.get(m.user.id);
      if (!v) continue;
      placed.add(m.user.id);
      people.push({ kind: 'person', userId: m.user.id, name: m.user.fullName, role: roleLabel(v.roles.roleTags), ...v.access });
    }
    if (people.length) groups.push({ unit: u, people });
  }
  const total = placed.size;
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
