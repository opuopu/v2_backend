import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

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

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';
import { formatAmount } from '../../src/modules/Project/project.finder';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `PF-${tag}-${name}`, fullName: `Find ${name}`, email: `pf-${tag}-${name}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

const CLIENT_A = `client-a-${tag}`;
const CLIENT_B = `client-b-${tag}`;
let admin: U, tmA: U, tmB: U, stranger: U;
let createdDept: string | null = null;
let teamA: string, teamB: string, lineId: string;
let current: string, past: string;

const find = (as: U | null, query: string) => {
  const r = request(app).get(`/api/v1/projects/find?${query}`);
  return as ? r.set(auth(as.id)) : r;
};
const make = (as: U | null, body: Record<string, unknown>) => {
  const r = request(app).post('/api/v1/projects/client-group');
  return (as ? r.set(auth(as.id)) : r).send(body);
};
const groupsNamed = (name: string) =>
  prisma.conversation.findMany({ where: { name }, select: { id: true, type: true, projectId: true, createdById: true, members: { where: { leftAt: null }, select: { userId: true, role: true } } } });

beforeAll(async () => {
  [admin, tmA, tmB, stranger] = await Promise.all([mk('admin', { systemRole: 'SUPER_ADMIN' }), mk('tma'), mk('tmb'), mk('stranger')]);
  // Every unit tree hangs off a department. Use the Operation department that is there, or make one for this run.
  let dept = await prisma.orgUnit.findFirst({ where: { departmentKind: 'OPERATION' }, select: { id: true } });
  if (!dept) {
    dept = await prisma.orgUnit.create({ data: { name: `Operation ${tag}`, type: 'DEPARTMENT', departmentKind: 'OPERATION' }, select: { id: true } });
    createdDept = dept.id;
  }
  lineId = (await prisma.orgUnit.create({ data: { name: `Line ${tag}`, type: 'SERVICE_LINE', parentId: dept.id }, select: { id: true } })).id;
  teamA = (await prisma.orgUnit.create({ data: { name: `Team A ${tag}`, type: 'TEAM', parentId: lineId }, select: { id: true } })).id;
  teamB = (await prisma.orgUnit.create({ data: { name: `Team B ${tag}`, type: 'TEAM', parentId: lineId }, select: { id: true } })).id;
  await prisma.membership.createMany({
    data: [
      { userId: tmA.id, unitId: teamA },
      { userId: tmB.id, unitId: teamB },
    ],
  });
  invalidateOrgTree();
  // Two months, neither the sheet's current tab (only one tab can be, and the finder reads every month).
  const year = 2400 + Math.floor(Math.random() * 500);
  current = (await prisma.sheetSource.create({ data: { month: new Date(Date.UTC(year, 5, 1)), spreadsheetId: 'x', tabName: `cur ${tag}`, isCurrent: false, createdById: admin.id }, select: { id: true } })).id;
  past = (await prisma.sheetSource.create({ data: { month: new Date(Date.UTC(year, 4, 1)), spreadsheetId: 'x', tabName: `old ${tag}`, isCurrent: false, createdById: admin.id }, select: { id: true } })).id;
  const project = (n: string, over: Record<string, unknown>) =>
    prisma.project.create({
      data: { orderNumber: `PF-${tag}-${n}`, sourceId: current, rowHash: n, profileName: 'Profile One', clientUserId: CLIENT_A, deliveredBy: 'x', teamId: teamA, serviceLineId: lineId, status: 'WIP', orderDate: new Date('2026-11-01'), valueCents: 12000n, lastSyncedAt: new Date(), ...over },
      select: { id: true },
    });
  await project('cur', {});
  await project('gone', { sourceId: past, notInSheetAt: new Date(), valueCents: 50000n, orderDate: new Date('2026-10-01'), status: 'DELIVERED' });
  await project('other', { clientUserId: CLIENT_B, profileName: 'Profile Two', teamId: teamB });
  await project('second', { clientUserId: CLIENT_B, profileName: 'Profile Three', teamId: teamB });
});

afterAll(async () => {
  const ids = (await prisma.user.findMany({ where: { employeeId: { startsWith: `PF-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  const convs = (await prisma.conversation.findMany({ where: { createdById: { in: ids } }, select: { id: true } })).map((c) => c.id);
  await prisma.conversation.updateMany({ where: { id: { in: convs } }, data: { lastMessageId: null } });
  await prisma.message.deleteMany({ where: { conversationId: { in: convs } } });
  await prisma.conversation.deleteMany({ where: { id: { in: convs } } });
  await prisma.project.deleteMany({ where: { orderNumber: { startsWith: `PF-${tag}-` } } });
  await prisma.sheetSource.deleteMany({ where: { id: { in: [current, past] } } });
  await prisma.membership.deleteMany({ where: { userId: { in: ids } } });
  await prisma.orgUnit.deleteMany({ where: { id: { in: [teamA, teamB] } } });
  await prisma.orgUnit.deleteMany({ where: { id: lineId } });
  if (createdDept) await prisma.orgUnit.deleteMany({ where: { id: createdDept } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('how the amount is written', () => {
  it('drops leading zeros, keeps two decimals only when there are cents', () => {
    expect(formatAmount('1200')).toBe('1200');
    expect(formatAmount('0050.5')).toBe('50.50');
    expect(formatAmount('75.00')).toBe('75');
    expect(formatAmount('0.5')).toBe('0.50');
    expect(formatAmount('1200.05')).toBe('1200.05');
  });
});

describe('the client and profile lists', () => {
  it('lists the clients, then that client’s profiles, from every month', async () => {
    const clients = (await find(admin, `q=${tag}`)).body.data;
    expect(clients.step).toBe('client');
    expect(clients.options).toEqual([
      { value: CLIENT_A, count: 2 },
      { value: CLIENT_B, count: 2 },
    ]);
    // The dropped order and the older month still count.
    expect((await find(admin, `client=${CLIENT_A}`)).body.data).toEqual({ step: 'profile', options: [{ value: 'Profile One', count: 2 }] });
    expect((await find(admin, `client=${CLIENT_B}`)).body.data.options.map((o: { value: string }) => o.value)).toEqual(['Profile Three', 'Profile Two']);
  });

  it('narrows by what is typed and finds nothing for an unknown client', async () => {
    expect((await find(admin, `q=client-b-${tag}`)).body.data.options).toEqual([{ value: CLIENT_B, count: 2 }]);
    expect((await find(admin, `client=${CLIENT_A}&q=zzzz`)).body.data.options).toEqual([]);
    expect((await find(admin, 'client=no-such-client')).body.data.options).toEqual([]);
  });

  it('shows a team member only their own team’s clients', async () => {
    expect((await find(tmA, `q=${tag}`)).body.data.options).toEqual([{ value: CLIENT_A, count: 2 }]);
    expect((await find(tmA, `client=${CLIENT_B}`)).body.data.options).toEqual([]);
    expect((await find(stranger, `q=${tag}`)).body.data.options).toEqual([]);
    expect((await find(null, `q=${tag}`)).status).toBe(401);
    expect((await find(admin, `q=${'x'.repeat(101)}`)).status).toBe(400);
  });
});

describe('creating the group "client | profile | amount"', () => {
  it('names it from the picked client and profile and the typed amount, with the creator as Owner', async () => {
    const res = await make(tmA, { client: CLIENT_A, profile: 'Profile One', amount: '1200' });
    expect(res.status).toBe(201);
    const name = `${CLIENT_A} | Profile One | $1200`;
    expect(res.body.data).toMatchObject({ created: true, name });
    const rows = await groupsNamed(name);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ type: 'GROUP', projectId: null, createdById: tmA.id });
    expect(rows[0].members).toEqual([{ userId: tmA.id, role: 'OWNER' }]);
    // The new order is not in the sheet, so nothing in the project data changed.
    expect(await prisma.project.count({ where: { clientUserId: CLIENT_A } })).toBe(2);
  });

  it('writes the amount the same way each time, and opens the existing group instead of a second one', async () => {
    const first = await make(tmA, { client: CLIENT_A, profile: 'Profile One', amount: '0050.5' });
    expect(first.body.data.name).toBe(`${CLIENT_A} | Profile One | $50.50`);
    const again = await make(tmA, { client: CLIENT_A, profile: 'Profile One', amount: '50.50' });
    expect(again.status).toBe(200);
    expect(again.body.data).toMatchObject({ created: false, conversationId: first.body.data.conversationId });
    expect(await groupsNamed(`${CLIENT_A} | Profile One | $50.50`)).toHaveLength(1);
    expect((await make(tmA, { client: CLIENT_A, profile: 'Profile One', amount: '75.00' })).body.data.name).toBe(`${CLIENT_A} | Profile One | $75`);
  });

  it('another person making the same name gets their own group', async () => {
    const a = await make(admin, { client: CLIENT_A, profile: 'Profile One', amount: '999' });
    const b = await make(tmA, { client: CLIENT_A, profile: 'Profile One', amount: '999' });
    expect(a.body.data.conversationId).not.toBe(b.body.data.conversationId);
  });

  it('refuses a client or profile that is not in the KAM sheet, and makes nothing', async () => {
    const before = await prisma.conversation.count({ where: { name: { contains: tag } } });
    expect((await make(admin, { client: 'made-up-client', profile: 'Profile One', amount: '10' })).status).toBe(404);
    expect((await make(admin, { client: CLIENT_A, profile: 'Made Up Profile', amount: '10' })).status).toBe(404);
    // A real client with another client's profile.
    expect((await make(admin, { client: CLIENT_A, profile: 'Profile Two', amount: '10' })).status).toBe(404);
    expect(await prisma.conversation.count({ where: { name: { contains: tag } } })).toBe(before);
  });

  it('only for clients the caller may see', async () => {
    expect((await make(tmA, { client: CLIENT_B, profile: 'Profile Two', amount: '10' })).status).toBe(404);
    expect((await make(stranger, { client: CLIENT_A, profile: 'Profile One', amount: '10' })).status).toBe(404);
    expect((await make(null, { client: CLIENT_A, profile: 'Profile One', amount: '10' })).status).toBe(401);
  });

  it('checks the amount', async () => {
    for (const amount of ['', 'abc', '-5', '0', '0.00', '12.345', '1,200', '1e5', '1234567890', ' ']) {
      const res = await make(admin, { client: CLIENT_A, profile: 'Profile One', amount });
      expect(res.status, `amount "${amount}"`).toBe(400);
    }
    expect((await make(admin, { client: CLIENT_A, profile: 'Profile One' })).status).toBe(400);
    expect((await make(admin, { client: CLIENT_A, profile: 'Profile One', amount: 1200 })).status).toBe(400);
  });

  it('refuses a name that is too long', async () => {
    const longClient = `${'c'.repeat(100)}-${tag}`;
    await prisma.project.create({
      data: { orderNumber: `PF-${tag}-long`, sourceId: current, rowHash: 'l', profileName: 'P'.repeat(40), clientUserId: longClient, deliveredBy: 'x', teamId: teamA, serviceLineId: lineId, status: 'WIP', orderDate: new Date('2026-11-01'), lastSyncedAt: new Date() },
    });
    const res = await make(admin, { client: longClient, profile: 'P'.repeat(40), amount: '100' });
    expect(res.status).toBe(400);
    expect(res.body.message).toContain('too long');
  });

  it('still works when the sheet has dropped the client’s orders', async () => {
    await prisma.project.updateMany({ where: { clientUserId: CLIENT_A }, data: { notInSheetAt: new Date() } });
    const res = await make(tmA, { client: CLIENT_A, profile: 'Profile One', amount: '321' });
    expect(res.status).toBe(201);
    const chat = await request(app).post(`/api/v1/conversations/${res.body.data.conversationId}/messages`).set(auth(tmA.id)).send({ clientId: `pf${tag}0002`, body: 'still here' });
    expect(chat.status).toBe(201);
  });
});
