import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// ADR 0145: who sees a client's contact details in its chat, and who may change that on the people panel.

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => ({
  personalChannel: (id: string) => `personal:${id}`,
  broadcast: async () => undefined,
  broadcastStrict: async () => undefined,
  disconnect: async () => undefined,
  onlineUsers: async () => [],
}));
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async () => undefined }));
vi.mock('../../src/modules/WhatsApp/wa.outbound', () => ({ enqueueDcSend: async () => undefined }));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';
import { loadContactGrantedClientIds, seesContacts } from '../../src/modules/DirectClient/dc.contact-access';

const tag = randomUUID().slice(0, 8);
const base = '/api/v1/direct-clients';
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
const bdNumber = () => `+88018${String(Math.floor(10_000_000 + Math.random() * 89_999_999))}`;

type U = { id: string };
const userIds: string[] = [];
const units: string[] = [];
let clientId = '';

const mk = async (name: string, over: Record<string, unknown> = {}): Promise<U> => {
  const u = await prisma.user.create({
    data: {
      employeeId: `CA-${tag}-${name.replace(/\s+/g, '')}`,
      fullName: `${name} ${tag}`,
      email: `ca-${tag}-${name.toLowerCase().replace(/\s+/g, '')}@example.test`,
      accountStatus: 'ACTIVE',
      ...over,
    },
    select: { id: true },
  });
  userIds.push(u.id);
  return u;
};
const dept = async (kind: 'SALES' | 'OPERATION') => {
  const found = await prisma.orgUnit.findFirst({ where: { departmentKind: kind, type: 'DEPARTMENT' }, select: { id: true } });
  if (found) return found.id;
  const id = (await prisma.orgUnit.create({ data: { name: `${kind} ${tag}`, type: 'DEPARTMENT', departmentKind: kind }, select: { id: true } })).id;
  units.push(id);
  return id;
};
const unit = async (name: string, type: 'SERVICE_LINE' | 'TEAM', parentId: string) => {
  const id = (await prisma.orgUnit.create({ data: { name: `${name} ${tag}`, type, parentId }, select: { id: true } })).id;
  units.push(id);
  return id;
};

type Person = { userId: string; name: string; sub: string; granted: boolean; byRole: boolean; locked: boolean };
type Panel = {
  version: string;
  contact: { can: string; people: Person[] };
  managers: { id: string }[];
  opsTeams: { id: string }[];
  opsMembers: { userId: string }[];
  salesTeams: { id: string }[];
  salesMembers: { userId: string }[];
  others: { userId: string }[];
};
const path = `${base}/`;
const panel = async (as: U): Promise<Panel> => {
  const res = await request(app).get(`${path}${clientId}/people-panel`).set(auth(as.id));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.data;
};
const body = (p: Panel, over: Record<string, unknown> = {}) => ({
  version: p.version,
  managerIds: p.managers.map((m) => m.id),
  opsTeamIds: p.opsTeams.map((t) => t.id),
  opsMemberIds: p.opsMembers.map((m) => m.userId),
  salesTeamIds: p.salesTeams.map((t) => t.id),
  salesMemberIds: p.salesMembers.map((m) => m.userId),
  otherIds: p.others.map((m) => m.userId),
  ...over,
});
const put = (as: U, b: object) => request(app).put(`${path}${clientId}/people-panel`).set(auth(as.id)).send(b);
const granted = async () =>
  (await prisma.dcContactAccess.findMany({ where: { clientId }, select: { userId: true } })).map((g) => g.userId).sort();
const ids = (...us: U[]) => us.map((u) => u.id).sort();

let sa: U, omA: U, omB: U, tlA1: U, tlB1: U, a1m1: U, b1m1: U, sl1: U, s1m1: U, sl2: U, s2m1: U, helper: U, outsider: U;
let teamA1: string, teamB1: string, salesT1: string, salesT2: string;

