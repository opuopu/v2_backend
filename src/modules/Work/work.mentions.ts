import type { Request } from 'express';
import { z } from 'zod';
import type { Prisma } from '../../../generated/prisma/client';
import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { notify } from '../Notification/notification.service';
import { NOTIFICATION_TYPE } from '../Notification/notification.constant';
import { lineHeadsOf, opsTeamOf, salesLeadsOf } from '../Ticket/ticket.owner';
import { actingSide, adminActs, workScope } from './work.access';
import { loadProject, sidesOf } from './work.service';
import { itemUrl } from './work.notify';

// ADR 0159: @mentions in an order thread. The text keeps `<@USER_UUID>` and `<@all>` tokens; the server checks each
// named person against the order's people list, stores who was notified in WorkItem.mentionIds and sends one
// ORDER_MENTION each (also when the project is muted). A mention never gives access.

type Db = Prisma.TransactionClient | typeof prisma;

export type MentionRole = 'MEMBER' | 'LEAD' | 'MANAGER' | 'SALES' | 'SALES_LEAD' | 'SUPER_ADMIN';
export type MentionPerson = { id: string; name: string; role: MentionRole };
export type MentionRef = { id: string; name: string; onOrder: boolean };

export const NOT_ON_ORDER = 'You can only mention people on this order';
export const CANNOT_READ = 'You cannot open this thread';

const TOKEN = /<@([0-9a-fA-F-]{36}|all)>/g;

/** The sanitizer escapes `<` and `>`; mention tokens are put back so they are stored as `<@id>` / `<@all>`. */
export const keepMentionTokens = (text: string): string => text.replace(/&lt;@([0-9a-fA-F-]{36}|all)&gt;/g, '<@$1>');

/** The named ids (in order, once each) and whether `<@all>` is in the text. */
export const parseMentions = (text: string): { ids: string[]; all: boolean } => {
  const ids: string[] = [];
  let all = false;
  for (const m of text.matchAll(TOKEN)) {
    if (m[1] === 'all') all = true;
    else if (!ids.includes(m[1].toLowerCase())) ids.push(m[1].toLowerCase());
  }
  return { ids, all };
};

/** Plain text for previews, quotes, notices and push: `<@id>` becomes `@Name` (or `@someone`), `<@all>` becomes `@all`. */
export const renderMentionText = (text: string, names: ReadonlyMap<string, string>): string =>
  text.replace(TOKEN, (_, id: string) => (id === 'all' ? '@all' : `@${names.get(id.toLowerCase()) ?? 'someone'}`));

/** The current names of the people named in these texts. */
export const mentionNames = async (texts: (string | null | undefined)[]): Promise<Map<string, string>> => {
  const ids = [...new Set(texts.flatMap((t) => (t ? parseMentions(t).ids : [])))];
  if (ids.length === 0) return new Map();
  const rows = await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, fullName: true } });
  return new Map(rows.map((r) => [r.id, r.fullName]));
};

/** Renders many texts with one name look-up. */
export const renderMentionTexts = async <T extends string | null | undefined>(texts: T[]): Promise<T[]> => {
  if (!texts.some((t) => t && t.includes('<@'))) return texts;
  const names = await mentionNames(texts);
  return texts.map((t) => (t ? renderMentionText(t, names) : t)) as T[];
};

const active = { accountStatus: 'ACTIVE', deletedAt: null } as const;
const key = (projectId: string, orderId: string | null) => `${projectId}:${orderId ?? ''}`;

/**
 * "People on this order", per (project, order): the assigned members, the Lead(s) and Operations Manager(s) of the
 * order's team(s), the active Sales holder of the profile and that Sales team's Lead(s), and every Super Admin.
 * Active accounts only, one row each, the first role in that order wins.
 */
