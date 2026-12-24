import bcrypt from 'bcryptjs';
import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// T-173 / ADR 0036: add member with a temporary password, the must-change gate, first password,
// reset, block / unblock / purge per role, Super Admin-only soft delete, login by email or employee ID.
// Real database.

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

const tag = randomUUID().slice(0, 8);
const PASSWORD = 'Known-pass-123';
const auth = (id: string, sessionVersion = 0) => ({
  Authorization: jwt.sign({ userId: id, sessionVersion }, 'test_access_secret'),
});
type U = { id: string; employeeId: string; fullName: string };
const mk = async (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: {
      employeeId: `MA-${tag}-${name}`,
      fullName: `Ma ${name}`,
      email: `ma-${tag}-${name.toLowerCase()}@example.test`,
      accountStatus: 'ACTIVE',
      emailVerifiedAt: new Date(),
      ...over,
    },
    select: { id: true, employeeId: true, fullName: true },
  });

const made: string[] = [];
/** Purged users lose their tagged employee ID and email, so their ids are kept for cleanup. */
const purged: string[] = [];
const reopened: string[] = [];
const dept = async (kind: 'SALES' | 'OPERATION') => {
  const found = await prisma.orgUnit.findFirst({ where: { departmentKind: kind, type: 'DEPARTMENT' }, select: { id: true, isActive: true } });
  if (found && !found.isActive) {
    await prisma.orgUnit.update({ where: { id: found.id }, data: { isActive: true } });
    reopened.push(found.id);
  }
  if (found) return found.id;
  const created = await prisma.orgUnit.create({ data: { name: `${kind} ${tag}`, type: 'DEPARTMENT', departmentKind: kind }, select: { id: true } });
  made.push(created.id);
  return created.id;
};
const unit = async (name: string, type: 'SERVICE_LINE' | 'TEAM', parentId: string) => {
  const id = (await prisma.orgUnit.create({ data: { name: `MA ${name} ${tag}`, type, parentId }, select: { id: true } })).id;
  made.unshift(id);
  return id;
};
const join = (userId: string, unitId: string, position: 'HEAD' | 'MEMBER' | 'MANAGER' = 'MEMBER') =>
  prisma.membership.create({ data: { userId, unitId, position } });

let line = '', teamA = '', teamB = '', salesTeam = '';
let admin: U, opsMgr: U, salesMgr: U, leadA: U, leadB: U, salesLead: U, memberA: U, memberB: U, salesMember: U, outsider: U;

/** A plain member of team A, made fresh for a test that changes or removes them. */
const freshMemberA = async (name = `m${randomUUID().slice(0, 6)}`) => {
  const u = await mk(name, { passwordHash: await bcrypt.hash(PASSWORD, 4) });
  await join(u.id, teamA);
  return u;
};

const addMember = (as: U, teamId: string, body: Record<string, unknown>) =>
  request(app).post(`/api/v1/teams/${teamId}/members`).set(auth(as.id)).send(body);
const newMemberBody = (name: string, over: Record<string, unknown> = {}) => ({
  fullName: `Ma New ${name}`,
  email: `ma-${tag}-new-${name}@example.test`,
  employeeId: `MA-${tag}-NEW-${name}`,
  ...over,
});
const login = (identifier: string, password: string) =>
  request(app).post('/api/v1/auth/login').set('X-Forwarded-For', `10.9.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`).send({ employeeId: identifier, password });
const block = (as: U, who: U) => request(app).post(`/api/v1/users/${who.id}/block`).set(auth(as.id));
const unblock = (as: U, who: U) => request(app).post(`/api/v1/users/${who.id}/unblock`).set(auth(as.id));
const purge = (as: U, who: U) => request(app).post(`/api/v1/users/${who.id}/purge`).set(auth(as.id));
const reset = (as: U, who: U) => request(app).post(`/api/v1/users/${who.id}/reset-password`).set(auth(as.id));
const audit = (entityId: string, action: string) =>
  prisma.auditLog.findMany({ where: { entityId, action: action as never }, select: { actorId: true, meta: true } });
/** Blocks and resets raise sessionVersion; shared actors get a clean session back for later tests. */
const settle = (...us: U[]) =>
  prisma.user.updateMany({ where: { id: { in: us.map((u) => u.id) } }, data: { sessionVersion: 0, mustChangePassword: false } });
