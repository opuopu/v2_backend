import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// ADR 0144: the "People in this chat" panel (GET/PUT /direct-clients/:id/people-panel and its options).

const state = vi.hoisted(() => ({
  sent: [] as { users: string[]; event: { type?: string } }[],
}));
vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => ({
  personalChannel: (id: string) => `personal:${id}`,
  broadcast: async (users: string[], event: unknown) => {
    state.sent.push({ users, event: event as { type?: string } });
  },
  broadcastStrict: async (users: string[], event: unknown) => {
    state.sent.push({ users, event: event as { type?: string } });
  },
  disconnect: async () => undefined,
  onlineUsers: async () => [],
}));
vi.mock('../../src/lib/jobQueue', () => ({
  enqueueJob: async () => true,
  enqueueWithData: async () => undefined,
}));
vi.mock('../../src/modules/WhatsApp/wa.outbound', () => ({
  enqueueDcSend: async () => undefined,
}));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';
import { bumpUnreadForIn } from '../../src/modules/DirectClient/dc.events';
import { writeLinks } from '../../src/modules/DirectClient/dc.links';
import { dcResyncClient, dcResyncUser } from '../../src/modules/DirectClient/dc.resync';

const tag = randomUUID().slice(0, 8);
const base = '/api/v1/direct-clients';
const auth = (id: string) => ({
  Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret'),
});
const bdNumber = () => `+88017${String(Math.floor(10_000_000 + Math.random() * 89_999_999))}`;

type U = { id: string };
const userIds: string[] = [];
const units: string[] = [];
const clientIds: string[] = [];

const mk = async (name: string, over: Record<string, unknown> = {}): Promise<U> => {
  const u = await prisma.user.create({
    data: {
      employeeId: `PP-${tag}-${name.replace(/\s+/g, '')}`,
      fullName: `${name} ${tag}`,
      email: `pp-${tag}-${name.toLowerCase().replace(/\s+/g, '')}@example.test`,
      accountStatus: 'ACTIVE',
      ...over,
    },
    select: { id: true },
  });
  userIds.push(u.id);
  return u;
};
const dept = async (kind: 'SALES' | 'OPERATION') => {
  const found = await prisma.orgUnit.findFirst({
    where: { departmentKind: kind, type: 'DEPARTMENT' },
    select: { id: true },
  });
  if (found) return found.id;
  const id = (
    await prisma.orgUnit.create({
      data: {
        name: `${kind} ${tag}`,
        type: 'DEPARTMENT',
        departmentKind: kind,
      },
      select: { id: true },
    })
  ).id;
  units.push(id);
  return id;
};
const unit = async (name: string, type: 'SERVICE_LINE' | 'TEAM', parentId: string) => {
  const id = (
    await prisma.orgUnit.create({
      data: { name: `${name} ${tag}`, type, parentId },
      select: { id: true },
    })
  ).id;
  units.push(id);
  return id;
};
const newClient = async (name: string) => {
  const c = await prisma.directClient.create({
    data: {
      name: `${name} ${tag}`,
      whatsappNumber: bdNumber(),
      projectName: `${name} site ${tag}`,
      status: 'UNASSIGNED',
    },
    select: { id: true },
  });
  clientIds.push(c.id);
  return c.id;
};

const path = (id: string) => `${base}/${id}/people-panel`;
const getPanel = (as: U, id: string) => request(app).get(path(id)).set(auth(as.id));
const options = (as: U, id: string, query: string) =>
  request(app)
    .get(`${path(id)}/options?${query}`)
    .set(auth(as.id));
const putPanel = (as: U, id: string, body: object) => request(app).put(path(id)).set(auth(as.id)).send(body);

let sa: U, omA: U, omB: U, tlA1: U, tlA2: U, tlB1: U, a1m1: U, a2m1: U, b1m1: U, shared: U, leaver: U, helper: U, sl1: U, s1m1: U, s1m2: U, sl2: U;
let teamA1: string, teamA2: string, teamB1: string, teamC1: string, salesT1: string, salesT2: string;
let clientId = '';
let otherClientId = '';