export const peopleOnOrders = async (db: Db, refs: { projectId: string; orderId: string | null }[]): Promise<Map<string, MentionPerson[]>> => {
  const out = new Map<string, MentionPerson[]>();
  if (refs.length === 0) return out;
  const projectIds = [...new Set(refs.map((r) => r.projectId))];
  const orderIds = [...new Set(refs.map((r) => r.orderId).filter((x): x is string => !!x))];
  const [projects, orders, assignees, admins] = await Promise.all([
    db.project.findMany({ where: { id: { in: projectIds } }, select: { id: true, teamId: true, profileId: true, profile: { select: { salesTeamId: true } }, extraTeams: { orderBy: { createdAt: 'asc' }, select: { teamId: true } } } }),
    orderIds.length ? db.order.findMany({ where: { id: { in: orderIds } }, select: { id: true, deliveredByTeamId: true, deliveredBy: true, opsStage: true } }) : [],
    orderIds.length
      ? db.orderAssignee.findMany({ where: { orderId: { in: orderIds }, user: active }, orderBy: [{ assignedAt: 'asc' }, { id: 'asc' }], select: { orderId: true, user: { select: { id: true, fullName: true } } } })
      : [],
    db.user.findMany({ where: { systemRole: 'SUPER_ADMIN', ...active }, orderBy: { fullName: 'asc' }, select: { id: true, fullName: true } }),
  ]);
  const projectOf = new Map(projects.map((p) => [p.id, p]));
  const orderOf = new Map(orders.map((o) => [o.id, o]));
  const teamsOf = (r: { projectId: string; orderId: string | null }): string[] => {
    const p = projectOf.get(r.projectId);
    if (!p) return [];
    const o = r.orderId ? orderOf.get(r.orderId) : null;
    const main = opsTeamOf({ order: o ?? null, project: p });
    return [...new Set([main, ...p.extraTeams.map((t) => t.teamId)].filter((x): x is string => !!x))];
  };
  const allTeams = [...new Set(refs.flatMap(teamsOf))];
  const profileIds = [...new Set(projects.map((p) => p.profileId).filter((x): x is string => !!x))];
  const salesTeams = [...new Set(projects.map((p) => p.profile?.salesTeamId).filter((x): x is string => !!x))];
  const [leads, managers, holds, salesLeads] = await Promise.all([
    allTeams.length
      ? db.membership.findMany({ where: { unitId: { in: allTeams }, position: 'HEAD', user: active }, orderBy: [{ createdAt: 'asc' }, { userId: 'asc' }], select: { unitId: true, user: { select: { id: true, fullName: true } } } })
      : [],
    lineHeadsOf(db, allTeams),
    profileIds.length ? db.profileHold.findMany({ where: { profileId: { in: profileIds }, endedAt: null, user: active }, select: { profileId: true, user: { select: { id: true, fullName: true } } } }) : [],
    salesLeadsOf(db as typeof prisma, salesTeams),
  ]);
  for (const r of refs) {
    const k = key(r.projectId, r.orderId);
    if (out.has(k)) continue;
    const p = projectOf.get(r.projectId);
    const list: MentionPerson[] = [];
    const seen = new Set<string>();
    const add = (u: { id: string; fullName: string } | undefined, role: MentionRole) => {
      if (!u || seen.has(u.id)) return;
      seen.add(u.id);
      list.push({ id: u.id, name: u.fullName, role });
    };
    if (r.orderId) for (const a of assignees) if (a.orderId === r.orderId) add(a.user, 'MEMBER');
    const teams = teamsOf(r);
    for (const l of leads) if (teams.includes(l.unitId)) add(l.user, 'LEAD');
    for (const t of teams) add(managers.get(t), 'MANAGER');
    if (p?.profileId) for (const h of holds) if (h.profileId === p.profileId) add(h.user, 'SALES');
    if (p?.profile?.salesTeamId) for (const s of salesLeads.get(p.profile.salesTeamId) ?? []) add(s, 'SALES_LEAD');
    for (const a of admins) add(a, 'SUPER_ADMIN');
    out.set(k, list);
  }
  return out;
};

export const peopleOnOrder = async (db: Db, projectId: string, orderId: string | null): Promise<MentionPerson[]> =>
  (await peopleOnOrders(db, [{ projectId, orderId }])).get(key(projectId, orderId)) ?? [];

/**
 * Checks the mentions of a message and returns who to notify: each named person must be on the order, the sender is
 * never notified, `<@all>` adds everyone on the order. `people` is the order's list when the caller already has it.
 */
export const resolveOrderMentions = async (
  projectId: string,
  orderId: string | null,
  senderId: string,
  text: string,
): Promise<{ recipients: string[]; people: MentionPerson[] }> => {
  const { ids, all } = parseMentions(text);
  if (ids.length === 0 && !all) return { recipients: [], people: [] };
  const people = await peopleOnOrder(prisma, projectId, orderId);
  const on = new Set(people.map((p) => p.id));
  if (!ids.every((id) => on.has(id))) throw new AppError(400, NOT_ON_ORDER);
  const recipients = new Set(ids);
  if (all) for (const p of people) recipients.add(p.id);
  recipients.delete(senderId);
  return { recipients: [...recipients], people };
};

const BODY = 100;

