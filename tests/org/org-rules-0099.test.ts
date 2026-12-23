import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// ADR 0099: several leaders for a Sales team only, people without email in any unit, move, reopen and close, and the old
// name of an Operation team kept for the KAM sheet. Real database, its own sub-departments and teams.

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => {
  const push = async () => undefined;
  return { personalChannel: (id: string) => `personal:${id}`, broadcast: push, broadcastStrict: push, onlineUsers: async () => [], disconnect: async () => undefined };
});
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async () => undefined }));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';
import { ownersOf, salesLeadsOf } from '../../src/modules/Ticket/ticket.owner';
import { turnOwnersOf } from '../../src/modules/Work/work.turn';
import { rejection } from '../helpers/db';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({ data: { employeeId: `R99-${tag}-${name}`, fullName: name, email: `r99-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over }, select: { id: true } });
const free = () => mk(`F${randomUUID().slice(0, 6)}`);
const made: string[] = [];
const dept = async (kind: 'SALES' | 'OPERATION' | 'BDT') => (await prisma.orgUnit.upsert({ where: { departmentKind: kind }, update: {}, create: { name: kind, type: 'DEPARTMENT', departmentKind: kind }, select: { id: true } })).id;
const unit = async (name: string, type: 'SERVICE_LINE' | 'TEAM', parentId: string) => {
  const id = (await prisma.orgUnit.create({ data: { name: `${name} ${tag}`, type, parentId }, select: { id: true } })).id;
  made.push(id);
  invalidateOrgTree();
  return id;
};
const join = (userId: string, unitId: string, position: 'HEAD' | 'MEMBER' | 'MANAGER' = 'MEMBER') => prisma.membership.create({ data: { userId, unitId, position }, select: { id: true } });
const headsOf = async (unitId: string) => (await prisma.membership.findMany({ where: { unitId, position: 'HEAD' }, select: { userId: true }, orderBy: { createdAt: 'asc' } })).map((m) => m.userId);

const post = (as: U, path: string, body: object = {}) => request(app).post(`/api/v1${path}`).set(auth(as.id)).send(body);
const patch = (as: U, path: string, body: object) => request(app).patch(`/api/v1${path}`).set(auth(as.id)).send(body);
const get = (as: U, path: string) => request(app).get(`/api/v1${path}`).set(auth(as.id));

let sales = '', ops = '', bdt = '';
let opsA = '', opsB = '', salesSub = '', opsTeam = '', salesTeam = '';
let admin: U, opsMgr: U, opsLead: U, lead1: U, lead2: U, seller: U, subHead: U;
let profileId = '';
let seq = 0;
const project = (over: Record<string, unknown>) => {
  const n = ++seq;
  return prisma.project.create({
    data: { orderNumber: `R99-${tag}-${n}`, projectKey: `r99-${tag}-${n}|p`, name: `R99-${tag}-${n}`, rowHash: String(n), profileName: `r99_${tag}`, clientUserId: `R99-${tag}-${n}`, status: 'WIP', lastSyncedAt: new Date(), ...over },
    select: { id: true },
  });
};

beforeAll(async () => {
  [admin, opsMgr, opsLead, lead1, lead2, seller, subHead] = await Promise.all([mk('Admin', { systemRole: 'SUPER_ADMIN' }), mk('OpsMgr'), mk('OpsLead'), mk('LeadOne'), mk('LeadTwo'), mk('Seller'), mk('SubHead')]);
  [sales, ops, bdt] = await Promise.all([dept('SALES'), dept('OPERATION'), dept('BDT')]);
  opsA = await unit('Ops A', 'SERVICE_LINE', ops);
  opsB = await unit('Ops B', 'SERVICE_LINE', ops);
  salesSub = await unit('Sales sub', 'SERVICE_LINE', sales);
  opsTeam = await unit('Ops team', 'TEAM', opsA);
  salesTeam = await unit('Sales team', 'TEAM', salesSub);
  await join(opsMgr.id, opsA, 'HEAD');
  await join(opsLead.id, opsTeam, 'HEAD');
  await join(subHead.id, salesSub, 'HEAD');
  await join(lead1.id, salesTeam, 'HEAD');
  await join(lead2.id, salesTeam);
  await join(seller.id, salesTeam);
  profileId = (await prisma.profile.create({ data: { name: `r99_${tag}`, salesTeamId: salesTeam }, select: { id: true } })).id;
  invalidateOrgTree();
});

afterAll(async () => {
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `R99-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  await prisma.project.deleteMany({ where: { projectKey: { startsWith: `r99-${tag}-` } } });
  await prisma.profile.deleteMany({ where: { id: profileId } });
  await prisma.teamAlias.deleteMany({ where: { OR: [{ teamId: { in: made } }, { createdById: { in: userIds } }] } });
  await prisma.auditLog.deleteMany({ where: { OR: [{ actorId: { in: userIds } }, { entityId: { in: made } }] } });
  await prisma.membership.deleteMany({ where: { OR: [{ userId: { in: userIds } }, { unitId: { in: made } }] } });
  for (const type of ['TEAM', 'SERVICE_LINE'] as const) await prisma.orgUnit.deleteMany({ where: { id: { in: made }, type } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('several leaders, Sales teams only', () => {
  it('Make leader on a Sales team adds one, under a sub-department too; the others stay', async () => {
    const m = await prisma.membership.findFirstOrThrow({ where: { userId: lead2.id, unitId: salesTeam }, select: { id: true } });
    expect((await patch(admin, `/memberships/${m.id}`, { position: 'HEAD' })).status).toBe(200);
    expect(await headsOf(salesTeam)).toEqual([lead1.id, lead2.id]);
    const third = await free();
    expect((await patch(admin, `/org-units/${salesTeam}/lead`, { userId: third.id })).status).toBe(200);
    expect(await headsOf(salesTeam)).toHaveLength(3);
    // Remove as leader: a member again.
    const t = await prisma.membership.findFirstOrThrow({ where: { userId: third.id }, select: { id: true } });
    expect((await patch(admin, `/memberships/${t.id}`, { position: 'MEMBER' })).status).toBe(200);
    expect(await headsOf(salesTeam)).toEqual([lead1.id, lead2.id]);
  });

  it('an Operation team and a sub-department keep one leader: the new one takes the place', async () => {
    const next = await free();
    expect((await patch(admin, `/org-units/${opsTeam}/lead`, { userId: next.id })).status).toBe(200);
    expect(await headsOf(opsTeam)).toEqual([next.id]);
    expect((await patch(admin, `/org-units/${opsTeam}/lead`, { userId: opsLead.id })).status).toBe(200);
    expect(await headsOf(opsTeam)).toEqual([opsLead.id]);
  });

  it('the database itself refuses a second leader outside a Sales team and an Operation service line (ADR 0106), at once or one after the other', async () => {
    await join((await free()).id, opsA, 'HEAD');
    for (const unitId of [opsTeam, salesSub]) expect(await rejection(join((await free()).id, unitId, 'HEAD'))).toMatch(/memberships_one_head|unitId|already has a leader/i);
    const empty = await unit('Race', 'TEAM', opsA);
    const both = await Promise.allSettled([join((await free()).id, empty, 'HEAD'), join((await free()).id, empty, 'HEAD')]);
    expect(both.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await headsOf(empty)).toHaveLength(1);
  });

  it('saving the present leader again is not a second leader', async () => {
    const person = await free();
    const team = await unit('Again', 'TEAM', opsA);
    const save = () => prisma.membership.upsert({ where: { userId_unitId: { userId: person.id, unitId: team } }, create: { userId: person.id, unitId: team, position: 'HEAD' }, update: { position: 'HEAD' } });
    await save();
    await save();
    expect(await headsOf(team)).toEqual([person.id]);
  });

  it('everything waiting on the Sales leader reaches every leader', async () => {
    expect((await salesLeadsOf(prisma, [salesTeam])).get(salesTeam)!.map((p) => p.id)).toEqual([lead1.id, lead2.id]);
    const pr = await project({ profileId, teamId: opsTeam, serviceLineId: opsA });
    const base = { id: randomUUID(), type: 'CLIENT_ISSUE', ownerSide: 'SALES', profileId, profile: { name: 'p', salesTeamId: salesTeam }, order: null, orderId: null, project: { teamId: opsTeam } };
    const owner = [...(await ownersOf(prisma, [base as never])).values()][0];
    expect(owner).toMatchObject({ via: 'SALES_LEAD', userIds: [lead1.id, lead2.id], name: 'LeadOne, LeadTwo' });
    const turn = { projectId: pr.id, side: 'SALES', project: { profileId, teamId: opsTeam, profile: { salesTeamId: salesTeam }, currentOrder: null } };
    expect((await turnOwnersOf(prisma, [turn as never], new Date())).get(pr.id)).toEqual({ ownerIds: [lead1.id, lead2.id], leadIds: [lead1.id, lead2.id] });
  });
});

describe('a person in any unit, with or without email', () => {
  const body = (over: object = {}) => ({ fullName: 'New Person', employeeId: `R99-${tag}-N${randomUUID().slice(0, 6)}`, ...over });
  it('no email: logs in with the employee ID, must change the password, two such people do not clash', async () => {
    const a = body({ email: '' });
    const res = await post(admin, `/teams/${salesTeam}/members`, a);
    expect(res.status).toBe(201);
    expect((await post(admin, `/teams/${salesTeam}/members`, body())).status).toBe(201);
    const login = await request(app).post('/api/v1/auth/login').send({ employeeId: a.employeeId, password: res.body.data.temporaryPassword });
    expect(login.status).toBe(200);
    const row = await prisma.user.findUniqueOrThrow({ where: { id: res.body.data.user.id }, select: { email: true, mustChangePassword: true, emailVerifiedAt: true } });
    expect(row).toEqual({ email: null, mustChangePassword: true, emailVerifiedAt: null });
  });
  it('a bad email is still refused, and a used one still clashes', async () => {
    expect((await post(admin, `/teams/${salesTeam}/members`, body({ email: 'nope' }))).status).toBe(400);
    expect((await post(admin, `/teams/${salesTeam}/members`, body({ email: `r99-${tag}-seller@example.test` }))).status).toBe(409);
  });
  it('Super Admin adds to BDT, a sub-department and as leader straight away', async () => {
    const inBdt = await post(admin, `/teams/${bdt}/members`, body());
    expect(inBdt.status).toBe(201);
    expect((await post(admin, `/teams/${opsB}/members`, body({ position: 'HEAD' }))).status).toBe(201);
    expect(await headsOf(opsB)).toHaveLength(1);
    expect((await post(admin, `/teams/${salesTeam}/members`, body({ position: 'HEAD' }))).status).toBe(201);
    expect((await headsOf(salesTeam)).slice(0, 2)).toEqual([lead1.id, lead2.id]);
    expect((await post(admin, `/teams/${opsTeam}/members`, body({ position: 'MANAGER' }))).status).toBe(400);
  });
  it('ADR 0112: a team leader adds members to their own team, a Manager to the teams they run; nobody else', async () => {
    expect(await headsOf(salesTeam)).toContain(lead2.id);
    expect((await post(lead2, `/teams/${salesTeam}/members`, body())).status).toBe(201);
    expect((await post(opsMgr, `/teams/${opsTeam}/members`, body())).status).toBe(201);
    expect((await post(subHead, `/teams/${salesTeam}/members`, body())).status).toBe(201);
    expect((await post(opsLead, `/teams/${salesTeam}/members`, body())).status).toBe(403);
    expect((await post(opsMgr, `/teams/${salesTeam}/members`, body())).status).toBe(403);
    expect((await post(lead2, `/teams/${salesTeam}/members`, body({ position: 'HEAD' }))).status).toBe(403);
    for (const id of [bdt, opsTeam, salesSub]) expect((await post(lead2, `/teams/${id}/members`, body())).status).toBe(403);
    expect((await post(seller, `/teams/${salesTeam}/members`, body())).status).toBe(403);
  });
});

describe('move, rename, close, reopen', () => {
  it('Super Admin moves a team inside its department; projects and people stay', async () => {
    const t = await unit('Mover', 'TEAM', opsA);
    const p = await project({ teamId: t, serviceLineId: opsA });
    expect((await post(opsMgr, `/org-units/${t}/move`, { parentId: opsB })).status).toBe(403);
    expect((await post(admin, `/org-units/${t}/move`, { parentId: salesSub })).status).toBe(400);
    expect((await post(admin, `/org-units/${t}/move`, { parentId: ops })).status).toBe(400); // an Operation team needs a sub-department
    expect((await post(admin, `/org-units/${t}/move`, { parentId: opsB })).body.data.parentId).toBe(opsB);
    expect((await prisma.project.findUniqueOrThrow({ where: { id: p.id }, select: { teamId: true } })).teamId).toBe(t);
    expect((await post(admin, `/org-units/${salesTeam}/move`, { parentId: sales })).status).toBe(200);
    expect((await post(admin, `/org-units/${salesTeam}/move`, { parentId: salesSub })).status).toBe(200);
  });

  it('renaming an Operation team keeps the old name for the KAM sheet, and nobody else can take it', async () => {
    const t = await unit('Old Name', 'TEAM', opsA);
    expect((await patch(admin, `/org-units/${t}`, { name: `New Name ${tag}` })).status).toBe(200);
    expect(await prisma.teamAlias.findUnique({ where: { text: `old name ${tag}` }, select: { teamId: true } })).toEqual({ teamId: t });
    const clash = await post(admin, '/org-units', { type: 'TEAM', name: `Old  Name ${tag}`, parentId: opsB });
    expect(clash.status).toBe(409);
    expect(clash.body.message).toContain(`New Name ${tag}`);
    // Back to the old name: its own mapping is no obstacle.
    expect((await patch(admin, `/org-units/${t}`, { name: `Old Name ${tag}` })).status).toBe(200);
    // A Sales team is not matched by name.
    expect((await patch(admin, `/org-units/${salesTeam}`, { name: `Sales renamed ${tag}` })).status).toBe(200);
    expect(await prisma.teamAlias.count({ where: { teamId: salesTeam } })).toBe(0);
  });

  it('refuses to close a department, or a team with running projects; a finished team closes and reopens', async () => {
    for (const id of [sales, ops, bdt]) expect((await post(admin, `/org-units/${id}/close`)).status).toBe(400);
    const line = await unit('Close line', 'SERVICE_LINE', ops);
    const t = await unit('Closer', 'TEAM', line);
    const p = await project({ teamId: t, serviceLineId: line });
    const no = await post(admin, `/org-units/${t}/close`);
    expect([no.status, no.body.message]).toEqual([409, 'This unit still has 1 running project. Finish or move them first.']);
    await prisma.project.update({ where: { id: p.id }, data: { status: 'DELIVERED' } });
    expect((await post(admin, `/org-units/${t}/close`)).status).toBe(200);
    expect((await post(admin, `/org-units/${line}/close`)).status).toBe(200);
    const list = await get(admin, '/org-units/closed');
    expect(list.body.data.find((u: U) => u.id === t)).toMatchObject({ canReopen: false, parentName: `Close line ${tag}` });
    expect((await get(opsMgr, '/org-units/closed')).status).toBe(403);
    expect((await post(admin, `/org-units/${t}/reopen`)).status).toBe(400); // the sub-department is closed
    expect((await post(admin, `/org-units/${line}/reopen`)).status).toBe(200);
    expect((await post(opsMgr, `/org-units/${t}/reopen`)).status).toBe(403);
    expect((await post(admin, `/org-units/${t}/reopen`)).body.data.isActive).toBe(true);
  });

  it('the tree tells the screen what each unit allows', async () => {
    const res = await get(admin, '/org-units/tree');
    const of = (id: string) => res.body.data.units.find((u: U) => u.id === id);
    expect(of(salesTeam)).toMatchObject({ severalLeaders: true, canMove: true, canClose: true });
    expect(of(opsTeam)).toMatchObject({ severalLeaders: false, canMove: true, canClose: true });
    expect(of(ops)).toMatchObject({ severalLeaders: false, canMove: false, canClose: false });
  });
});