beforeAll(async () => {
  [sa, omA, omB, tlA1, tlB1, a1m1, b1m1, sl1, s1m1, sl2, s2m1, helper, outsider] = await Promise.all([
    mk('Nasrin Sultana', { systemRole: 'SUPER_ADMIN' }),
    mk('Md Nur Alam'),
    mk('Anisur Rahman'),
    mk('Tanvir Ahmed'),
    mk('Hasibul Hasan'),
    mk('Raju Mia'),
    mk('Sumon Das'),
    mk('Lina Begum'),
    mk('Mitu Akter'),
    mk('Jahid Hasan'),
    mk('Shirin Akhter'),
    mk('Helal Uddin'),
    mk('Rina Parvin'),
  ]);
  const ops = await dept('OPERATION');
  const lineA = await unit('Contact Web line', 'SERVICE_LINE', ops);
  const lineB = await unit('Contact App line', 'SERVICE_LINE', ops);
  const lineC = await unit('Contact Data line', 'SERVICE_LINE', ops);
  teamA1 = await unit('Binary Bards', 'TEAM', lineA);
  const teamA2 = await unit('Pixel Works', 'TEAM', lineA);
  teamB1 = await unit('Neural Nexus', 'TEAM', lineB);
  const teamC1 = await unit('Data Desk', 'TEAM', lineC);
  const sales = await dept('SALES');
  salesT1 = await unit('Sales Alpha', 'TEAM', sales);
  salesT2 = await unit('Sales Beta', 'TEAM', sales);
  await prisma.membership.createMany({
    data: [
      { userId: omA.id, unitId: lineA, position: 'HEAD' },
      { userId: omB.id, unitId: lineB, position: 'HEAD' },
      { userId: tlA1.id, unitId: teamA1, position: 'HEAD' },
      { userId: tlB1.id, unitId: teamB1, position: 'HEAD' },
      { userId: a1m1.id, unitId: teamA1 },
      { userId: b1m1.id, unitId: teamB1 },
      { userId: helper.id, unitId: teamC1 },
      { userId: outsider.id, unitId: teamA2 },
      { userId: sl1.id, unitId: salesT1, position: 'HEAD' },
      { userId: s1m1.id, unitId: salesT1 },
      { userId: sl2.id, unitId: salesT2, position: 'HEAD' },
      { userId: s2m1.id, unitId: salesT2 },
    ],
  });
  invalidateOrgTree();
  clientId = (
    await prisma.directClient.create({
      data: { name: `Farhana Akter ${tag}`, whatsappNumber: bdNumber(), projectName: `Farhana site ${tag}`, status: 'UNASSIGNED' },
      select: { id: true },
    })
  ).id;

  const p = await panel(sa);
  const res = await put(
    sa,
    body(p, {
      managerIds: [omA.id, omB.id],
      opsTeamIds: [teamA1, teamB1],
      opsMemberIds: [a1m1.id, b1m1.id],
      salesTeamIds: [salesT1, salesT2],
      salesMemberIds: [s1m1.id, s2m1.id],
    }),
  );
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  // An older "other team" link: in the chat, but not eligible.
  await prisma.dcMember.create({ data: { clientId, userId: helper.id, side: 'OPERATION', source: 'MANUAL', reason: 'OTHER_TEAM' } });
});

