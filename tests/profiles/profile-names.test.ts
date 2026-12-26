import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// T-221 / ADR 0048: names and aliases in one unique key space, comma/new-line split, rename, delete, audit names.

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => {
  const push = async () => undefined;
  return {
    personalChannel: (id: string) => `personal:${id}`,
    broadcast: push,
    broadcastStrict: push,
    onlineUsers: async () => [],
    disconnect: async () => undefined,
  };
});
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async () => undefined }));

vi.mock('../../src/modules/Profile/profile.sheet', async () => (await import('../helpers/profileSheet')).anySheet);
import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';
import { parseProfileNames } from '../../src/modules/TeamProfile/teamProfile.service';

const tag = randomUUID().slice(0, 8);
const p = (n: string) => `pn_${tag}_${n}`;
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `PN-${tag}-${name}`, fullName: `PN ${name}`, email: `pn-${tag}-${name}@example.test`.toLowerCase(), accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

let admin: U, manager: U, leadA: U, leadB: U, member: U;
let salesDept: string, teamA: string, teamB: string, opsDept: string, opsLine: string, opsTeam: string, sourceId: string;
const made: { depts: string[]; units: string[] } = { depts: [], units: [] };

const unit = async (name: string, type: 'SERVICE_LINE' | 'TEAM', parentId: string) => {
  const id = (await prisma.orgUnit.create({ data: { name: `${name} ${tag}`, type, parentId }, select: { id: true } })).id;
  made.units.push(id);
  return id;
};
const dept = async (kind: 'SALES' | 'OPERATION') => {
  const found = await prisma.orgUnit.findFirst({ where: { departmentKind: kind }, select: { id: true } });
  if (found) return found.id;
  const created = await prisma.orgUnit.create({ data: { name: `${kind} ${tag}`, type: 'DEPARTMENT', departmentKind: kind }, select: { id: true } });
  made.depts.push(created.id);
  return created.id;
};
const add = (as: U, team: string, names: string) => request(app).post(`/api/v1/teams/${team}/profiles`).set(auth(as.id)).send({ names });
const rename = (as: U, id: string, name: string) => request(app).patch(`/api/v1/profiles/${id}`).set(auth(as.id)).send({ name });
const del = (as: U, id: string) => request(app).delete(`/api/v1/profiles/${id}`).set(auth(as.id));
const profile = (name: string, salesTeamId: string | null = null) =>
  prisma.profile.create({ data: { name, salesTeamId }, select: { id: true } }).then((r) => r.id);
let n = 0;
const project = (profileName: string, profileId: string | null, name = '') =>
  prisma.project.create({
    data: {
      orderNumber: `PN-${tag}-${++n}`, sourceId, rowHash: String(n), profileName, profileId, clientUserId: `client${n}`,
      deliveredBy: 'x', teamId: opsTeam, serviceLineId: opsLine, status: 'WIP', orderDate: new Date('2026-11-01'),
      valueCents: 1000n, totalValueCents: 250000n, lastSyncedAt: new Date(), name,
    },
    select: { id: true, clientUserId: true },
  });

beforeAll(async () => {
  [admin, manager, leadA, leadB, member] = await Promise.all([
    mk('admin', { systemRole: 'SUPER_ADMIN' }),
    mk('manager'),
    mk('leadA'),
    mk('leadB'),
    mk('member'),
  ]);
  salesDept = await dept('SALES');
  opsDept = await dept('OPERATION');
  teamA = await unit('Team A', 'TEAM', salesDept);
  teamB = await unit('Team B', 'TEAM', salesDept);
  opsLine = await unit('Ops line', 'SERVICE_LINE', opsDept);
  opsTeam = await unit('Ops team', 'TEAM', opsLine);
  await prisma.membership.createMany({
    data: [
      { userId: manager.id, unitId: salesDept, position: 'MANAGER' },
      { userId: leadA.id, unitId: teamA, position: 'HEAD' },
      { userId: leadB.id, unitId: teamB, position: 'HEAD' },
      { userId: member.id, unitId: teamA },
    ],
  });
  invalidateOrgTree();
  const year = 2400 + Math.floor(Math.random() * 500);
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(year, 7, 1)), spreadsheetId: 'x', tabName: `pn ${tag}`, isCurrent: false, createdById: admin.id },
      select: { id: true },
    })
  ).id;
});