const activeMembers = async (id: string) =>
  (
    await prisma.dcMember.findMany({
      where: { clientId: id, leftAt: null },
      select: { userId: true },
    })
  )
    .map((m) => m.userId)
    .sort();
const sorted = (...us: U[]) => us.map((u) => u.id).sort();

type Panel = {
  version: string;
  role: string;
  can: Record<string, string>;
  managers: { id: string; locked: boolean; active: boolean }[];
  opsTeams: {
    id: string;
    managerId: string | null;
    mine: boolean;
    locked: boolean;
    leader: { id: string } | null;
  }[];
  opsMembers: {
    userId: string;
    teamIds: string[];
    locked: boolean;
    active: boolean;
  }[];
  salesTeams: { id: string; locked: boolean }[];
  salesMembers: { userId: string; locked: boolean }[];
  others: { userId: string; locked: boolean }[];
  inChat: {
    userId: string;
    role: string;
    why: string;
    removable: boolean;
    active: boolean;
  }[];
};
const panel = async (as: U, id = clientId): Promise<Panel> => {
  const res = await getPanel(as, id);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.data;
};
/** The full wanted state from a panel body, with overrides. */
const stateOf = (
  p: Panel,
  over: Partial<Record<'managerIds' | 'opsTeamIds' | 'opsMemberIds' | 'salesTeamIds' | 'salesMemberIds' | 'otherIds', string[]>> = {},
) => ({
  version: p.version,
  managerIds: p.managers.map((m) => m.id),
  opsTeamIds: p.opsTeams.map((t) => t.id),
  opsMemberIds: p.opsMembers.map((m) => m.userId),
  salesTeamIds: p.salesTeams.map((t) => t.id),
  salesMemberIds: p.salesMembers.map((m) => m.userId),
  otherIds: p.others.map((m) => m.userId),
  ...over,
});

beforeAll(async () => {
  [sa, omA, omB, tlA1, tlA2, tlB1, a1m1, a2m1, b1m1, shared, leaver, helper, sl1, s1m1, s1m2, sl2] = await Promise.all([
    mk('Nasrin Sultana', { systemRole: 'SUPER_ADMIN' }),
    mk('Md Nur Alam'),
    mk('Anisur Rahman'),
    mk('Tanvir Ahmed'),
    mk('Rubel Hossain'),
    mk('Hasibul Hasan'),
    mk('Raju Mia'),
    mk('Nadia Khan'),
    mk('Sumon Das'),
    mk('Sadia Islam'),
    mk('Kamrul Hasan'),
    mk('Helal Uddin'),
    mk('Lina Begum'),
    mk('Mitu Akter'),
    mk('Shirin Akhter'),
    mk('Jahid Hasan'),
  ]);
  const ops = await dept('OPERATION');
  const lineA = await unit('Panel Web line', 'SERVICE_LINE', ops);
  const lineB = await unit('Panel App line', 'SERVICE_LINE', ops);
  const lineC = await unit('Panel Data line', 'SERVICE_LINE', ops);
  teamA1 = await unit('Panel Code Crafters', 'TEAM', lineA);
  teamA2 = await unit('Panel Pixel Works', 'TEAM', lineA);
  teamB1 = await unit('Panel Neural Nexus', 'TEAM', lineB);
  teamC1 = await unit('Panel Data Desk', 'TEAM', lineC);
  const sales = await dept('SALES');
  salesT1 = await unit('Panel Falcon', 'TEAM', sales);
  salesT2 = await unit('Panel Eagle', 'TEAM', sales);
  await prisma.membership.createMany({
    data: [
      { userId: omA.id, unitId: lineA, position: 'HEAD' },
      { userId: omB.id, unitId: lineB, position: 'HEAD' },
      { userId: tlA1.id, unitId: teamA1, position: 'HEAD' },
      { userId: tlA2.id, unitId: teamA2, position: 'HEAD' },
      { userId: tlB1.id, unitId: teamB1, position: 'HEAD' },
      { userId: a1m1.id, unitId: teamA1 },
      { userId: a2m1.id, unitId: teamA2 },
      { userId: b1m1.id, unitId: teamB1 },
      { userId: shared.id, unitId: teamA1 },
      { userId: shared.id, unitId: teamB1 },
      { userId: leaver.id, unitId: teamA1 },
      { userId: helper.id, unitId: teamC1 },
      { userId: sl1.id, unitId: salesT1, position: 'HEAD' },
      { userId: s1m1.id, unitId: salesT1 },
      { userId: s1m2.id, unitId: salesT1 },
      { userId: sl2.id, unitId: salesT2, position: 'HEAD' },
    ],
  });
  invalidateOrgTree();
  clientId = await newClient('Farhana Akter');
  otherClientId = await newClient('Rashed Karim');
});