const refreshCookie = (res: request.Response) =>
  ([] as string[]).concat(res.headers['set-cookie'] ?? []).find((c) => c.startsWith('refreshToken='))!.split(';')[0];

beforeAll(async () => {
  const ops = await dept('OPERATION');
  const sales = await dept('SALES');
  line = await unit('Line', 'SERVICE_LINE', ops);
  teamA = await unit('Team A', 'TEAM', line);
  teamB = await unit('Team B', 'TEAM', line);
  salesTeam = await unit('Sales Team', 'TEAM', sales);
  invalidateOrgTree();

  [admin, opsMgr, salesMgr, leadA, leadB, salesLead, memberA, memberB, salesMember, outsider] = await Promise.all([
    mk('admin', { systemRole: 'SUPER_ADMIN' }),
    mk('opsmgr'),
    mk('salesmgr'),
    mk('leada'),
    mk('leadb'),
    mk('saleslead'),
    mk('membera'),
    mk('memberb'),
    mk('salesmember'),
    mk('outsider'),
  ]);
  await join(opsMgr.id, line, 'HEAD');
  await join(salesMgr.id, sales, 'MANAGER');
  await join(leadA.id, teamA, 'HEAD');
  await join(leadB.id, teamB, 'HEAD');
  await join(salesLead.id, salesTeam, 'HEAD');
  await join(memberA.id, teamA);
  await join(memberB.id, teamB);
  await join(salesMember.id, salesTeam);
});