afterAll(async () => {
  await prisma.dcAuditLog.deleteMany({ where: { OR: [{ clientId }, { actorId: { in: userIds } }] } });
  await prisma.directClient.deleteMany({ where: { id: clientId } });
  await prisma.dcAccess.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

const find = (p: Panel, u: U) => p.contact.people.find((x) => x.userId === u.id);

describe('GET people panel: contact', () => {
  it('Super Admin: eligible people open, by-role people locked, other-team people left out', async () => {
    const p = await panel(sa);
    expect(p.contact.can).toBe('any');
    expect(find(p, a1m1)).toMatchObject({ sub: `Member · Binary Bards ${tag}`, granted: false, byRole: false, locked: false });
    expect(find(p, tlA1)).toMatchObject({ sub: `Team Leader · Binary Bards ${tag}`, locked: false });
    expect(find(p, s1m1)).toMatchObject({ sub: `Sales member · Sales Alpha ${tag}`, locked: false });
    expect(find(p, omA)).toMatchObject({ sub: 'Ops Manager', byRole: true, locked: true });
    expect(find(p, sl1)).toMatchObject({ sub: 'Sales Leader', byRole: true, locked: true });
    expect(find(p, sa)).toMatchObject({ sub: 'Super Admin', byRole: true, locked: true });
    expect(find(p, helper)).toBeUndefined();
    expect(find(p, outsider)).toBeUndefined();
  });

  it('Ops Manager: own team members and leader open, the other manager’s and Sales people locked', async () => {
    const p = await panel(omA);
    expect(p.contact.can).toBe('own');
    expect(find(p, a1m1)?.locked).toBe(false);
    expect(find(p, tlA1)?.locked).toBe(false);
    expect(find(p, b1m1)?.locked).toBe(true);
    expect(find(p, tlB1)?.locked).toBe(true);
    expect(find(p, s1m1)?.locked).toBe(true);
  });

  it('Sales Leader: own Sales members open; a Team Leader sees everything locked', async () => {
    const p = await panel(sl1);
    expect(p.contact.can).toBe('own');
    expect(find(p, s1m1)?.locked).toBe(false);
    expect(find(p, s2m1)?.locked).toBe(true);
    expect(find(p, a1m1)?.locked).toBe(true);
    const t = await panel(tlA1);
    expect(t.contact.can).toBe('none');
    expect(t.contact.people.every((x) => x.locked)).toBe(true);
  });
});

describe('PUT people panel: contactIds', () => {
  it('Super Admin gives any eligible person access, one audit row each', async () => {
    const p = await panel(sa);
    const res = await put(sa, body(p, { contactIds: [a1m1.id, b1m1.id, s2m1.id] }));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await granted()).toEqual(ids(a1m1, b1m1, s2m1));
    expect(res.body.data.contact.people.find((x: Person) => x.userId === a1m1.id).granted).toBe(true);
    expect(await prisma.dcAuditLog.count({ where: { clientId, action: 'CONTACT_ACCESS_GRANTED' } })).toBe(3);
  });

  it('people who are not eligible get 400', async () => {
    const p = await panel(sa);
    const msg = 'Only people from the teams chosen above can be given access.';
    for (const u of [helper, outsider, omA, sl1]) {
      const res = await put(sa, body(p, { contactIds: [a1m1.id, b1m1.id, s2m1.id, u.id] }));
      expect(res.status, u.id).toBe(400);
      expect(res.body.message).toBe(msg);
    }
    expect(await granted()).toEqual(ids(a1m1, b1m1, s2m1));
  });

  it('Ops Manager changes own team people only', async () => {
    let p = await panel(omA);
    const ok = await put(omA, body(p, { contactIds: [a1m1.id, b1m1.id, s2m1.id, tlA1.id] }));
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(await granted()).toEqual(ids(a1m1, b1m1, s2m1, tlA1));
    p = await panel(omA);
    expect((await put(omA, body(p, { contactIds: [a1m1.id, s2m1.id, tlA1.id] }))).status).toBe(403);
    expect((await put(omA, body(p, { contactIds: [a1m1.id, b1m1.id, s2m1.id, tlA1.id, tlB1.id] }))).status).toBe(403);
    expect((await put(omA, body(p, { contactIds: [a1m1.id, b1m1.id, tlA1.id] }))).status).toBe(403);
  });

  it('Sales Leader changes own Sales members only', async () => {
    let p = await panel(sl1);
    const ok = await put(sl1, body(p, { contactIds: [a1m1.id, b1m1.id, s2m1.id, tlA1.id, s1m1.id] }));
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    p = await panel(sl1);
    expect((await put(sl1, body(p, { contactIds: [b1m1.id, s2m1.id, tlA1.id, s1m1.id] }))).status).toBe(403);
    expect((await put(sl1, body(p, { contactIds: [a1m1.id, b1m1.id, tlA1.id, s1m1.id] }))).status).toBe(403);
    expect(await granted()).toEqual(ids(a1m1, b1m1, s2m1, tlA1, s1m1));
  });

  it('a Team Leader and a member cannot change it', async () => {
    for (const u of [tlA1, a1m1]) {
      const p = await panel(u);
      expect((await put(u, body(p, { contactIds: [] }))).status).toBe(403);
    }
    expect(await granted()).toEqual(ids(a1m1, b1m1, s2m1, tlA1, s1m1));
  });

  it('a save without contactIds keeps the grants', async () => {
    const p = await panel(sa);
    const res = await put(sa, body(p));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await granted()).toEqual(ids(a1m1, b1m1, s2m1, tlA1, s1m1));
  });

  it('removing a team drops its people’s grants, even when the old list is sent', async () => {
    const p = await panel(sa);
    const current = p.contact.people.filter((x) => x.granted).map((x) => x.userId);
    const res = await put(sa, body(p, { opsTeamIds: [teamA1], opsMemberIds: [a1m1.id], contactIds: current }));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await granted()).toEqual(ids(a1m1, s2m1, tlA1, s1m1));
    expect(
      await prisma.dcAuditLog.count({ where: { clientId, action: 'CONTACT_ACCESS_REVOKED', changes: { path: ['userId'], equals: b1m1.id } } }),
    ).toBe(1);
  });

  it('a member taken out of the chat loses the grant; the batch helper agrees', async () => {
    expect(await loadContactGrantedClientIds(prisma, s2m1.id, [clientId])).toEqual(new Set([clientId]));
    const p = await panel(sa);
    const res = await put(sa, body(p, { salesTeamIds: [salesT1] }));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await granted()).toEqual(ids(a1m1, tlA1, s1m1));
    expect(await loadContactGrantedClientIds(prisma, s2m1.id, [clientId])).toEqual(new Set());
  });
});

describe('seesContacts', () => {
  const roles = (over: Partial<{ superAdmin: boolean; maySeeNames: boolean; live: boolean }> = {}) => ({
    roles: { userId: 'u1', live: true, superAdmin: false, maySeeNames: false, ...over },
  });
  const grants = [{ userId: 'u1' }];
  it('by role, by grant while a member, never otherwise', () => {
    expect(seesContacts(roles({ superAdmin: true, maySeeNames: true }), { id: 'c' })).toBe(true);
    expect(seesContacts(roles({ maySeeNames: true }), { id: 'c' })).toBe(true);
    expect(seesContacts(roles(), { id: 'c', grants, viewerIsMember: true })).toBe(true);
    expect(seesContacts(roles(), { id: 'c', grants, viewerIsMember: false })).toBe(false);
    expect(seesContacts(roles(), { id: 'c', grants })).toBe(false);
    expect(seesContacts(roles(), { id: 'c', grants: [{ userId: 'u2' }], viewerIsMember: true })).toBe(false);
    expect(seesContacts(roles({ live: false }), { id: 'c', grants, viewerIsMember: true })).toBe(false);
  });
});
