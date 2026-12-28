import { z } from 'zod';
import type { Prisma } from '../../../generated/prisma/client';
import { isWriter } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { writeAudit } from '../../lib/audit';
import { afterKey, decodeCursor, phasedPage } from '../../lib/cursor';
import { prisma } from '../../lib/prisma';
import { normaliseProfileName } from '../../lib/profileName';
import type { RateLimiter } from '../../lib/rateLimiter';
import { createSharedRateLimiter, newSharedRateLimitStore } from '../../lib/sharedRateLimit';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { NOTIFICATION_TYPE } from '../Notification/notification.constant';
import { notify } from '../Notification/notification.service';
import { projectKeyOf } from '../Sync/project.name';
import { listScope, projectListWhere, projectWhere, type WorkScope } from './work.access';
import { tabOf } from './work.constant';
import { holdersOf, NOT_HELD_PLAIN } from './work.holding';
import { importableProfiles, kamSheet } from './work.kamImport';
import { projectHead, projectSelect, searchWhere, type ProjectRow } from './work.service';
import { searchTerm } from '../../utils/searchTerm';

// T-280 / ADR 0060 §3.2, §5.3: one search in four groups, from the database only (projects, orders, kam_rows; never
// the live sheet). Every group goes through the access rule of T-279, so another Sales team's project is in none.

export const GROUP_PAGE = 20;
export const GROUPS = ['mine', 'team', 'closed', 'kam'] as const;
export type GroupKey = (typeof GROUPS)[number];
export const GROUP_LABEL: Record<GroupKey, string> = { mine: 'My projects', team: 'My team', closed: 'Closed', kam: 'From KAM' };

export const SEARCH_LIMIT = { max: 60, windowMs: 60_000 } as const;
export const ASK_LIMIT = { max: 5, windowMs: 10 * 60_000 } as const;
export const TOO_MANY = 'Too many tries. Wait a minute and try again.';
export const ASK_ONLY_OPS = 'You cannot do this. Ask your Lead.';
export const VIEW_ONLY = 'You have view-only access.';
export const PROFILE_UNKNOWN = 'This profile is not in the portal. Pick another profile, or ask your Lead.';
export const ALREADY_IN_PORTAL = 'This project is already in the portal. Search for it again.';
export const NO_LEAD = 'This profile’s Sales team has no Lead yet. Ask your Lead to tell Sales.';
export const ASKED = 'The Sales Lead has been asked to add it.';

export const searchRateLimitStore = newSharedRateLimitStore();
const searchLimiter: RateLimiter = createSharedRateLimiter(searchRateLimitStore, 'work-search-groups', SEARCH_LIMIT);
const askLimiter: RateLimiter = createSharedRateLimiter(searchRateLimitStore, 'work-ask-sales', ASK_LIMIT);

const limit = async (l: RateLimiter, userId: string) => {
  if (!(await l.consume(userId)).allowed) throw new AppError(429, TOO_MANY);
};

export const searchGroupsQuerySchema = z.object({
  q: z.string().trim().min(1, 'Type something to search').max(100),
  group: z.enum(GROUPS).optional(),
  cursor: z.string().max(1000).optional(),
});
export type SearchGroupsQuery = z.infer<typeof searchGroupsQuerySchema>;

export const askSalesBodySchema = z
  .object({
    clientUserId: z.string().trim().min(1, 'Enter the Client User ID').max(200),
    profileId: z.string().uuid('Pick a profile'),
    note: z.string().trim().max(500).optional(),
  })
  .strict();
export type AskSalesBody = z.infer<typeof askSalesBodySchema>;

// ───────────────────────── Project groups ─────────────────────────

/** Today's fields (Order Number, name, Client User ID, profile) plus any order's Order ID. */
export const groupTextWhere = (raw: string): Prisma.ProjectWhereInput => {
  const q = searchTerm(raw) ?? '';
  return { OR: [searchWhere(q), { orders: { some: { orderNumber: { contains: q, mode: 'insensitive' } } } }] };
};

/**
 * My team: T-334 / ADR 0071 §6 removed it. It listed a member's team projects on profiles they do not hold, and a
 * member now opens and finds only the profiles they hold (`projectWhere`); the Live profiles board shows the rest
 * with safe fields only. Kept as a group key so older clients asking for it get nothing.
 */