afterAll(async () => {
  const users = await prisma.user.findMany({
    where: { OR: [{ employeeId: { startsWith: `MA-${tag}-` } }, { email: { startsWith: `ma-${tag}-` } }] },
    select: { id: true },
  });
  const ids = [...users.map((u) => u.id), ...purged];
  await prisma.conversation.updateMany({ where: { createdById: { in: ids } }, data: { lastMessageId: null } });
  await prisma.message.deleteMany({ where: { senderId: { in: ids } } });
  await prisma.conversation.deleteMany({ where: { createdById: { in: ids } } });
  await prisma.membership.deleteMany({ where: { OR: [{ userId: { in: ids } }, { unitId: { in: made } }] } });
  await prisma.authToken.deleteMany({ where: { userId: { in: ids } } });
  await prisma.userToolPermission.deleteMany({ where: { userId: { in: ids } } });
  await prisma.auditLog.deleteMany({ where: { OR: [{ actorId: { in: ids } }, { entityId: { in: ids } }] } });
  for (const id of made) await prisma.orgUnit.delete({ where: { id } });
  for (const id of reopened) await prisma.orgUnit.update({ where: { id }, data: { isActive: false } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('add member', () => {
  it('lets the Super Admin add a member: temporary password once, hash only, flag, 7-day expiry, audit', async () => {
    const res = await addMember(admin, teamA, newMemberBody('lead'));
    expect(res.status).toBe(201);
    const { user, temporaryPassword, tempPasswordExpiresAt } = res.body.data;
    expect(temporaryPassword.length).toBeGreaterThanOrEqual(12);
    expect(temporaryPassword).toMatch(/[a-z]/);
    expect(temporaryPassword).toMatch(/[A-Z]/);
    expect(temporaryPassword).toMatch(/\d/);
    expect(temporaryPassword).toMatch(/[^A-Za-z0-9]/);
    expect(user).toEqual(expect.objectContaining({ name: 'Ma New lead', employeeId: `MA-${tag}-NEW-lead`, teamName: `MA Team A ${tag}` }));
    expect(JSON.stringify(res.body)).not.toContain('@example.test');

    const row = await prisma.user.findUniqueOrThrow({
      where: { id: user.id },
      select: { passwordHash: true, mustChangePassword: true, tempPasswordExpiresAt: true, accountStatus: true, memberships: { select: { unitId: true, position: true } } },
    });
    expect(row.passwordHash).not.toBe(temporaryPassword);
    expect(await bcrypt.compare(temporaryPassword, row.passwordHash!)).toBe(true);
    expect(row.mustChangePassword).toBe(true);
    expect(row.accountStatus).toBe('ACTIVE');
    const days = (row.tempPasswordExpiresAt!.getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(6.99);
    expect(days).toBeLessThan(7.01);
    expect(new Date(tempPasswordExpiresAt).getTime()).toBe(row.tempPasswordExpiresAt!.getTime());
    expect(row.memberships).toEqual([{ unitId: teamA, position: 'MEMBER' }]);
    const logs = await audit(user.id, 'CREATE');
    expect(logs).toEqual([expect.objectContaining({ actorId: admin.id, meta: expect.objectContaining({ via: 'ADD_MEMBER', unitId: teamA }) })]);
  });

  it('ADR 0112: a Manager adds to the teams they run and a Leader to their own team; everyone else is refused', async () => {
    expect((await addMember(opsMgr, teamA, newMemberBody('ok1'))).status).toBe(201);
    expect((await addMember(salesMgr, salesTeam, newMemberBody('ok2'))).status).toBe(201);
    expect((await addMember(leadA, teamA, newMemberBody('ok3'))).status).toBe(201);
    expect((await addMember(salesLead, salesTeam, newMemberBody('ok4'))).status).toBe(201);
    expect((await addMember(admin, teamB, newMemberBody('admin'))).status).toBe(201);
    expect(await prisma.user.count({ where: { employeeId: { startsWith: `MA-${tag}-NEW-ok` } } })).toBe(4);

    const refused = await addMember(memberA, teamA, newMemberBody('x1'));
    expect([refused.status, refused.body.message]).toEqual([403, 'You can add people only to the teams you lead or manage.']);
    expect((await addMember(leadB, teamA, newMemberBody('x2'))).status).toBe(403);
    expect((await addMember(salesMgr, teamA, newMemberBody('x3'))).status).toBe(403);
    expect((await addMember(outsider, teamA, newMemberBody('x4'))).status).toBe(403);
    expect((await addMember(opsMgr, salesTeam, newMemberBody('x5'))).status).toBe(403);
    expect((await addMember(salesLead, teamA, newMemberBody('x6'))).status).toBe(403);
    expect(await prisma.user.count({ where: { employeeId: { startsWith: `MA-${tag}-NEW-x` } } })).toBe(0);
  });

  it('refuses a duplicate email or employee ID with 409 "Already used by <name>"', async () => {
    const byEmail = await addMember(admin, teamA, newMemberBody('dup1', { email: `ma-${tag}-membera@example.test` }));
    expect(byEmail.status).toBe(409);
    expect(byEmail.body.message).toBe(`Already used by ${memberA.fullName}`);
    const byId = await addMember(admin, teamA, newMemberBody('dup2', { employeeId: memberA.employeeId.toLowerCase() }));
    expect(byId.status).toBe(409);
    expect(byId.body.message).toBe(`Already used by ${memberA.fullName}`);
  });

  it('ADR 0117: an ID of a deleted account says so; only the Super Admin may permanently delete it and add', async () => {
    const old = await mk('OLDGONE', { deletedAt: new Date() });
    purged.push(old.id);
    const body = newMemberBody('reuse', { employeeId: old.employeeId });
    const byLead = await addMember(leadA, teamA, body);
    expect(byLead.status).toBe(409);
    expect(byLead.body.message).toBe(`Already used by ${old.fullName}, whose account was deleted. Ask a Super Admin to permanently delete that account, then try again.`);
    expect(byLead.body.code).toBeUndefined();
    expect((await addMember(leadA, teamA, { ...body, replaceDeleted: true })).status).toBe(409);
    const byAdmin = await addMember(admin, teamA, body);
    expect(byAdmin.status).toBe(409);
    expect(byAdmin.body.code).toBe('DELETED_ACCOUNT');
    expect(byAdmin.body.message).toContain('whose account was deleted. Permanently delete that account');
    const replaced = await addMember(admin, teamA, { ...body, replaceDeleted: true });
    expect(replaced.status, JSON.stringify(replaced.body)).toBe(201);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: old.id }, select: { purgedAt: true } })).purgedAt).toBeInstanceOf(Date);
    // A live account is never replaced.
    expect((await addMember(admin, teamA, newMemberBody('reuse2', { employeeId: memberA.employeeId, replaceDeleted: true }))).status).toBe(409);
  });

  it('ADR 0099: takes any unit, refuses an unknown one and a body without the required fields', async () => {
    expect((await addMember(admin, line, newMemberBody('line'))).status).toBe(201);
    expect((await addMember(admin, '00000000-0000-4000-8000-000000000000', newMemberBody('none'))).status).toBe(404);
    expect((await addMember(admin, teamA, { fullName: 'No email' })).status).toBe(400);
  });
});

