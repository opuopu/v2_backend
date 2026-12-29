import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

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

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';

// Access page filters (team, role), the "everyone matching" list for header ticks, and the filter options.

const tag = randomUUID().slice(0, 8);
const base = '/api/v1/direct-clients';
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });

type U = { id: string };
const userIds: string[] = [];
const units: string[] = [];

const mk = async (name: string, over: Record<string, unknown> = {}): Promise<U> => {
  const u = await prisma.user.create({
    data: { employeeId: `DCF-${tag}-${name}`, fullName: `${name} ${tag}`, email: `dcf-${tag}-${name.toLowerCase().replace(/\s+/g, '')}@example.test`, accountStatus: 'ACTIVE', ...over },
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
const get = (as: U, path: string) => request(app).get(`${base}${path}`).set(auth(as.id));
const people = (body: any) => body.data.filter((r: any) => r.kind === 'person');

let sa: U, om: U, omB: U, omDeputy: U, tl: U, m1: U, m2: U, helper: U, lineMember: U, sl: U, sd: U, sm: U, sl2: U;
let teamA1: string, teamA2: string, teamB1: string, salesT1: string, salesT2: string;

beforeAll(async () => {
  [sa, om, omB, omDeputy, tl, m1, m2, helper, lineMember, sl, sd, sm, sl2] = await Promise.all([
    mk('Nasrin Admin', { systemRole: 'SUPER_ADMIN' }),
    mk('Opu Rahman'),
    mk('Kamal Hossain'),
    mk('Rina Deputy'),
    mk('Tanvir Ahmed'),
    mk('Raju Mia'),
    mk('Sumon Das'),
    mk('Helal Uddin'),
    mk('Moni Sarkar'),
    mk('Lina Begum'),
    mk('Shakil Khan'),
    mk('Mitu Akter'),
    mk('Jahid Hasan'),
  ]);
  const ops = await dept('OPERATION');
  const lineA = await unit('DCF Web line', 'SERVICE_LINE', ops);
  const lineB = await unit('DCF App line', 'SERVICE_LINE', ops);
  teamA1 = await unit('DCF Code Crafters', 'TEAM', lineA);
  teamA2 = await unit('DCF Pixel Works', 'TEAM', lineA);
  teamB1 = await unit('DCF Mobile', 'TEAM', lineB);
  const sales = await dept('SALES');
  salesT1 = await unit('DCF Falcon', 'TEAM', sales);
  salesT2 = await unit('DCF Eagle', 'TEAM', sales);
  await prisma.membership.createMany({
    data: [
      { userId: om.id, unitId: lineA, position: 'HEAD' },
      { userId: omB.id, unitId: lineB, position: 'HEAD' },
      { userId: omDeputy.id, unitId: lineA, position: 'DEPUTY' },
      { userId: lineMember.id, unitId: lineA },
      { userId: tl.id, unitId: teamA1, position: 'HEAD' },
      { userId: m1.id, unitId: teamA1 },
      { userId: m2.id, unitId: teamA1 },
      { userId: helper.id, unitId: teamB1 },
      { userId: sl.id, unitId: salesT1, position: 'HEAD' },
      { userId: sd.id, unitId: salesT1, position: 'DEPUTY' },
      { userId: sm.id, unitId: salesT1 },
      { userId: sl2.id, unitId: salesT2, position: 'HEAD' },
    ],
  });
  invalidateOrgTree();
});

afterAll(async () => {
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('Access page filters', () => {
  it('filters the Sales tab by team and role, with search and paging', async () => {
    const t1 = await get(sa, `/access?tab=sales&search=${tag}&team=${salesT1}`);
    expect(t1.status).toBe(200);
    expect(t1.body.meta).toMatchObject({ total: 3, totalPage: 1 });
    expect(t1.body.data[0]).toMatchObject({ kind: 'group', teamId: salesT1 });
    expect(people(t1.body).map((p: any) => p.userId).sort()).toEqual([sl.id, sd.id, sm.id].sort());

    const member = await get(sa, `/access?tab=sales&search=${tag}&team=${salesT1}&role=SALES_MEMBER`);
    expect(member.body.meta.total).toBe(1);
    expect(people(member.body)[0].userId).toBe(sm.id);

    const leaders = await get(sa, `/access?tab=sales&search=${tag}&role=SALES_LEADER&limit=2`);
    expect(leaders.body.meta).toMatchObject({ total: 3, totalPage: 2 });
    expect(people(leaders.body)).toHaveLength(2);
    const page2 = await get(sa, `/access?tab=sales&search=${tag}&role=SALES_LEADER&limit=2&page=2`);
    expect(people(page2.body)).toHaveLength(1);

    const named = await get(sa, `/access?tab=sales&search=Mitu Akter ${tag}&team=${salesT1}`);
    expect(named.body.meta.total).toBe(1);
  });

  it('filters the Operations tab by team, Ops Managers only, no team and role', async () => {
    const a1 = await get(sa, `/access?tab=operations&search=${tag}&team=${teamA1}`);
    expect(a1.body.meta.total).toBe(3);
    expect(people(a1.body).map((p: any) => p.userId).sort()).toEqual([tl.id, m1.id, m2.id].sort());
    expect((await get(sa, `/access?tab=operations&search=${tag}&team=${teamA1}&role=TEAM_LEADER`)).body.meta.total).toBe(1);
    expect((await get(sa, `/access?tab=operations&search=${tag}&team=${teamA2}`)).body.meta.total).toBe(0);

    const managers = await get(sa, `/access?tab=operations&search=${tag}&team=managers`);
    expect(people(managers.body).map((p: any) => p.userId).sort()).toEqual([om.id, omB.id, omDeputy.id].sort());
    const none = await get(sa, `/access?tab=operations&search=${tag}&team=none`);
    expect(people(none.body).map((p: any) => p.userId)).toEqual([lineMember.id]);

    const members = await get(sa, `/access?tab=operations&search=${tag}&role=OPS_MEMBER&limit=2&page=2`);
    expect(members.body.meta).toMatchObject({ total: 3, totalPage: 2 }); // m1, m2, helper; a line member has no role
    expect(people(members.body)).toHaveLength(1);
  });

  it('rejects filters from the other tab', async () => {
    expect((await get(sa, `/access?tab=operations&search=${tag}&team=${salesT1}`)).body.meta.total).toBe(0);
    expect((await get(sa, `/access?tab=operations&role=SALES_LEADER`)).status).toBe(400);
    expect((await get(sa, `/access?tab=sales&team=managers`)).status).toBe(400);
    expect((await get(sa, `/access?tab=sales&team=&role=`)).status).toBe(200);
  });

  it('lists everyone matching the filter for the header ticks', async () => {
    const r = await get(sa, `/access/all?tab=operations&search=${tag}&team=${teamA1}`);
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ total: 3, truncated: false });
    expect(r.body.data.items).toHaveLength(3);
    expect(r.body.data.items[0]).toEqual({ userId: expect.any(String), name: expect.any(String), useChats: true, manageClients: false, automation: false });
    const sales = await get(sa, `/access/all?tab=sales&search=${tag}`);
    expect(sales.body.data.total).toBe(4);
  });

  it('gives filter options from the org tree', async () => {
    const s = await get(sa, '/access/filters?tab=sales');
    expect(s.status).toBe(200);
    expect(s.body.data.teams).toEqual(expect.arrayContaining([{ id: salesT1, name: `DCF Falcon ${tag}` }, { id: salesT2, name: `DCF Eagle ${tag}` }]));
    expect(s.body.data.roles.map((r: any) => r.label)).toEqual(['Sales Leader', 'Sales member']);

    const o = await get(sa, '/access/filters?tab=operations');
    const opu = o.body.data.groups.find((g: any) => g.label === `Opu Rahman ${tag}`);
    expect(opu.teams.map((t: any) => t.id)).toEqual([teamA1, teamA2]);
    const kamal = o.body.data.groups.find((g: any) => g.label === `Kamal Hossain ${tag}`);
    expect(kamal.teams.map((t: any) => t.id)).toEqual([teamB1]);
    expect(o.body.data.roles.map((r: any) => r.label)).toEqual(['Ops Manager', 'Team Leader', 'Member']);
  });

  it('is for the Super Admin only', async () => {
    for (const as of [sl, om, tl]) {
      expect((await get(as, '/access/filters?tab=sales')).status).toBe(403);
      expect((await get(as, '/access/all?tab=sales')).status).toBe(403);
      expect((await get(as, `/access?tab=sales&team=${salesT1}`)).status).toBe(403);
    }
  });
});
