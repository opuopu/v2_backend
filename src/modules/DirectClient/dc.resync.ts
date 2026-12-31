import { getOrgTree } from '../../authz/orgTree';
import { prisma } from '../../lib/prisma';
import { dropContactGrants } from './dc.contact-access';
import { loadDcViewers } from './dc.context';
import { publishDcClient, publishDcRemoved } from './dc.events';
import { dcClientLinksInclude, linksOf, type DcLinks } from './dc.links';
import { resolveRoutingPeople, type DcMemberAdd, type DcRoutingPeople } from './dc.membership';

// ADR 0140 §6: people who left a team, changed role, were deactivated or lost useChats leave the chats they joined
// for that reason. Run by the `dc-resync-members` job (every 10 minutes) and after an access change, so no existing
// membership or user code changes.

// ADR 0144: every chosen manager and team counts (the dc_client_* link rows), not only the first in the single columns.
type Row = { clientId: string; reason: string; links: DcLinks };

/** Ends the member rows this person no longer qualifies for. Returns the client ids they left. */
export const dcResyncUser = async (userId: string, now: Date = new Date()): Promise<string[]> => {
  const tree = await getOrgTree();
  const [viewer, rows, mems] = await Promise.all([
    loadDcViewers(prisma, [userId], tree).then((m) => m.get(userId)),
    prisma.dcMember.findMany({
      where: { userId, leftAt: null },
      select: { clientId: true, reason: true, client: { select: { opsManagerId: true, teamId: true, salesTeamId: true, ...dcClientLinksInclude } } },
    }).then((list) => list.map((r): Row => ({ clientId: r.clientId, reason: r.reason, links: linksOf(r.client) }))),
    prisma.membership.findMany({ where: { userId }, select: { unitId: true, position: true } }),
  ]);
  if (!rows.length) return [];
  const pos = new Map(mems.map((m) => [m.unitId, m.position]));
  const allGone = !viewer || !viewer.roles.live || viewer.roles.superAdmin || !viewer.access.useChats;
  const keeps = (r: Row): boolean => {
    if (allGone || !viewer) return false;
    const l = r.links;
    switch (r.reason) {
      case 'OPS_MANAGER':
        return l.managers.includes(userId) && viewer.roles.opsHeadLines.length > 0;
      case 'TEAM_LEADER':
        return l.opsTeams.some((t) => pos.get(t) === 'HEAD');
      case 'SALES_LEADER':
        return l.salesTeams.some((t) => ['HEAD', 'DEPUTY'].includes(pos.get(t) ?? ''));
      case 'TEAM_MEMBER':
        return l.opsTeams.some((t) => pos.has(t));
      case 'OTHER_TEAM':
        return viewer.roles.ledTeams.length + viewer.roles.opsMemberTeams.length > 0;
      case 'SALES_MEMBER':
        return l.salesTeams.some((t) => pos.has(t));
      default:
        return true;
    }
  };
  const leave = rows.filter((r) => !keeps(r)).map((r) => r.clientId);
  if (!leave.length) return [];
  await prisma.$transaction(async (tx) => {
    await tx.dcMember.updateMany({ where: { userId, clientId: { in: leave }, leftAt: null }, data: { leftAt: now, unreadCount: 0 } });
    await dropContactGrants(tx, { clientIds: leave, userIds: [userId] }, null, 'resync');
    await tx.dcAuditLog.createMany({ data: leave.map((clientId) => ({ clientId, actorId: null, action: 'PEOPLE_CHANGED', changes: { removed: [userId], by: 'resync' } })) });
  });
  for (const clientId of leave) {
    await publishDcRemoved(prisma, clientId, [userId]);
    await publishDcClient(prisma, clientId);
  }
  return leave;
};

/** Adds the automatic people the client's routing brings but who are not in yet (a new team Head, say). */
export const dcResyncClient = async (clientId: string, now: Date = new Date()): Promise<string[]> => {
  const added = await prisma.$transaction(async (tx) => {
    const c = await tx.directClient.findUnique({
      where: { id: clientId },
      select: { opsManagerId: true, teamId: true, salesTeamId: true, status: true, ...dcClientLinksInclude },
    });
    if (!c || c.status === 'ARCHIVED') return [];
    // ADR 0144: the people of every linked manager and team, in link order (the first reason per person wins).
    const links = linksOf(c);
    const n = Math.max(links.managers.length, links.opsTeams.length, links.salesTeams.length);
    const routes = Array.from({ length: n }, (_, i) => ({ opsManagerId: links.managers[i] ?? null, teamId: links.opsTeams[i] ?? null, salesTeamId: links.salesTeams[i] ?? null }));
    const found: DcRoutingPeople[] = [];
    for (const r of routes) found.push(await resolveRoutingPeople(tx, r));
    const people = {
      managers: found.map((p) => p.opsManager),
      teamLeaders: found.flatMap((p) => p.teamLeaders),
      salesLeaders: found.flatMap((p) => p.salesLeaders),
    };
    const active = new Set((await tx.dcMember.findMany({ where: { clientId, leftAt: null }, select: { userId: true } })).map((m) => m.userId));
    const wanted = new Map<string, DcMemberAdd>();
    const want = (u: string | null, reason: DcMemberAdd['reason'], side: DcMemberAdd['side']) => {
      if (u && !active.has(u) && !wanted.has(u)) wanted.set(u, { userId: u, side, source: 'AUTO', reason });
    };
    for (const u of people.managers) want(u, 'OPS_MANAGER', 'OPERATION');
    for (const u of people.teamLeaders) want(u, 'TEAM_LEADER', 'OPERATION');
    for (const u of people.salesLeaders) want(u, 'SALES_LEADER', 'SALES');
    for (const a of wanted.values()) {
      const data = { side: a.side, source: a.source, reason: a.reason, addedById: null, leftAt: null, joinedAt: now, unreadCount: 0 };
      await tx.dcMember.upsert({ where: { clientId_userId: { clientId, userId: a.userId } }, create: { clientId, userId: a.userId, ...data }, update: data });
    }
    if (wanted.size) await tx.dcAuditLog.create({ data: { clientId, actorId: null, action: 'PEOPLE_CHANGED', changes: { added: [...wanted.keys()], by: 'resync' } } });
    return [...wanted.keys()];
  });
  if (added.length) await publishDcClient(prisma, clientId);
  return added;
};

/** The `dc-resync-members` job. */
export const dcResyncMembers = async (): Promise<void> => {
  const users = await prisma.dcMember.findMany({ where: { leftAt: null }, select: { userId: true }, distinct: ['userId'] });
  for (const u of users) await dcResyncUser(u.userId);
  const clients = await prisma.directClient.findMany({
    where: {
      status: { not: 'ARCHIVED' },
      OR: [
        { opsManagerId: { not: null } },
        { teamId: { not: null } },
        { salesTeamId: { not: null } },
        { opsManagerLinks: { some: {} } },
        { teamLinks: { some: {} } },
        { salesTeamLinks: { some: {} } },
      ],
    },
    select: { id: true },
  });
  for (const c of clients) await dcResyncClient(c.id);
};