describe('first login, gate and first password', () => {
  const addAndLogin = async (name: string) => {
    const added = await addMember(admin, teamA, newMemberBody(name));
    expect(added.status).toBe(201);
    return { id: added.body.data.user.id as string, temp: added.body.data.temporaryPassword as string };
  };

  it('logs in with the email or the employee ID, sets lastLoginAt and reports mustChangePassword', async () => {
    const { id, temp } = await addAndLogin('login');
    const byEmail = await login(`ma-${tag}-new-login@EXAMPLE.test`, temp);
    expect(byEmail.status).toBe(200);
    expect(byEmail.body.data.mustChangePassword).toBe(true);
    const byId = await login(`MA-${tag}-NEW-login`, temp);
    expect(byId.status).toBe(200);
    const row = await prisma.user.findUniqueOrThrow({ where: { id }, select: { lastLoginAt: true } });
    expect(row.lastLoginAt).not.toBeNull();
  });

  it('refuses an expired temporary password', async () => {
    const { id, temp } = await addAndLogin('expired');
    await prisma.user.update({ where: { id }, data: { tempPasswordExpiresAt: new Date(Date.now() - 1000) } });
    const res = await login(`MA-${tag}-NEW-expired`, temp);
    expect(res.status).toBe(401);
    expect(res.body.message).toMatch(/temporary password has expired/);
    expect(res.body.data).toBeUndefined();
  });

  it('gates every route but the allowed ones with 403 MUST_CHANGE_PASSWORD, then sets the first password', async () => {
    const { id, temp } = await addAndLogin('gate');
    const logged = await login(`MA-${tag}-NEW-gate`, temp);
    const token = { Authorization: logged.body.data.accessToken as string };

    const me = await request(app).get('/api/v1/auth/me').set(token);
    expect(me.status).toBe(200);
    expect(me.body.data.mustChangePassword).toBe(true);

    for (const res of [
      await request(app).get('/api/v1/auth/me/access').set(token),
      await request(app).get('/api/v1/users').set(token),
      await request(app).get('/api/v1/notifications').set(token),
      await request(app).post('/api/v1/auth/password/change').set(token).send({ currentPassword: temp, newPassword: 'Another-pass-1' }),
    ]) {
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('MUST_CHANGE_PASSWORD');
    }

    const refreshed = await request(app).post('/api/v1/auth/refresh').set('Cookie', refreshCookie(logged));
    expect(refreshed.status).toBe(200);

    // Same strength rules as every other password.
    expect((await request(app).post('/api/v1/auth/password/first').set(token).send({ newPassword: 'short' })).status).toBe(400);
    expect((await request(app).post('/api/v1/auth/password/first').set(token).send({ newPassword: temp })).status).toBe(400);

    const first = await request(app).post('/api/v1/auth/password/first').set(token).send({ newPassword: 'Brand-new-pass-1' });
    expect(first.status).toBe(200);
    expect(first.body.data.accessToken).toEqual(expect.any(String));
    // The old session ends; the new token works and the gate is gone.
    expect((await request(app).get('/api/v1/auth/me').set(token)).status).toBe(401);
    const fresh = { Authorization: first.body.data.accessToken as string };
    const after = await request(app).get('/api/v1/auth/me').set(fresh);
    expect(after.body.data.mustChangePassword).toBe(false);
    expect((await request(app).get('/api/v1/auth/me/access').set(fresh)).status).toBe(200);
    expect((await request(app).post('/api/v1/auth/password/first').set(fresh).send({ newPassword: 'Brand-new-pass-2' })).status).toBe(409);

    const row = await prisma.user.findUniqueOrThrow({ where: { id }, select: { mustChangePassword: true, tempPasswordExpiresAt: true } });
    expect(row).toEqual({ mustChangePassword: false, tempPasswordExpiresAt: null });
    expect((await login(`MA-${tag}-NEW-gate`, 'Brand-new-pass-1')).status).toBe(200);
    expect((await login(`MA-${tag}-NEW-gate`, temp)).status).toBe(401);
  });
});