/** One ORDER_MENTION per person (bell, live and push), muted or not. Saved in the caller's transaction. */
export const notifyOrderMentions = async (
  tx: Prisma.TransactionClient,
  recipients: string[],
  info: { projectId: string; orderId: string | null; itemId: string; senderId: string; text: string },
) => {
  if (recipients.length === 0) return { publish: async () => undefined };
  const [sender, project, order, names] = await Promise.all([
    tx.user.findUnique({ where: { id: info.senderId }, select: { fullName: true } }),
    tx.project.findUnique({ where: { id: info.projectId }, select: { name: true, orderNumber: true, clientUserId: true } }),
    info.orderId ? tx.order.findUnique({ where: { id: info.orderId }, select: { orderNumber: true } }) : null,
    mentionNames([info.text]),
  ]);
  const senderName = sender?.fullName ?? 'Someone';
  const number = order?.orderNumber ?? project?.orderNumber ?? null;
  const orderLine = [number, project?.clientUserId ?? project?.name].filter(Boolean).join(' · ');
  const body = renderMentionText(info.text, names).slice(0, BODY);
  return notify(
    tx,
    recipients,
    NOTIFICATION_TYPE.ORDER_MENTION,
    { projectId: info.projectId, orderId: info.orderId, itemId: info.itemId, senderName, orderLine, body },
    {
      push: {
        userIds: recipients,
        notice: { title: `${senderName} mentioned you`, body: orderLine ? `${orderLine}: ${body}` : body, tag: `mention-${info.itemId}`, url: itemUrl(info.projectId, info.itemId), projectName: project?.name, type: NOTIFICATION_TYPE.ORDER_MENTION },
      },
    },
  );
};

/** Fills `mentions` [{ id, name, onOrder }] on thread items with the current names. */
export const withMentions = async <T extends { body: string; projectId?: string; orderId: string | null }>(items: T[], projectId?: string): Promise<(T & { mentions: MentionRef[] })[]> => {
  const out = items as (T & { mentions: MentionRef[] })[];
  const named = items.filter((i) => parseMentions(i.body).ids.length > 0);
  for (const i of out) i.mentions = [];
  if (named.length === 0) return out;
  const refs = named.map((i) => ({ projectId: (i.projectId ?? projectId) as string, orderId: i.orderId })).filter((r) => !!r.projectId);
  const [names, lists] = await Promise.all([mentionNames(named.map((i) => i.body)), peopleOnOrders(prisma, refs)]);
  for (const i of named as (T & { mentions: MentionRef[] })[]) {
    const pid = i.projectId ?? projectId;
    const on = new Set((pid ? lists.get(key(pid, i.orderId)) : undefined)?.map((p) => p.id) ?? []);
    i.mentions = parseMentions(i.body).ids.flatMap((id) => (names.has(id) ? [{ id, name: names.get(id)!, onOrder: on.has(id) }] : []));
  }
  return out;
};

/** Unread mentions per project: messages not deleted that name me, by someone else, after my read mark. */
export const unreadMentionsByProject = async (actor: Actor, readable: Prisma.WorkItemWhereInput): Promise<Map<string, number>> => {
  const items = await prisma.workItem.findMany({
    where: { AND: [readable, { cancelledAt: null, mentionIds: { has: actor.id }, createdById: { not: actor.id } }] },
    select: { projectId: true, createdAt: true },
  });
  const out = new Map<string, number>();
  if (items.length === 0) return out;
  const reads = await prisma.workProjectRead.findMany({ where: { userId: actor.id, projectId: { in: [...new Set(items.map((i) => i.projectId))] } }, select: { projectId: true, lastReadAt: true } });
  const readAt = new Map(reads.map((r) => [r.projectId, r.lastReadAt]));
  for (const i of items) {
    const seen = readAt.get(i.projectId);
    if (seen && i.createdAt <= seen) continue;
    out.set(i.projectId, (out.get(i.projectId) ?? 0) + 1);
  }
  return out;
};

/** GET /work/projects/:projectId/mention-people?orderId= */
export const mentionPeople = async (actor: Actor, tree: OrgTree, projectId: string, orderId?: string) => {
  const scope = workScope(actor, tree);
  const p = await loadProject(scope, projectId, { noTeam: true }).catch(() => {
    throw new AppError(403, CANNOT_READ);
  });
  let chosen: string | null;
  if (orderId) {
    const o = await prisma.order.findFirst({ where: { id: orderId, projectId }, select: { id: true } });
    if (!o) throw new AppError(400, 'Pick one of the project orders');
    chosen = o.id;
  } else {
    chosen = (await prisma.project.findUnique({ where: { id: projectId }, select: { currentOrderId: true } }))?.currentOrderId ?? null;
  }
  const canWrite = actor.systemRole !== 'VIEWER' && (adminActs(actor, scope, sidesOf(p)) || !!actingSide(actor, scope, sidesOf(p)));
  return { people: await peopleOnOrder(prisma, projectId, chosen), canMentionAll: canWrite };
};

export const mentionPeopleHandler = catchAsync(async (req: Request, res) => {
  if (!req.actor || !req.orgTree) throw new AppError(401, 'You are not logged in');
  const projectId = z.string().uuid().safeParse(req.params.projectId);
  if (!projectId.success) throw new AppError(403, CANNOT_READ);
  const orderId = z.string().uuid().optional().safeParse(req.query.orderId || undefined);
  if (!orderId.success) throw new AppError(400, 'Pick one of the project orders');
  const data = await mentionPeople(req.actor, req.orgTree, projectId.data, orderId.data);
  sendResponse(res, { statusCode: 200, success: true, message: 'People on this order', data });
});