const teamWhere = (_scope: WorkScope): Prisma.ProjectWhereInput | null => null;

const groupWhere = (scope: WorkScope, key: Exclude<GroupKey, 'kam'>, q: string): Prisma.ProjectWhereInput | null => {
  const text = groupTextWhere(q);
  if (key === 'mine') return { AND: [{ workOpen: true }, projectListWhere(scope), text] };
  if (key === 'closed') return { AND: [{ workOpen: false }, projectWhere(scope), text] };
  const team = teamWhere(scope);
  return team ? { AND: [{ workOpen: true }, team, text] } : null;
};

type GroupPage = { key: GroupKey; label: string; rows: unknown[]; nextCursor: string | null; hasMore: boolean; notHeld?: number; notHeldText?: string | null };

/** Latest activity first, then projects with no activity; keyset paged in two phases (ADR 0041). */
const projectPage = async (where: Prisma.ProjectWhereInput, cursor: string | undefined) => {
  const select = { ...projectSelect, profileId: true } as const;
  return phasedPage(
    2,
    decodeCursor(cursor),
    GROUP_PAGE,
    (p, c, take) => {
      const active = p === 0;
      return prisma.project.findMany({
        where: {
          AND: [
            where,
            active ? { workActivityAt: { not: null } } : { workActivityAt: null },
            afterKey('workActivityAt', 'desc', active ? c : c && { ...c, t: null }) as Prisma.ProjectWhereInput,
          ],
        },
        orderBy: active ? [{ workActivityAt: 'desc' }, { id: 'desc' }] : [{ id: 'desc' }],
        take,
        select,
      });
    },
    (r) => ({ t: r.workActivityAt, id: r.id }),
  );
};

const projectGroup = async (scope: WorkScope, key: Exclude<GroupKey, 'kam'>, q: string, cursor?: string): Promise<GroupPage | null> => {
  const where = groupWhere(scope, key, q);
  if (!where) return null;
  const page = await projectPage(where, cursor);
  // The holder of each Sales profile, for "Held by <name>" (or nobody) on open team and own results.
  const holders = key === 'closed' ? new Map() : await holdersOf(page.rows.map((r) => r.profileId));
  const rows = page.rows.map((r) => {
    const row = r as ProjectRow & { profileId: string | null };
    const salesTeamId = row.profile?.salesTeamId ?? null;
    return {
      ...projectHead(row),
      tab: tabOf(row.status),
      ...(key !== 'closed' && salesTeamId ? { heldBy: holders.get(row.profileId ?? '') ?? null } : {}),
    };
  });
  return { key, label: GROUP_LABEL[key], rows, nextCursor: page.nextCursor, hasMore: page.nextCursor !== null };
};

// ───────────────────────── From KAM ─────────────────────────

const kamCursorSchema = z.object({ k: z.string().min(1).max(600) });
const encodeKam = (k: string) => Buffer.from(JSON.stringify({ k }), 'utf8').toString('base64url');
const decodeKam = (s: string | undefined): string | null => {
  if (!s) return null;
  try {
    return kamCursorSchema.parse(JSON.parse(Buffer.from(s, 'base64url').toString('utf8'))).k;
  } catch {
    throw new AppError(400, 'Invalid cursor');
  }
};

/** Sales only: a writer with a Sales team. Super Admin and Viewer, who sit in no team, do not get this group. */
const mayKam = (actor: Actor, scope: WorkScope) => isWriter(actor) && scope.salesTeams.size > 0;

/**
 * Profile name keys of the person's Sales teams: `own` are the profiles they may import (`importableProfiles`), `other`
 * the ones a plain member does not hold now (ADR 0102 §8).
 */
const ownProfileKeys = async (actor: Actor, tree: OrgTree, scope: WorkScope): Promise<{ own: Map<string, string>; other: string[] }> => {
  const names = await prisma.profileName.findMany({
    where: { profile: { salesTeamId: { in: [...scope.salesTeams] }, isActive: true } },
    select: { key: true, profileId: true },
  });
  const allowed = await importableProfiles(prisma, actor, tree, names.map((n) => n.profileId));
  return {
    own: new Map(names.filter((n) => allowed.has(n.profileId)).map((n) => [n.key, n.profileId])),
    other: names.filter((n) => !allowed.has(n.profileId)).map((n) => n.key),
  };
};

