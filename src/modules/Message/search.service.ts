import { Prisma } from '../../../generated/prisma/client';
import type { Actor } from '../../authz/types';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { limitSearch } from './rateLimits';
import type { SearchQuery } from './search.validation';

// Markers around matched words in ts_headline. They are stripped from the text first, so the
// service can split the snippet into plain segments. The client never receives HTML.
const OPEN = '⟦';
const CLOSE = '⟧';
const HEADLINE_OPTIONS = `StartSel=${OPEN}, StopSel=${CLOSE}, MaxFragments=1, MaxWords=25, MinWords=8`;
const GROUP_LIMIT = 10;
const PEOPLE_LIMIT = 10;
const SNIPPET_RADIUS = 60;

export type SnippetPart = { text: string; match: boolean };

const escapeLike = (v: string) => v.replace(/[\\%_]/g, (c) => `\\${c}`);

const parseHeadline = (headline: string): SnippetPart[] => {
  const parts: SnippetPart[] = [];
  let rest = headline;
  while (rest.length > 0) {
    const open = rest.indexOf(OPEN);
    if (open === -1) {
      parts.push({ text: rest, match: false });
      break;
    }
    if (open > 0) parts.push({ text: rest.slice(0, open), match: false });
    const close = rest.indexOf(CLOSE, open);
    if (close === -1) {
      parts.push({ text: rest.slice(open + 1), match: false });
      break;
    }
    parts.push({ text: rest.slice(open + 1, close), match: true });
    rest = rest.slice(close + 1);
  }
  return parts.filter((p) => p.text.length > 0);
};

/** For matches the dictionary missed (a partial word or an order number): highlight the typed text itself. */
const manualSnippet = (body: string, q: string): SnippetPart[] => {
  const at = body.toLowerCase().indexOf(q.toLowerCase());
  if (at === -1) return [{ text: body.slice(0, SNIPPET_RADIUS * 2), match: false }];
  const start = Math.max(0, at - SNIPPET_RADIUS);
  const end = Math.min(body.length, at + q.length + SNIPPET_RADIUS);
  return [
    { text: `${start > 0 ? '…' : ''}${body.slice(start, at)}`, match: false },
    { text: body.slice(at, at + q.length), match: true },
    { text: `${body.slice(at + q.length, end)}${end < body.length ? '…' : ''}`, match: false },
  ].filter((p) => p.text.length > 0);
};

const mineSql = (userId: string) =>
  Prisma.sql`SELECT cm."conversationId" FROM conversation_members cm WHERE cm."userId" = ${userId}::uuid AND cm."leftAt" IS NULL`;

const searchGroups = async (actor: Actor, q: string, like: string) =>
  prisma.$queryRaw<{ id: string; name: string; type: string; isArchived: boolean; lastMessageAt: Date | null }[]>`
    SELECT c.id, c.name, c.type, c."isArchived", c."lastMessageAt"
    FROM conversations c
    WHERE c.id IN (${mineSql(actor.id)})
      AND c.type <> 'DIRECT' AND c.name IS NOT NULL
      AND (c.name ILIKE ${like} OR c.name % ${q})
    ORDER BY c."isArchived" ASC, c."lastMessageAt" DESC NULLS LAST
    LIMIT ${GROUP_LIMIT}`;

/** People to start a chat with: active colleagues, safe fields only, plus any chat already open. */
const searchPeople = async (actor: Actor, q: string, like: string) => {
  const people = await prisma.$queryRaw<{ id: string; fullName: string; employeeId: string }[]>`
    SELECT u.id, u."fullName", u."employeeId"
    FROM users u
    WHERE u."accountStatus" = 'ACTIVE' AND u."deletedAt" IS NULL AND u.id <> ${actor.id}::uuid
      AND (u."fullName" ILIKE ${like} OR u."fullName" % ${q} OR u."employeeId" ILIKE ${like})
    ORDER BY similarity(u."fullName", ${q}) DESC, u."fullName" ASC
    LIMIT ${PEOPLE_LIMIT}`;
  if (people.length === 0) return [];
  const keys = people.map((p) => (actor.id < p.id ? `${actor.id}:${p.id}` : `${p.id}:${actor.id}`));
  const directs = await prisma.conversation.findMany({
    where: { directKey: { in: keys }, members: { some: { userId: actor.id, leftAt: null } } },
    select: { id: true, directKey: true },
  });
  const byKey = new Map(directs.map((d) => [d.directKey, d.id]));
  return people.map((p, i) => ({ ...p, directConversationId: byKey.get(keys[i]) ?? null }));
};

type MessageHit = {
  id: bigint;
  conversationId: string;
  senderId: string;
  senderName: string;
  createdAt: Date;
  body: string;
  headline: string;
  conversationName: string | null;
  conversationType: string;
  isArchived: boolean;
  hasFile: boolean;
};