afterAll(async () => {
  const ids = (await prisma.user.findMany({ where: { employeeId: { startsWith: `PN-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  const projects = (await prisma.project.findMany({ where: { orderNumber: { startsWith: `PN-${tag}-` } }, select: { id: true } })).map((r) => r.id);
  await prisma.notification.deleteMany({ where: { recipientId: { in: ids } } });
  await prisma.conversation.deleteMany({ where: { projectId: { in: projects } } });
  await prisma.auditLog.deleteMany({ where: { actorId: { in: ids } } });
  await prisma.updateSheetEntry.deleteMany({ where: { createdById: { in: ids } } });
  await prisma.project.deleteMany({ where: { id: { in: projects } } });
  await prisma.profile.deleteMany({ where: { name: { startsWith: `pn_${tag}_` } } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  await prisma.membership.deleteMany({ where: { userId: { in: ids } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  await prisma.orgUnit.deleteMany({ where: { id: { in: made.units } } });
  await prisma.orgUnit.deleteMany({ where: { id: { in: made.depts } } });
  await prisma.$disconnect();
});

describe('split', () => {
  it('keeps spaces inside a name and splits on commas and new lines', () => {
    expect(parseProfileNames('app cake fiverr')).toEqual(['app cake fiverr']);
    expect(parseProfileNames(' a , b\nc\r\n\n')).toEqual(['a', 'b', 'c']);
  });

  it('"app cake fiverr" pasted stays one profile with a result summary', async () => {
    const name = `${p('app')} cake fiverr`;
    const res = await add(leadA, teamA, name);
    expect(res.status).toBe(200);
    expect(res.body.data.added).toHaveLength(1);
    expect(res.body.data.added[0].name).toBe(name);
    expect(res.body.data).toMatchObject({ alreadyHere: [], alreadyAssigned: [], linkedProjects: 0 });
  });
});

describe('unique key space', () => {
  it('the database refuses a second profile with the same normalised name', async () => {
    await profile(p('Dup  Name'));
    await expect(prisma.profile.create({ data: { name: ` ${p('dup name')} ` } })).rejects.toThrow();
    const keys = await prisma.profileName.count({ where: { key: p('dup name').toLowerCase() } });
    expect(keys).toBe(1);
  });

  it('two people adding the same name at once create one profile', async () => {
    const name = p('race');
    const [r1, r2] = await Promise.all([add(leadA, teamA, name), add(admin, teamA, name)]);
    expect([r1.status, r2.status]).toEqual([200, 200]);
    expect(await prisma.profile.count({ where: { nameKey: name.toLowerCase() } })).toBe(1);
    const added = [r1, r2].reduce((s, r) => s + r.body.data.added.length, 0);
    const here = [r1, r2].reduce((s, r) => s + r.body.data.alreadyHere.length, 0);
    expect([added, here]).toEqual([1, 1]);
  });

  it('adding an old name finds the renamed profile', async () => {
    const id = await profile(p('old_add'), teamB);
    expect((await rename(admin, id, p('new_add'))).status).toBe(200);
    const res = await add(leadA, teamA, p('OLD_ADD'));
    expect(res.body.data.added).toEqual([]);
    expect(res.body.data.alreadyAssigned[0]).toMatchObject({ id, name: p('new_add') });
  });
});

describe('rename', () => {
  it('keeps the old name as an alias and refreshes project, chat and notification names', async () => {
    const id = await profile(p('before'), teamA);
    const pr = await project(` ${p('BEFORE')}`, id, `client | ${p('before')} | $2,500`);
    const oldName = `${pr.clientUserId} | ${p('before')} | $2,500`;
    await prisma.project.update({ where: { id: pr.id }, data: { name: oldName } });
    await prisma.conversation.create({ data: { type: 'GROUP', name: oldName, projectId: pr.id, createdById: admin.id } });
    await prisma.notification.create({
      data: { recipientId: member.id, type: 'X', payload: { projectId: pr.id, projectName: oldName, name: oldName, text: `New update · ${oldName} · from A` } },
    });

    const res = await rename(leadA, id, p('after'));
    expect(res.status).toBe(200);
    expect(res.body.data.name).toBe(p('after'));
    const newName = `${pr.clientUserId} | ${p('after')} | $2,500`;
    expect((await prisma.project.findUnique({ where: { id: pr.id } }))?.name).toBe(newName);
    expect((await prisma.conversation.findFirst({ where: { projectId: pr.id } }))?.name).toBe(newName);
    const note = await prisma.notification.findFirst({ where: { recipientId: member.id, type: 'X' } });
    expect(note?.payload).toMatchObject({ projectName: newName, name: newName, text: `New update · ${newName} · from A` });

    const keys = (await prisma.profileName.findMany({ where: { profileId: id } })).map((r) => r.key).sort();
    expect(keys).toEqual([p('after'), p('before')].map((k) => k.toLowerCase()).sort());

    const audit = await prisma.auditLog.findFirst({ where: { entityId: id, action: 'PROFILE_RENAME' } });
    expect(audit?.meta).toMatchObject({ name: p('after'), fromName: p('before'), toName: p('after') });
  });

  it('links an unlinked project that uses the new name', async () => {
    const id = await profile(p('r_from'), teamA);
    const pr = await project(p('R_TO'), null);
    const res = await rename(admin, id, p('r_to'));
    expect(res.body.data.linkedProjects).toBe(1);
    expect((await prisma.project.findUnique({ where: { id: pr.id } }))?.profileId).toBe(id);
  });

  it('rejects a name held by another profile, as name or alias, but allows its own old name', async () => {
    const a = await profile(p('ra'), teamA);
    const b = await profile(p('rb'), teamA);
    expect((await rename(admin, b, p('rb2'))).status).toBe(200);
    const clash = await rename(admin, a, ` ${p('RB')} `);
    expect(clash.status).toBe(409);
    expect(clash.body.message).toBe('A profile with this name already exists');
    expect((await rename(admin, a, p('rb2'))).status).toBe(409);
    expect((await rename(admin, b, p('RB'))).status).toBe(200);
  });

  it('a Lead renames only their own team; a member cannot; a Sales Manager can', async () => {
    const mine = await profile(p('lead_mine'), teamA);
    const theirs = await profile(p('lead_theirs'), teamB);
    expect((await rename(leadA, mine, p('lead_mine2'))).status).toBe(200);
    expect((await rename(leadA, theirs, p('lead_theirs2'))).status).toBe(403);
    expect((await rename(member, mine, p('lead_mine3'))).status).toBe(403);
    expect((await rename(manager, theirs, p('lead_theirs3'))).status).toBe(200);
  });

  it('an unassigned profile is renamed by a Super Admin or Sales Manager, not a Lead', async () => {
    const free = await profile(p('free'));
    expect((await rename(leadA, free, p('free2'))).status).toBe(403);
    expect((await rename(manager, free, p('free3'))).status).toBe(200);
  });
});

describe('delete', () => {
  it('ADR 0122: hides a profile that projects use instead of deleting it', async () => {
    const id = await profile(p('used'), teamA);
    await project(p('used'), id);
    await project(p('used'), id);
    // T-408: WIP projects block a delete, so these are delivered.
    await prisma.project.updateMany({ where: { profileId: id }, data: { status: 'DELIVERED' } });
    const res = await del(admin, id);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ hidden: true });
    expect((await prisma.profile.findUniqueOrThrow({ where: { id } })).isActive).toBe(false);
  });

  it('T-408: only the Super Admin deletes; a Lead gets 403 even for their own team, and the log keeps the name', async () => {
    const theirs = await profile(p('del_theirs'), teamB);
    expect((await del(leadA, theirs)).status).toBe(403);
    const id = await profile(p('del_me'), teamA);
    await rename(leadA, id, p('del_me2'));
    expect((await del(leadA, id)).status).toBe(403);
    const res = await del(admin, id);
    expect(res.status).toBe(200);
    expect(await prisma.profile.count({ where: { id } })).toBe(0);
    expect(await prisma.profileName.count({ where: { profileId: id } })).toBe(0);
    const audit = await prisma.auditLog.findFirst({ where: { entityId: id, action: 'PROFILE_DELETE' } });
    expect(audit?.meta).toMatchObject({ name: p('del_me2'), teamId: teamA, aliases: [p('del_me')] });
  });
});

describe('audit names', () => {
  it('add, move and remove rows carry the profile name', async () => {
    await add(leadA, teamA, p('logged'));
    const id = (await prisma.profile.findFirstOrThrow({ where: { name: p('logged') } })).id;
    await request(app).post(`/api/v1/teams/${teamB}/profiles/move`).set(auth(manager.id)).send({ profileIds: [id] });
    await request(app).delete(`/api/v1/teams/${teamB}/profiles/${id}`).set(auth(leadB.id));
    const rows = await prisma.auditLog.findMany({ where: { entityId: id }, orderBy: { id: 'asc' } });
    expect(rows.map((r) => r.action)).toEqual(['PROFILE_ADD', 'PROFILE_MOVE', 'PROFILE_REMOVE']);
    for (const r of rows) expect(r.meta).toMatchObject({ name: p('logged') });
  });
});