beforeEach(() => {
  state.sent.length = 0;
});

afterAll(async () => {
  await prisma.dcAuditLog.deleteMany({
    where: {
      OR: [{ clientId: { in: clientIds } }, { actorId: { in: userIds } }],
    },
  });
  await prisma.directClient.deleteMany({ where: { id: { in: clientIds } } });
  await prisma.dcAccess.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.notification.deleteMany({
    where: { recipientId: { in: userIds } },
  });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('Super Admin', () => {
  it('starts empty with every right', async () => {
    const p = await panel(sa);
    expect(p.role).toBe('SUPER_ADMIN');
    expect(p.can).toEqual({
      managers: 'many',
      opsTeams: 'any',
      opsMembers: 'any',
      salesTeams: 'many',
      salesMembers: 'any',
    });
    expect(typeof p.version).toBe('string');
    expect(p.inChat.find((x) => x.userId === sa.id)).toMatchObject({
      role: 'SUPER_ADMIN',
      why: 'Always',
      removable: false,
    });
  });

  it('two managers → teams grouped by manager → members grouped by team', async () => {
    const m = (await options(sa, clientId, 'kind=managers')).body.data.groups[0].items.map((i: { id: string }) => i.id);
    expect(m).toEqual(expect.arrayContaining([omA.id, omB.id]));
    const t = await options(sa, clientId, `kind=opsTeams&managerIds=${omA.id},${omB.id}`);
    expect(t.status).toBe(200);
    const groups = t.body.data.groups as {
      id: string;
      title: string;
      items: { id: string }[];
    }[];
    expect(groups.map((g) => g.title)).toEqual(["Md's teams", "Anisur's teams"]);
    expect(groups[0].items.map((i) => i.id).sort()).toEqual([teamA1, teamA2].sort());
    expect(groups[1].items.map((i) => i.id)).toEqual([teamB1]);
    expect((groups[1].items[0] as unknown as { sub: string }).sub).toBe(`Leader: Hasibul Hasan ${tag}`);
    const st = (await options(sa, clientId, 'kind=salesTeams')).body.data.groups[0].items as { id: string; sub: string }[];
    expect(st.find((i) => i.id === salesT1)?.sub).toBe(`Leader: Lina Begum ${tag}`);
    const mem = (await options(sa, clientId, `kind=opsMembers&teamIds=${teamA1}`)).body.data.groups[0];
    expect(mem.items[0]).toMatchObject({
      id: tlA1.id,
      auto: true,
      locked: true,
    });
    expect(mem.items.map((i: { id: string }) => i.id)).toEqual(expect.arrayContaining([a1m1.id, shared.id, leaver.id]));
  });

  it('saves the whole state: members, links, single columns, one audit row, one notice each, access for those without', async () => {
    const before = await panel(sa);
    const res = await putPanel(sa, clientId, {
      ...stateOf(before),
      managerIds: [omA.id, omB.id],
      opsTeamIds: [teamA1, teamB1],
      opsMemberIds: [a1m1.id, shared.id, b1m1.id, leaver.id],
      salesTeamIds: [salesT1],
      salesMemberIds: [s1m1.id],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const p: Panel = res.body.data;
    expect(p.version).not.toBe(before.version);
    expect(await activeMembers(clientId)).toEqual(sorted(omA, omB, tlA1, tlB1, a1m1, shared, b1m1, leaver, sl1, s1m1));
    expect(p.opsTeams.find((t) => t.id === teamB1)).toMatchObject({
      managerId: omB.id,
      leader: { id: tlB1.id },
    });
    expect(p.opsMembers.find((m) => m.userId === shared.id)?.teamIds.sort()).toEqual([teamA1, teamB1].sort());
    expect(p.inChat.find((x) => x.userId === tlA1.id)).toMatchObject({
      role: 'TEAM_LEADER',
      why: 'Auto',
      removable: false,
    });
    expect(p.inChat.find((x) => x.userId === a1m1.id)).toMatchObject({
      role: 'MEMBER',
      why: 'Member',
      removable: true,
    });

    const c = await prisma.directClient.findUniqueOrThrow({
      where: { id: clientId },
      select: {
        opsManagerId: true,
        teamId: true,
        salesTeamId: true,
        status: true,
      },
    });
    expect(c).toEqual({
      opsManagerId: omA.id,
      teamId: teamA1,
      salesTeamId: salesT1,
      status: 'ACTIVE',
    });
    expect(
      (
        await prisma.dcClientOpsManager.findMany({
          where: { clientId },
          orderBy: { position: 'asc' },
        })
      ).map((r) => r.userId),
    ).toEqual([omA.id, omB.id]);

    const audits = await prisma.dcAuditLog.findMany({
      where: { clientId, action: 'PEOPLE_CHANGED' },
    });
    expect(audits).toHaveLength(1);
    const notes = await prisma.notification.findMany({
      where: { recipientId: { in: userIds }, type: 'dc.added_to_chat' },
      select: { recipientId: true },
    });
    expect(notes.map((n) => n.recipientId).sort()).toEqual(sorted(omA, omB, tlA1, tlB1, a1m1, shared, b1m1, leaver, sl1, s1m1));

    // A Sales member has no chat access by default: the save gives it, with its own audit line.
    expect(
      await prisma.dcAccess.findUnique({
        where: { userId: s1m1.id },
        select: { useChats: true, manageClients: true, automation: true },
      }),
    ).toEqual({
      useChats: true,
      manageClients: false,
      automation: false,
    });
    const grant = await prisma.dcAuditLog.findFirst({
      where: {
        action: 'ACCESS_CHANGED',
        clientId,
        changes: { path: ['userId'], equals: s1m1.id },
      },
    });
    expect((grant?.changes as { summary: string }).summary).toBe(
      `Direct Clients access given to Mitu Akter ${tag} by Nasrin Sultana ${tag} (added to the chat with Farhana Akter ${tag})`,
    );
    // Someone who already had access (an Ops member by default) is unchanged.
    expect(await prisma.dcAccess.findUnique({ where: { userId: a1m1.id } })).toBeNull();
    expect(
      await prisma.dcAuditLog.count({
        where: {
          action: 'ACCESS_CHANGED',
          changes: { path: ['userId'], equals: a1m1.id },
        },
      }),
    ).toBe(0);
  });

  it('the person given access opens only that chat', async () => {
    expect((await request(app).get(`${base}/${clientId}/messages`).set(auth(s1m1.id))).status).toBe(200);
    expect([403, 404]).toContain((await request(app).get(`${base}/${otherClientId}/messages`).set(auth(s1m1.id))).status);
    expect((await request(app).get(`${base}/`).set(auth(s1m1.id))).status).toBe(403);
  });

  it('a stale version gets 409', async () => {
    const p = await panel(sa);
    const res = await putPanel(sa, clientId, {
      ...stateOf(p),
      version: 'old-version',
    });
    expect(res.status).toBe(409);
    expect(res.body.message).toBe('Someone changed the people in this chat. Reload to see it.');
  });

  it('the older People endpoint still answers', async () => {
    expect((await request(app).get(`${base}/${clientId}/people`).set(auth(sa.id))).status).toBe(200);
  });
});

describe('Ops Manager', () => {
  it('sees managers locked, only own teams open, another manager’s team and members locked', async () => {
    const p = await panel(omA);
    expect(p.role).toBe('OPS_MANAGER');
    expect(p.can).toEqual({
      managers: 'self',
      opsTeams: 'own',
      opsMembers: 'own',
      salesTeams: 'one',
      salesMembers: 'none',
    });
    expect(p.managers.every((m) => m.locked)).toBe(true);
    expect(p.opsTeams.find((t) => t.id === teamA1)).toMatchObject({
      mine: true,
      locked: false,
    });
    expect(p.opsTeams.find((t) => t.id === teamB1)).toMatchObject({
      mine: false,
      locked: true,
    });
    expect(p.opsMembers.find((m) => m.userId === a1m1.id)?.locked).toBe(false);
    expect(p.opsMembers.find((m) => m.userId === b1m1.id)?.locked).toBe(true);
    expect(p.opsMembers.find((m) => m.userId === shared.id)?.locked).toBe(true);
    expect(p.salesMembers.every((m) => m.locked)).toBe(true);
    const t = (await options(omA, clientId, `kind=opsTeams&managerIds=${omA.id},${omB.id}`)).body.data.groups;
    expect(t.map((g: { title: string }) => g.title)).toEqual(['My teams']);
    expect((await options(omA, clientId, 'kind=managers')).status).toBe(403);
    expect((await options(omA, clientId, 'kind=salesMembers')).status).toBe(403);
  });

  it.each([
    ['change the managers', (p: Panel) => stateOf(p, { managerIds: [omA.id] })],
    ['remove another manager’s team', (p: Panel) => stateOf(p, { opsTeamIds: [teamA1] })],
    [
      'remove another manager’s member',
      (p: Panel) =>
        stateOf(p, {
          opsMemberIds: p.opsMembers.map((m) => m.userId).filter((u) => u !== b1m1.id),
        }),
    ],
    [
      'remove someone also in another manager’s team',
      (p: Panel) =>
        stateOf(p, {
          opsMemberIds: p.opsMembers.map((m) => m.userId).filter((u) => u !== shared.id),
        }),
    ],
    ['pick Sales members', (p: Panel) => stateOf(p, { salesMemberIds: [s1m1.id, s1m2.id] })],
    ['pick two Sales teams', (p: Panel) => stateOf(p, { salesTeamIds: [salesT1, salesT2] })],
    ['add a team of another manager', (p: Panel) => stateOf(p, { opsTeamIds: [...p.opsTeams.map((t) => t.id), teamC1] })],
  ])('gets 403 to %s', async (_name, body) => {
    const p = await panel(omA);
    const res = await putPanel(omA, clientId, body(p));
    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.message).toBeTruthy();
  });

  it('adds an own team with a member, then removes it again (leader and member leave)', async () => {
    let p = await panel(omA);
    let res = await putPanel(
      omA,
      clientId,
      stateOf(p, {
        opsTeamIds: [...p.opsTeams.map((t) => t.id), teamA2],
        opsMemberIds: [...p.opsMembers.map((m) => m.userId), a2m1.id],
      }),
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await activeMembers(clientId)).toEqual(expect.arrayContaining([tlA2.id, a2m1.id]));
    p = res.body.data;
    res = await putPanel(
      omA,
      clientId,
      stateOf(p, {
        opsTeamIds: p.opsTeams.map((t) => t.id).filter((t) => t !== teamA2),
      }),
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const now = await activeMembers(clientId);
    expect(now).not.toContain(tlA2.id);
    expect(now).not.toContain(a2m1.id);
  });

  it('may swap the one Sales team', async () => {
    const p = await panel(omA);
    expect((await putPanel(omA, clientId, stateOf(p, { salesTeamIds: [salesT2] }))).status).toBe(200);
    const back = await panel(omA);
    const res = await putPanel(omA, clientId, stateOf(back, { salesTeamIds: [salesT1] }));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    // The Sales member went with the old team; Super Admin puts them back below.
    const again = await panel(sa);
    expect((await putPanel(sa, clientId, stateOf(again, { salesMemberIds: [s1m1.id] }))).status).toBe(200);
  });
});

describe('Sales Leader and read-only people', () => {
  it('a Sales Leader picks only own Sales members; removing keeps access', async () => {
    const p = await panel(sl1);
    expect(p.role).toBe('SALES_LEADER');
    expect(p.can).toEqual({
      managers: 'none',
      opsTeams: 'none',
      opsMembers: 'none',
      salesTeams: 'none',
      salesMembers: 'own',
    });
    expect(p.salesMembers.find((m) => m.userId === s1m1.id)?.locked).toBe(false);
    expect((await putPanel(sl1, clientId, stateOf(p, { opsTeamIds: [teamA1] }))).status).toBe(403);
    expect((await putPanel(sl1, clientId, stateOf(p, { salesTeamIds: [salesT1, salesT2] }))).status).toBe(403);
    expect((await putPanel(sl1, clientId, stateOf(p, { otherIds: [helper.id] }))).status).toBe(400);

    const res = await putPanel(sl1, clientId, stateOf(p, { salesMemberIds: [s1m2.id] }));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const members = await activeMembers(clientId);
    expect(members).toContain(s1m2.id);
    expect(members).not.toContain(s1m1.id);
    expect((await prisma.dcAccess.findUnique({ where: { userId: s1m1.id } }))?.useChats).toBe(true);
    expect((await prisma.dcAccess.findUnique({ where: { userId: s1m2.id } }))?.useChats).toBe(true);
  });

  it('another Sales Leader and a plain member cannot change anything', async () => {
    const res = await putPanel(sl2, clientId, {
      version: 'x',
      managerIds: [],
      opsTeamIds: [],
      opsMemberIds: [],
      salesTeamIds: [],
      salesMemberIds: [],
      otherIds: [],
    });
    expect([403, 404]).toContain(res.status);
    const p = await panel(a1m1);
    expect(p.role).toBe('READ_ONLY');
    expect(p.inChat.every((x) => !x.removable)).toBe(true);
    expect((await putPanel(a1m1, clientId, stateOf(p, { opsMemberIds: [] }))).status).toBe(403);
  });
});

describe('edge cases', () => {
  it('the same person in two teams stays while one team is chosen; removed people lose access and unread', async () => {
    await prisma.$transaction(async (tx) => {
      const m = await tx.dcMessage.create({
        data: {
          clientId,
          direction: 'IN',
          kind: 'TEXT',
          body: 'Is the new page ready?',
        },
        select: { id: true },
      });
      await bumpUnreadForIn(tx, clientId, m.id);
    });
    const p = await panel(sa);
    const res = await putPanel(sa, clientId, stateOf(p, { opsTeamIds: [teamA1] }));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const members = await activeMembers(clientId);
    expect(members).toContain(shared.id);
    expect(members).not.toContain(b1m1.id);
    expect(members).not.toContain(tlB1.id);
    const gone = await prisma.dcMember.findUniqueOrThrow({
      where: { clientId_userId: { clientId, userId: b1m1.id } },
      select: { leftAt: true, unreadCount: true },
    });
    expect(gone.leftAt).not.toBeNull();
    expect(gone.unreadCount).toBe(0);
    expect(state.sent.some((s) => s.event.type === 'dc.removed' && s.users.includes(b1m1.id))).toBe(true);
    expect([403, 404]).toContain((await request(app).get(`${base}/${clientId}/messages`).set(auth(b1m1.id))).status);
  });

  it('a deactivated user shows inactive, is not offered, and leaves on the next save', async () => {
    await prisma.user.update({
      where: { id: leaver.id },
      data: { accountStatus: 'BLOCKED' },
    });
    const p = await panel(sa);
    expect(p.opsMembers.find((m) => m.userId === leaver.id)?.active).toBe(false);
    const offered = (await options(sa, clientId, `kind=opsMembers&teamIds=${teamA1}`)).body.data.groups[0].items.map((i: { id: string }) => i.id);
    expect(offered).not.toContain(leaver.id);
    const notesBefore = await prisma.notification.count({
      where: { recipientId: { in: userIds }, type: 'dc.added_to_chat' },
    });
    expect((await putPanel(sa, clientId, stateOf(p))).status).toBe(200);
    expect(await activeMembers(clientId)).not.toContain(leaver.id);
    expect(
      await prisma.notification.count({
        where: { recipientId: { in: userIds }, type: 'dc.added_to_chat' },
      }),
    ).toBe(notesBefore);
  });

  it('no manager left: the client has no Ops Manager or team, as when Unassigned', async () => {
    const p = await panel(sa);
    const res = await putPanel(sa, clientId, stateOf(p, { managerIds: [], opsTeamIds: [], opsMemberIds: [] }));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const c = await prisma.directClient.findUniqueOrThrow({
      where: { id: clientId },
      select: { opsManagerId: true, teamId: true },
    });
    expect(c).toEqual({ opsManagerId: null, teamId: null });
    expect(await activeMembers(clientId)).toEqual(sorted(sl1, s1m2));
    expect(await prisma.dcClientTeam.count({ where: { clientId } })).toBe(0);
  });
});

describe('people from other teams', () => {
  it('no new ones are offered or accepted; linked ones are kept and can be removed', async () => {
    const id = await newClient('Morium Begum');
    const opts = await options(sa, id, 'kind=others');
    expect(opts.status).toBe(200);
    expect(opts.body.data.groups[0].items).toEqual([]);

    // Super Admin and an Ops Manager cannot add a new one.
    let p = await panel(sa, id);
    const refused = await putPanel(sa, id, stateOf(p, { otherIds: [helper.id] }));
    expect(refused.status).toBe(400);
    expect(refused.body.message).toBe('People from other teams can no longer be added. Add their team instead.');
    expect(await activeMembers(id)).not.toContain(helper.id);

    // Already linked (e.g. from before): kept on save, then removed.
    await prisma.dcMember.createMany({
      data: [
        { clientId: id, userId: helper.id, side: 'OPERATION', source: 'MANUAL', reason: 'OTHER_TEAM', addedById: sa.id },
        { clientId: id, userId: b1m1.id, side: 'OPERATION', source: 'MANUAL', reason: 'OTHER_TEAM', addedById: sa.id },
      ],
    });
    p = await panel(sa, id);
    expect(p.others.map((o) => o.userId).sort()).toEqual(sorted(helper, b1m1));
    const kept = await putPanel(sa, id, stateOf(p));
    expect(kept.status, JSON.stringify(kept.body)).toBe(200);
    expect(await activeMembers(id)).toEqual(sorted(helper, b1m1));

    p = await panel(sa, id);
    expect((await putPanel(sa, id, stateOf(p, { otherIds: [helper.id, a2m1.id] }))).status).toBe(400);
    const removed = await putPanel(sa, id, stateOf(p, { otherIds: [helper.id] }));
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect(await activeMembers(id)).toEqual(sorted(helper));
  });
});

describe('resync with several managers and teams', () => {
  it('adds and keeps the people of the second manager, Operation team and Sales team', async () => {
    const id = await newClient('Shahana Parvin');
    await prisma.$transaction(async (tx) => {
      await writeLinks(tx, id, { managers: [omA.id, omB.id], opsTeams: [teamA1, teamB1], salesTeams: [salesT1, salesT2] });
      await tx.directClient.update({ where: { id }, data: { opsManagerId: omA.id, teamId: teamA1, salesTeamId: salesT1, status: 'ACTIVE' } });
    });
    expect((await dcResyncClient(id)).sort()).toEqual(sorted(omA, omB, tlA1, tlB1, sl1, sl2));
    const rows = await prisma.dcMember.findMany({ where: { clientId: id, leftAt: null }, select: { userId: true, reason: true } });
    const reasonOf = (u: U) => rows.find((r) => r.userId === u.id)?.reason;
    expect([reasonOf(omB), reasonOf(tlB1), reasonOf(sl2)]).toEqual(['OPS_MANAGER', 'TEAM_LEADER', 'SALES_LEADER']);

    await prisma.dcMember.create({ data: { clientId: id, userId: b1m1.id, side: 'OPERATION', source: 'MANUAL', reason: 'TEAM_MEMBER' } });
    for (const u of [omB, tlB1, sl2, b1m1]) expect(await dcResyncUser(u.id)).not.toContain(id);
    expect(await activeMembers(id)).toEqual(sorted(omA, omB, tlA1, tlB1, sl1, sl2, b1m1));
    expect(await dcResyncClient(id)).toEqual([]);

    // Once the second team is no longer linked, its Head and member leave.
    await prisma.$transaction((tx) => writeLinks(tx, id, { opsTeams: [teamA1] }));
    expect(await dcResyncUser(b1m1.id)).toContain(id);
    expect(await dcResyncUser(tlB1.id)).toContain(id);
    expect(await activeMembers(id)).toEqual(sorted(omA, omB, tlA1, sl1, sl2));
  });
});