const searchMessages = async (actor: Actor, query: SearchQuery, like: string) => {
  const { q, limit, page } = query;
  const filters: Prisma.Sql[] = [];
  if (query.from) filters.push(Prisma.sql`AND m."senderId" = ${query.from}::uuid`);
  if (query.in) filters.push(Prisma.sql`AND m."conversationId" = ${query.in}::uuid`);
  if (query.hasFile) filters.push(Prisma.sql`AND EXISTS (SELECT 1 FROM message_attachments a WHERE a."messageId" = m.id)`);
  if (query.after) filters.push(Prisma.sql`AND m."createdAt" >= ${query.after}`);
  if (query.before) filters.push(Prisma.sql`AND m."createdAt" < ${query.before}`);
  if (query.mentionsMe) filters.push(Prisma.sql`AND ${actor.id}::uuid = ANY (m."mentionIds")`);

  // Rank and page first, then build snippets only for the rows that are returned.
  const rows = await prisma.$queryRaw<(MessageHit & { rank: number })[]>`
    WITH q AS (SELECT websearch_to_tsquery('english', ${q}) AS tsq)
    SELECT hit.id, hit."conversationId", hit."senderId", hit."senderName", hit."createdAt", hit.body, hit.rank,
           hit."conversationName", hit."conversationType", hit."isArchived", hit."hasFile",
           ts_headline('english', regexp_replace(hit.body, '[⟦⟧]', '', 'g'), q.tsq, ${HEADLINE_OPTIONS}) AS headline
    FROM (
      SELECT m.id, m."conversationId", m."senderId", u."fullName" AS "senderName", m."createdAt", m.body,
             ts_rank(m."searchVector", q.tsq) AS rank,
             c.name AS "conversationName", c.type::text AS "conversationType", c."isArchived",
             EXISTS (SELECT 1 FROM message_attachments a WHERE a."messageId" = m.id) AS "hasFile"
      FROM messages m
      JOIN conversations c ON c.id = m."conversationId"
      JOIN users u ON u.id = m."senderId"
      CROSS JOIN q
      WHERE m."conversationId" IN (${mineSql(actor.id)})
        AND m."deletedAt" IS NULL AND m.body IS NOT NULL
        AND (m."searchVector" @@ q.tsq OR m.body ILIKE ${like})
        ${filters.length > 0 ? Prisma.join(filters, ' ') : Prisma.empty}
      ORDER BY rank DESC, m.id DESC
      LIMIT ${limit + 1} OFFSET ${(page - 1) * limit}
    ) hit CROSS JOIN q
    ORDER BY hit.rank DESC, hit.id DESC`;

  const hasMore = rows.length > limit;
  const hits = rows.slice(0, limit);

  // A one-to-one chat has no name: show the other person.
  const directIds = [...new Set(hits.filter((h) => h.conversationType === 'DIRECT').map((h) => h.conversationId))];
  const others = directIds.length
    ? await prisma.conversationMember.findMany({
        where: { conversationId: { in: directIds }, userId: { not: actor.id } },
        select: { conversationId: true, user: { select: { fullName: true } } },
      })
    : [];
  const otherName = new Map(others.map((o) => [o.conversationId, o.user.fullName]));

  const results = hits.map((h) => {
    const marked = h.headline.includes(OPEN);
    return {
      messageId: h.id.toString(),
      conversationId: h.conversationId,
      conversationName: h.conversationType === 'DIRECT' ? (otherName.get(h.conversationId) ?? null) : h.conversationName,
      conversationType: h.conversationType,
      isArchived: h.isArchived,
      sender: { id: h.senderId, fullName: h.senderName },
      createdAt: h.createdAt,
      hasFile: h.hasFile,
      snippet: marked ? parseHeadline(h.headline) : manualSnippet(h.body, q),
    };
  });
  return { results, hasMore };
};

export const search = async (actor: Actor, query: SearchQuery) => {
  await limitSearch(actor.id);
  const like = `%${escapeLike(query.q)}%`;
  const empty = { groups: [], people: [], messages: [], hasMoreMessages: false };

  if (query.in) {
    const member = await prisma.conversationMember.findFirst({
      where: { conversationId: query.in, userId: actor.id, leftAt: null },
      select: { id: true },
    });
    if (!member) throw new AppError(404, 'Conversation not found');
  }

  const wantGroups = query.type === 'all' || query.type === 'groups';
  const wantPeople = query.type === 'all' || query.type === 'people';
  const wantMessages = query.type === 'all' || query.type === 'messages';
  const [groups, people, messages] = await Promise.all([
    wantGroups ? searchGroups(actor, query.q, like) : [],
    wantPeople ? searchPeople(actor, query.q, like) : [],
    wantMessages ? searchMessages(actor, query, like) : { results: [], hasMore: false },
  ]);
  return {
    ...empty,
    groups: groups.map((g) => ({ ...g, lastMessageAt: g.lastMessageAt })),
    people,
    messages: messages.results,
    hasMoreMessages: messages.hasMore,
  };
};