describe('reset password', () => {
  it('lets the Lead reset a member: new temporary password, flag set again, sessions ended, audit', async () => {
    const u = await freshMemberA();
    const before = await login(u.employeeId, PASSWORD);
    expect(before.status).toBe(200);
    const res = await reset(leadA, u);
    expect(res.status).toBe(200);
    const temp = res.body.data.temporaryPassword as string;
    expect(temp.length).toBeGreaterThanOrEqual(12);
    expect(res.body.data.tempPasswordExpiresAt).toEqual(expect.any(String));

    expect((await request(app).get('/api/v1/auth/me').set({ Authorization: before.body.data.accessToken })).status).toBe(401);
    const row = await prisma.user.findUniqueOrThrow({ where: { id: u.id }, select: { mustChangePassword: true, sessionVersion: true } });
    expect(row).toEqual({ mustChangePassword: true, sessionVersion: 1 });
    expect((await login(u.employeeId, PASSWORD)).status).toBe(401);
    expect((await login(u.employeeId, temp)).body.data.mustChangePassword).toBe(true);
    expect(await audit(u.id, 'RESET_PASSWORD')).toEqual([expect.objectContaining({ actorId: leadA.id })]);
  });

  it('refuses a Lead on another team, on a Lead, a plain member and self', async () => {
    expect((await reset(leadB, memberA)).status).toBe(403);
    expect((await reset(leadA, leadB)).status).toBe(403);
    expect((await reset(memberB, memberA)).status).toBe(403);
    expect((await reset(leadA, leadA)).status).toBe(403);
    expect((await reset(opsMgr, leadA)).status).toBe(200);
    await settle(leadA);
  });
});

describe('block and unblock per role', () => {
  it('Lead: own plain members only', async () => {
    const u = await freshMemberA();
    expect((await block(leadA, u)).status).toBe(200);
    expect((await unblock(leadA, u)).status).toBe(200);
    expect(await audit(u.id, 'BLOCK')).toEqual([expect.objectContaining({ actorId: leadA.id })]);
    expect(await audit(u.id, 'UNBLOCK')).toEqual([expect.objectContaining({ actorId: leadA.id })]);
    expect((await block(leadA, memberB)).status).toBe(403);
    expect((await block(leadA, leadB)).status).toBe(403);
    expect((await block(leadA, opsMgr)).status).toBe(403);
    expect((await block(leadA, leadA)).status).toBe(403);
    expect((await block(memberA, u)).status).toBe(403);
  });

  it('Managers: members and Leads of their teams, never a Manager or Super Admin', async () => {
    const lead = await mk(`lead${randomUUID().slice(0, 4)}`);
    await join(lead.id, (await unit(`Team C${randomUUID().slice(0, 4)}`, 'TEAM', line)), 'HEAD');
    invalidateOrgTree();
    expect((await block(opsMgr, lead)).status).toBe(200);
    expect((await unblock(opsMgr, lead)).status).toBe(200);
    expect((await block(salesMgr, salesLead)).status).toBe(200);
    expect((await unblock(salesMgr, salesLead)).status).toBe(200);
    await settle(salesLead);

    expect((await block(opsMgr, salesMember)).status).toBe(403);
    expect((await block(salesMgr, memberA)).status).toBe(403);
    expect((await block(opsMgr, salesMgr)).status).toBe(403);
    expect((await block(salesMgr, opsMgr)).status).toBe(403);
    expect((await block(opsMgr, admin)).status).toBe(403);
    expect((await block(opsMgr, outsider)).status).toBe(403);
    expect((await block(opsMgr, opsMgr)).status).toBe(403);
  });

  it('Super Admin: anyone but themselves', async () => {
    expect((await block(admin, opsMgr)).status).toBe(200);
    expect((await unblock(admin, opsMgr)).status).toBe(200);
    expect((await block(admin, outsider)).status).toBe(200);
    expect((await unblock(admin, outsider)).status).toBe(200);
    expect((await block(admin, admin)).status).toBe(403);
    await settle(opsMgr, outsider);
  });
});

describe('soft delete follows the member rule (ADR 0112)', () => {
  it('a Lead and a Manager delete their own members; others are refused; only Super Admin restores', async () => {
    const del = (as: U, id: string) => request(app).delete(`/api/v1/users/${id}`).set(auth(as.id));
    const restore = (as: U, id: string) => request(app).post(`/api/v1/users/${id}/restore`).set(auth(as.id));
    const u = await freshMemberA();
    expect((await del(leadB, u.id)).status).toBe(403);
    expect((await del(salesMgr, u.id)).status).toBe(403);
    expect((await del(memberA, u.id)).status).toBe(403);
    expect((await del(leadA, leadA.id)).status).toBe(403);
    expect((await del(leadA, u.id)).status).toBe(200);
    expect((await restore(leadA, u.id)).status).toBe(403);
    expect((await restore(admin, u.id)).status).toBe(200);
    expect((await del(opsMgr, u.id)).status).toBe(200);
    expect((await restore(admin, u.id)).status).toBe(200);
    expect((await del(admin, u.id)).status).toBe(200);
    expect((await restore(admin, u.id)).status).toBe(200);
  });
});