const likeOf = (q: string) => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

type KamHit = { projectKey: string; clientUserId: string; profileName: string; orderNumbers: string[]; rowCount: number };

/**
 * How many clients match on profiles the member does not hold. The text is matched on Client User ID and Order ID only:
 * a count on the profile name would let someone spell out a hidden name letter by letter.
 */
const countNotHeld = async (sourceId: string, keys: string[], like: string): Promise<number> => {
  if (keys.length === 0) return 0;
  const [r] = await prisma.$queryRaw<{ n: number }[]>`
    select count(distinct k."projectKey")::int as n
      from kam_rows k
     where k."sourceId" = ${sourceId}::uuid
       and (k."clientUserId" ilike ${like} or (k."orderKey" ilike ${like} and position('|' in k."orderKey") = 0))
       and lower(regexp_replace(btrim(k."profileName"), '\\s+', ' ', 'g')) = any(${keys}::text[])
       and not exists (select 1 from projects p where p."projectKey" = k."projectKey")`;
  return r?.n ?? 0;
};

/**
 * Mirror rows of the current tab (kam_rows) that match the text, on the profiles the person may import, whose Client
 * User ID + Profile is not yet a portal project. One result per client and profile, ordered by that key.
 */
const kamGroup = async (actor: Actor, tree: OrgTree, scope: WorkScope, q: string, cursor?: string): Promise<GroupPage | null> => {
  if (!mayKam(actor, scope)) return null;
  const empty: GroupPage = { key: 'kam', label: GROUP_LABEL.kam, rows: [], nextCursor: null, hasMore: false, notHeld: 0, notHeldText: null };
  const source = await kamSheet.currentSource();
  if (!source) return empty;
  const { own: keys, other } = await ownProfileKeys(actor, tree, scope);
  const after = decodeKam(cursor);
  const like = likeOf(q);
  const notHeld = await countNotHeld(source.id, other, like);
  const hidden = { notHeld, notHeldText: notHeld > 0 ? NOT_HELD_PLAIN : null };
  if (keys.size === 0) return { ...empty, ...hidden };
  const hits = await prisma.$queryRaw<KamHit[]>`
    select k."projectKey" as "projectKey",
           min(k."clientUserId") as "clientUserId",
           min(k."profileName") as "profileName",
           array_agg(distinct k."orderKey") as "orderNumbers",
           count(*)::int as "rowCount"
      from kam_rows k
     where k."sourceId" = ${source.id}::uuid
       and (k."clientUserId" ilike ${like} or k."profileName" ilike ${like} or k."orderKey" ilike ${like})
       and lower(regexp_replace(btrim(k."profileName"), '\\s+', ' ', 'g')) = any(${[...keys.keys()]}::text[])
       and not exists (select 1 from projects p where p."projectKey" = k."projectKey")
       and (${after}::text is null or k."projectKey" > ${after}::text)
     group by k."projectKey"
     order by k."projectKey"
     limit ${GROUP_PAGE + 1}`;
  const page = hits.slice(0, GROUP_PAGE);
  const more = hits.length > GROUP_PAGE;
  const last = page[page.length - 1];
  return {
    key: 'kam',
    label: GROUP_LABEL.kam,
    rows: page.map((h) => ({
      projectKey: h.projectKey,
      clientUserId: h.clientUserId,
      profileName: h.profileName,
      profileId: keys.get(normaliseProfileName(h.profileName)) ?? null,
      // Fallback keys (client|profile|date) are not Order IDs.
      orderNumbers: h.orderNumbers.filter((o) => !o.includes('|')),
      rowCount: h.rowCount,
    })),
    nextCursor: more && last ? encodeKam(last.projectKey) : null,
    hasMore: more,
    ...hidden,
  };
};

// ───────────────────────── Search ─────────────────────────

/** GET /work/search/groups: the four groups (only `group` when asked, for "Show more"). Rate limited per person. */
export const searchGroups = async (actor: Actor, tree: OrgTree, q: SearchGroupsQuery) => {
  await limit(searchLimiter, actor.id);
  const scope = await listScope(prisma, actor, tree);
  const wanted = q.group ? [q.group] : [...GROUPS];
  const cursorFor = (k: GroupKey) => (q.group === k ? q.cursor : undefined);
  const groups = await Promise.all(
    wanted.map((k) => (k === 'kam' ? kamGroup(actor, tree, scope, q.q, cursorFor(k)) : projectGroup(scope, k, q.q, cursorFor(k)))),
  );
  return { q: q.q, groups: groups.filter((g): g is GroupPage => g !== null) };
};

// ───────────────────────── Ask Sales to add ─────────────────────────

/** Ops users only: a writer in an Operation team and in no Sales team. */
const requireOps = (actor: Actor, scope: WorkScope) => {
  if (!isWriter(actor)) throw new AppError(403, VIEW_ONLY);
  if (scope.opsTeams.size === 0 || scope.salesTeams.size > 0) throw new AppError(403, ASK_ONLY_OPS);
};

/**
 * POST /work/search/ask-sales: an Ops user found nothing for a client and profile, and asks the Sales Lead (Head) of
 * that profile's team to add it. Writes an audit row and one notification per Lead. Rate limited per person.
 */
export const askSalesToAdd = async (actor: Actor, tree: OrgTree, body: AskSalesBody) => {
  const scope = await listScope(prisma, actor, tree);
  requireOps(actor, scope);
  await limit(askLimiter, actor.id);
  const profile = await prisma.profile.findFirst({
    where: { id: body.profileId, isActive: true },
    select: { id: true, name: true, salesTeamId: true },
  });
  if (!profile) throw new AppError(404, PROFILE_UNKNOWN);
  const exists = await prisma.project.findFirst({
    where: {
      OR: [
        { projectKey: projectKeyOf(body.clientUserId, profile.name) },
        { profileId: profile.id, clientUserId: { equals: body.clientUserId, mode: 'insensitive' } },
      ],
    },
    select: { id: true },
  });
  if (exists) throw new AppError(409, ALREADY_IN_PORTAL);
  const leads = profile.salesTeamId
    ? await prisma.membership.findMany({
        where: { unitId: profile.salesTeamId, position: 'HEAD', user: { accountStatus: 'ACTIVE', deletedAt: null } },
        select: { userId: true },
      })
    : [];
  const to = [...new Set(leads.map((l) => l.userId))];
  if (to.length === 0) throw new AppError(409, NO_LEAD);
  const me = await prisma.user.findUnique({ where: { id: actor.id }, select: { fullName: true } });
  const byName = me?.fullName ?? 'Someone';
  const text = `${byName} asked you to add ${body.clientUserId} on ${profile.name}. Add the order to the KAM sheet, then import it.`;
  const { publish } = await prisma.$transaction(async (tx) => {
    await writeAudit(tx, {
      entity: 'PROFILE',
      entityId: profile.id,
      action: 'UPDATE',
      actorId: actor.id,
      meta: { event: 'ASK_SALES_TO_ADD', clientUserId: body.clientUserId, recipients: to, ...(body.note ? { note: body.note } : {}) },
    });
    return notify(
      tx,
      to,
      NOTIFICATION_TYPE.ASK_SALES_TO_ADD,
      { profileId: profile.id, profileName: profile.name, clientUserId: body.clientUserId, byId: actor.id, byName, text, ...(body.note ? { note: body.note } : {}) },
      { push: { userIds: to, notice: { title: 'Asked to add a project', body: text, tag: `ask-add-${profile.id}`, url: '/', type: NOTIFICATION_TYPE.ASK_SALES_TO_ADD } } },
    );
  });
  await publish();
  return { message: ASKED };
};

// ───────────────────────── Handlers ─────────────────────────

const callerOf = (req: { actor?: Actor; orgTree?: OrgTree }) => {
  if (!req.actor || !req.orgTree) throw new AppError(401, 'You are not logged in');
  return { actor: req.actor, tree: req.orgTree };
};

export const searchGroupsHandler = catchAsync(async (req, res) => {
  const { actor, tree } = callerOf(req);
  const data = await searchGroups(actor, tree, searchGroupsQuerySchema.parse(req.query));
  sendResponse(res, { statusCode: 200, success: true, message: 'Search done', data });
});

export const askSalesHandler = catchAsync(async (req, res) => {
  const { actor, tree } = callerOf(req);
  const data = await askSalesToAdd(actor, tree, askSalesBodySchema.parse(req.body));
  sendResponse(res, { statusCode: 200, success: true, message: data.message, data });
});