describe('purge', () => {
  it('anonymises the person, removes access rows, keeps history and shows "Deleted user" in chat', async () => {
    const u = await freshMemberA(`purge${randomUUID().slice(0, 4)}`);
    purged.push(u.id);
    await prisma.userToolPermission.create({ data: { userId: u.id, permission: 'ANNOUNCEMENT_CREATE' } });
    await prisma.authToken.create({ data: { kind: 'PASSWORD_RESET', tokenHash: `ma-${tag}-${randomUUID()}`, userId: u.id, expiresAt: new Date(Date.now() + 60_000) } });
    const group = await prisma.conversation.create({
      data: { type: 'GROUP', name: `MA ${tag}`, createdById: leadA.id, members: { create: [{ userId: leadA.id, role: 'OWNER' }, { userId: u.id }] } },
      select: { id: true },
    });
    const msg = await prisma.message.create({ data: { conversationId: group.id, senderId: u.id, body: 'kept', clientId: `ma-${tag}` }, select: { id: true } });

    const res = await purge(leadA, u);
    expect(res.status).toBe(200);

    const row = await prisma.user.findUniqueOrThrow({
      where: { id: u.id },
      select: { fullName: true, email: true, employeeId: true, passwordHash: true, avatarKey: true, purgedAt: true, deletedAt: true, sessionVersion: true },
    });
    expect(row.fullName).toBe('Deleted user');
    expect(row.employeeId).toBe(`deleted-${u.id}`);
    expect(row.email).not.toContain('example.test');
    expect(row.passwordHash).toBeNull();
    expect(row.avatarKey).toBeNull();
    expect(row.purgedAt).not.toBeNull();
    expect(row.deletedAt).not.toBeNull();
    expect(row.sessionVersion).toBe(1);
    expect(await prisma.membership.count({ where: { userId: u.id } })).toBe(0);
    expect(await prisma.authToken.count({ where: { userId: u.id } })).toBe(0);
    expect(await prisma.userToolPermission.count({ where: { userId: u.id } })).toBe(0);
    expect(await prisma.message.count({ where: { id: msg.id } })).toBe(1);
    expect(await audit(u.id, 'PURGE')).toEqual([expect.objectContaining({ actorId: leadA.id })]);

    const chat = await request(app).get(`/api/v1/conversations/${group.id}/messages`).set(auth(leadA.id));
    expect(chat.status).toBe(200);
    const text = JSON.stringify(chat.body);
    expect(text).toContain('Deleted user');
    expect(text).not.toContain(u.fullName);

    // Cannot log in, cannot be restored, cannot be purged twice.
    expect((await login(u.employeeId, PASSWORD)).status).toBe(401);
    expect((await request(app).post(`/api/v1/users/${u.id}/restore`).set(auth(admin.id))).status).toBe(409);
    expect((await purge(admin, u)).status).toBe(409);
  });

  it('follows the block rule: refuses other teams, Leads by a Lead, Managers and Super Admins', async () => {
    expect((await purge(leadB, memberA)).status).toBe(403);
    expect((await purge(leadA, leadB)).status).toBe(403);
    expect((await purge(opsMgr, salesMember)).status).toBe(403);
    expect((await purge(salesMgr, opsMgr)).status).toBe(403);
    expect((await purge(opsMgr, admin)).status).toBe(403);
    expect((await purge(admin, admin)).status).toBe(403);
    const u = await freshMemberA();
    purged.push(u.id);
    expect((await purge(opsMgr, u)).status).toBe(200);
  });
});

describe('no self-registration', () => {
  it('has no register or signup route', async () => {
    expect((await request(app).post('/api/v1/auth/register').send({})).status).toBe(404);
    expect((await request(app).post('/api/v1/auth/signup').send({})).status).toBe(404);
    expect((await request(app).post('/api/v1/register').send({})).status).toBe(404);
    expect((await request(app).post('/api/v1/signup').send({})).status).toBe(404);
  });
});
