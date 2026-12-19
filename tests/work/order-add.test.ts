import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// T-270 / ADR 0060 §2.4-2.5, §3.3-3.4: a new Order Number for a client + profile that has a project becomes a new
// order, by "Add order to project", "Sync from KAM" and the 5-minute job, all through one function.

const { state } = vi.hoisted(() => ({ state: { source: null as null | Record<string, unknown> } }));
// The status run looks up the current tab; the test points it at its own tab so the dev mirror is never touched.
vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  const real = createTestPrisma();
  const bind = (t: object, k: string | symbol) => {
    const v = Reflect.get(t, k);
    return typeof v === 'function' ? v.bind(t) : v;
  };
  const sheetSource = new Proxy(real.sheetSource, {
    get: (t, k) => (k === 'findFirst' && state.source ? async () => state.source : bind(t, k)),
  });
  return { prisma: new Proxy(real, { get: (t, k) => (k === 'sheetSource' ? sheetSource : bind(t, k)) }) };
});
vi.mock('../../src/lib/realtime', () => {
  const push = async () => undefined;
  return { personalChannel: (id: string) => `personal:${id}`, broadcast: push, broadcastStrict: push, onlineUsers: async () => [], disconnect: async () => undefined };
});
const { queued } = vi.hoisted(() => ({ queued: [] as { userIds: string[]; event: Record<string, unknown> }[] }));
vi.mock('../../src/modules/Notification/notification.fanout', () => ({
  queueFanout: async (job: { userIds: string[]; event: Record<string, unknown> }) => {
    queued.push(job);
  },
}));
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async () => undefined }));

import { kamFillLimiter } from '../../src/modules/Work/work.kamFill';
import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { findHeaders } from '../../src/lib/google/headers';
import { prisma } from '../../src/lib/prisma';
import { linkOpsMembers } from '../helpers/opsLink';
import { runStatusSync } from '../../src/modules/Sync/kam.status';
import { kamSheet } from '../../src/modules/Work/work.kamImport';
import { syncOrdersFromTab } from '../../src/modules/Work/work.orderSync';
import { dropHolds, holdProfile } from '../helpers/hold';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `OA-${tag}-${name}`, fullName: name, email: `oa-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

let salesA: U, salesA2: U, salesB: U, salesLead: U, opsMember: U, admin: U, viewer: U;
const units: string[] = [];
const holdShifts: string[] = [];
let sourceId = '';
let squad = '';
const squadName = `OA Squad ${tag}`;
const alpha = `oa_${tag}_alpha`;
const client = (n: number) => `OA${tag}-${n}`;
const num = (n: number) => `OA-${tag}-${n}`;

const HEADER = ['Order Number', 'Delivered By', 'Order status', 'Incoming Date', 'Profile Name', 'Client User ID', 'Total Project Value', 'Delivered Amount', 'Deli_Last_Time', 'Instruction Sheet'];
type R = { order: string; client: string; status?: string; date?: string; total?: string; amount?: string; deadline?: string; sheet?: string; team?: string };
const row = (r: R) => [
  r.order,
  r.team ?? `${squadName} | Rifat`,
  r.status ?? 'WIP',
  r.date ?? '20/11/2026',
  alpha,
  r.client,
  r.total ?? '$500',
  r.amount ?? '$100',
  r.deadline ?? '30/11/2026 18:00',
  r.sheet ?? `https://docs.example/${r.order}`,
];
let tab: string[][] = [];
const columns = () => {
  const h = findHeaders(tab[0]);
  if (!h.ok) throw new Error('headers');
  return h.columns;
};

const dept = async (kind: 'SALES' | 'OPERATION') => {
  const found = await prisma.orgUnit.findFirst({ where: { departmentKind: kind, type: 'DEPARTMENT' }, select: { id: true } });
  if (found) return found.id;
  const created = await prisma.orgUnit.create({ data: { name: `${kind} ${tag}`, type: 'DEPARTMENT', departmentKind: kind }, select: { id: true } });
  units.push(created.id);
  return created.id;
};
const unit = async (name: string, type: 'SERVICE_LINE' | 'TEAM', parentId: string) => {
  const id = (await prisma.orgUnit.create({ data: { name, type, parentId }, select: { id: true } })).id;
  units.push(id);
  return id;
};

const importIt = (as: U, c: string) => request(app).post('/api/v1/work/kam-import').set(auth(as.id)).send({ clientUserId: c, profileName: alpha });
const addOrder = (as: U, c: string, orderNumber?: string) =>
  request(app)
    .post('/api/v1/work/kam-import/order')
    .set(auth(as.id))
    .send({ clientUserId: c, profileName: alpha, ...(orderNumber ? { orderNumber } : {}) });
const projectOf = async (c: string) => (await prisma.project.findFirst({ where: { clientUserId: c } }))!;
const ordersOf = (projectId: string) => prisma.order.findMany({ where: { projectId }, orderBy: { createdAt: 'asc' } });
const noticesOf = (projectId: string) =>
  prisma.notification.findMany({ where: { type: 'ORDER_ADDED', payload: { path: ['projectId'], equals: projectId } }, select: { recipientId: true, payload: true } });

/** A project made by import from the first row, so it has its first order as in production. */
const imported = async (c: string, first: R) => {
  tab = [HEADER, row(first)];
  const res = await importIt(salesLead, c);
  expect(res.status).toBe(201);
  const p = await projectOf(c);
  await linkOpsMembers(prisma, { id: p.id }, [opsMember.id], true); // T-294: new-order notices go to the assignee
  return p;
};

beforeAll(async () => {
  [salesA, salesA2, salesB, salesLead, opsMember] = await Promise.all(['SalesA', 'SalesA2', 'SalesB', 'SalesLead', 'Ops'].map((n) => mk(n)));
  admin = await mk('Admin', { systemRole: 'SUPER_ADMIN' });
  viewer = await mk('Viewer', { systemRole: 'VIEWER' });
  const opsLine = await unit(`OA ops line ${tag}`, 'SERVICE_LINE', await dept('OPERATION'));
  squad = await unit(squadName, 'TEAM', opsLine);
  const salesLine = await unit(`OA sales line ${tag}`, 'SERVICE_LINE', await dept('SALES'));
  const teamA = await unit(`OA sales A ${tag}`, 'TEAM', salesLine);
  const teamB = await unit(`OA sales B ${tag}`, 'TEAM', salesLine);
  await prisma.membership.createMany({
    data: [
      { userId: salesA.id, unitId: teamA },
      { userId: salesA2.id, unitId: teamA },
      { userId: salesB.id, unitId: teamB },
      { userId: opsMember.id, unitId: squad },
      { userId: viewer.id, unitId: teamA },
      { userId: salesLead.id, unitId: salesLine, position: 'HEAD' },
    ],
  });
  const alphaId = (await prisma.profile.create({ data: { name: alpha, salesTeamId: teamA }, select: { id: true } })).id;
  // T-281: on the Sales side only the profile's holder (and the team Head) hear work notices; SalesA2 holds it.
  holdShifts.push(await holdProfile(prisma, salesA2.id, alphaId));
  invalidateOrgTree();
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `oa ${tag}`, createdById: admin.id },
      select: { id: true },
    })
  ).id;
});

beforeEach(() => {
  kamSheet.currentSource = async () => ({ id: sourceId, spreadsheetId: 'x', tabName: `oa ${tag}` });
  kamSheet.readTab = async () => tab;
  queued.length = 0;
});

afterAll(async () => {
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `OA-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  const ids = (await prisma.project.findMany({ where: { clientUserId: { startsWith: `OA${tag}-` } }, select: { id: true } })).map((p) => p.id);
  await dropHolds(prisma, userIds, holdShifts);
  const orderIds = (await prisma.order.findMany({ where: { projectId: { in: ids } }, select: { id: true } })).map((o) => o.id);
  await prisma.auditLog.deleteMany({ where: { entity: 'ORDER', entityId: { in: orderIds } } });
  await prisma.notification.deleteMany({ where: { OR: [{ recipientId: { in: userIds } }, { projectId: { in: ids } }] } });
  const convs = (await prisma.conversation.findMany({ where: { projectId: { in: ids } }, select: { id: true } })).map((c) => c.id);
  await prisma.conversation.updateMany({ where: { id: { in: convs } }, data: { lastMessageId: null } });
  await prisma.message.deleteMany({ where: { conversationId: { in: convs } } });
  await prisma.conversationMember.deleteMany({ where: { conversationId: { in: convs } } });
  await prisma.conversation.deleteMany({ where: { id: { in: convs } } });
  await prisma.workProjectRead.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.updateMeeting.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.workEvent.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.workItem.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.project.updateMany({ where: { id: { in: ids } }, data: { currentOrderId: null } });
  await prisma.project.deleteMany({ where: { id: { in: ids } } });
  await prisma.syncRun.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.kamRow.deleteMany({ where: { sourceId } });
  await prisma.profile.deleteMany({ where: { name: { startsWith: `oa_${tag}_` } } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('import makes the first order', () => {
  it('the imported project has one current order', async () => {
    const p = await imported(client(1), { order: num(1), client: client(1) });
    const orders = await ordersOf(p.id);
    expect(orders).toHaveLength(1);
    expect(orders[0]).toMatchObject({ orderKey: num(1), orderNumber: num(1), kamStatus: 'WIP', opsStage: 'TODO', valueCents: BigInt(10000), deliveredByTeamId: squad });
    expect(p.currentOrderId).toBe(orders[0].id);
    // The Portal Bot line of the import carries the order.
    const bot = await prisma.workEvent.findFirst({ where: { projectId: p.id, type: 'INSTRUCTION_SHEET' } });
    expect(bot?.orderId).toBe(orders[0].id);
  });
});

describe('Add order to project', () => {
  it('adds the new order: current, order line, bot line, audit row, both sides told except the importer', async () => {
    const c = client(2);
    const p = await imported(c, { order: num(20), client: c, date: '14/11/2026' });
    tab = [HEADER, row({ order: num(20), client: c, date: '14/11/2026' }), row({ order: num(21), client: c, date: '13/12/2026', amount: '$250', deadline: '20/12/2026 18:00' })];
    const res = await addOrder(salesLead, c);
    expect(res.status).toBe(201);
    expect(res.body.message).toBe(`Order #${num(21)} added to ${c}.`);
    const orders = await ordersOf(p.id);
    expect(orders.map((o) => o.orderKey)).toEqual([num(20), num(21)]);
    const added = orders[1];
    expect(added).toMatchObject({ kamStatus: 'WIP', opsStage: 'TODO', valueCents: BigInt(25000), instructionUrl: `https://docs.example/${num(21)}`, sourceId, deliveredByTeamId: squad });
    expect(added.startDate?.toISOString().slice(0, 10)).toBe('2026-12-13');
    expect(added.deadlineAt?.toISOString()).toBe('2026-12-20T12:00:00.000Z');
    expect((await projectOf(c)).currentOrderId).toBe(added.id);

    const events = await prisma.workEvent.findMany({ where: { projectId: p.id, orderId: added.id }, orderBy: { id: 'asc' } });
    expect(events.map((e) => [e.type, e.actorId])).toEqual([
      ['ORDER_ADDED', salesLead.id],
      ['INSTRUCTION_SHEET', null],
    ]);
    expect(events[0].meta).toMatchObject({ orderId: added.id, orderNumber: num(21), valueCents: '25000', by: 'import', deadlineAt: '2026-12-20T12:00:00.000Z' });
    expect(events[1].meta).toMatchObject({ url: `https://docs.example/${num(21)}` });

    const audit = await prisma.auditLog.findMany({ where: { entity: 'ORDER', entityId: added.id } });
    expect(audit).toEqual([expect.objectContaining({ action: 'ORDER_ADD', actorId: salesLead.id, meta: expect.objectContaining({ projectId: p.id, trigger: 'ADD_ORDER' }) })]);

    // Both sides (T-281): the Operation team and the profile's holder; never the person who added it, a Sales member
    // who does not hold the profile, a Manager (no escalation) or another Sales team.
    const notes = await noticesOf(p.id);
    const to = notes.map((n) => n.recipientId);
    expect(to).toEqual(expect.arrayContaining([opsMember.id, salesA2.id]));
    for (const u of [salesA, viewer, salesLead, salesB]) expect(to).not.toContain(u.id);
    expect(notes[0].payload).toMatchObject({ text: `New order #${num(21)} on ${c}`, orderId: added.id });
    // Real-time: one order.created event with ids only.
    const live = queued.find((q) => q.event.type === 'order.created');
    expect(live?.event).toEqual({ type: 'order.created', projectId: p.id, orderId: added.id });

    // The chat group got the bot line.
    const group = await prisma.conversation.findUnique({ where: { projectId: p.id }, select: { id: true } });
    const msgs = await prisma.message.findMany({ where: { conversationId: group!.id }, select: { body: true } });
    expect(msgs.map((m) => m.body)).toContain(`Instruction sheet for #${num(21)}: https://docs.example/${num(21)}`);

    // Again: already in the portal, nothing added.
    const again = await addOrder(salesA2, c, num(21));
    expect(again.status).toBe(409);
    expect(again.body.message).toBe('This order is already in the portal.');
    expect(await ordersOf(p.id)).toHaveLength(2);
    expect(await prisma.workEvent.count({ where: { projectId: p.id, type: 'ORDER_ADDED' } })).toBe(1);
  });

  it('phase rows of one Order Number make one order: latest row for status and dates, Delivered Amount summed', async () => {
    const c = client(3);
    const p = await imported(c, { order: num(30), client: c, date: '15/11/2026' });
    tab = [
      HEADER,
      row({ order: num(30), client: c, date: '15/11/2026' }),
      row({ order: num(31), client: c, date: '25/12/2026', amount: '$300', status: 'Delivered', deadline: '26/12/2026 10:00', sheet: 'https://docs.example/later' }),
      row({ order: num(31), client: c, date: '22/12/2026', amount: '$200', status: 'WIP', deadline: '24/12/2026 10:00', sheet: 'https://docs.example/first' }),
    ];
    expect((await addOrder(salesLead, c)).status).toBe(201);
    const orders = await ordersOf(p.id);
    expect(orders).toHaveLength(2);
    expect(orders[1]).toMatchObject({ orderKey: num(31), valueCents: BigInt(50000), kamStatus: 'DELIVERED', opsStage: 'DONE', instructionUrl: 'https://docs.example/later', sheetRow: 3 });
    expect(orders[1].deadlineAt?.toISOString()).toBe('2026-12-26T04:00:00.000Z');
    // A delivered order is not current while an open one exists.
    expect((await projectOf(c)).currentOrderId).toBe(orders[0].id);
  });

  it('blocks a row with no Amount, no Instruction Sheet, or neither; nothing is added', async () => {
    const c = client(4);
    const p = await imported(c, { order: num(40), client: c });
    const cases: [Partial<R>, string][] = [
      [{ total: '', amount: '' }, 'Amount'],
      [{ sheet: '' }, 'Instruction Sheet'],
      [{ total: '', amount: '', sheet: '' }, 'Amount, Instruction Sheet'],
    ];
    for (const [over, missing] of cases) {
      tab = [HEADER, row({ order: num(40), client: c }), row({ order: num(41), client: c, date: '21/12/2026', ...over } as R)];
      const res = await addOrder(salesLead, c);
      expect(res.status).toBe(422);
      expect(res.body.message).toBe(`Fill these in the KAM sheet first, then try again: ${missing}.`);
    }
    expect(await ordersOf(p.id)).toHaveLength(1);
    expect(await noticesOf(p.id)).toHaveLength(0);
  });

  it('adds a row that holds only a Delivered Amount (ADR 0102 §14); the total stays empty', async () => {
    const c = client(40);
    const p = await imported(c, { order: num(400), client: c });
    tab = [HEADER, row({ order: num(400), client: c }), row({ order: num(401), client: c, date: '21/12/2026', total: '', amount: '$200' })];
    const res = await addOrder(salesLead, c);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const orders = await ordersOf(p.id);
    expect(orders).toHaveLength(2);
    expect(orders.find((o) => o.orderKey === num(401))).toMatchObject({ valueCents: BigInt(20000) });
  });

  it('refuses an Ops member and a Viewer; no project means no order and no project', async () => {
    const c = client(5);
    await imported(c, { order: num(50), client: c });
    tab = [HEADER, row({ order: num(50), client: c }), row({ order: num(51), client: c, date: '21/12/2026' })];
    expect((await addOrder(opsMember, c)).status).toBe(403);
    expect((await addOrder(viewer, c)).status).toBe(403);
    // ADR 0060: another Sales team may not add an order to this profile's project.
    const other = await addOrder(salesB, c);
    expect(other.status).toBe(403);
    expect(other.body.message).toBe('This profile belongs to another team. Only its own team can import it.');
    // ADR 0102 §8: nor may a member of the own team who does not hold the profile; the refusal names nothing.
    const notHeld = await addOrder(salesA, c);
    expect([notHeld.status, notHeld.body.message]).toEqual([403, 'This client is on a profile you do not hold']);
    expect(await ordersOf((await projectOf(c)).id)).toHaveLength(1);

    const none = client(6);
    tab = [HEADER, row({ order: num(60), client: none })];
    const res = await addOrder(salesLead, none);
    expect(res.status).toBe(404);
    expect(await prisma.project.count({ where: { clientUserId: none } })).toBe(0);
    expect(await prisma.order.count({ where: { orderKey: num(60) } })).toBe(0);
  });
});

describe('ADR 0060: own team only', () => {
  it('lets the Lead above the Sales team and Super Admin add an order', async () => {
    const c = client(95);
    const p = await imported(c, { order: num(950), client: c });
    tab = [HEADER, row({ order: num(950), client: c }), row({ order: num(951), client: c, date: '21/12/2026' }), row({ order: num(952), client: c, date: '22/12/2026' })];
    expect((await addOrder(salesLead, c, num(951))).status).toBe(201);
    expect((await addOrder(admin, c, num(952))).status).toBe(201);
    expect(await ordersOf(p.id)).toHaveLength(3);
  });
});

describe('Sync from KAM', () => {
  it('adds the new order from the project, with the same lines', async () => {
    const c = client(7);
    const p = await imported(c, { order: num(70), client: c, date: '15/11/2026' });
    tab = [HEADER, row({ order: num(70), client: c, date: '15/11/2026' }), row({ order: num(71), client: c, date: '21/12/2026' })];
    // T-334 / ADR 0071: Sync from KAM needs the profile held now; SalesA2 holds it.
    const res = await request(app).post(`/api/v1/work/projects/${p.id}/kam-fill`).set(auth(salesA2.id));
    expect(res.status).toBe(200);
    expect(res.body.message).toBe(`Order #${num(71)} added from the KAM sheet.`);
    expect(res.body.data.orders.added).toEqual([expect.objectContaining({ orderNumber: num(71) })]);
    const orders = await ordersOf(p.id);
    expect(orders).toHaveLength(2);
    expect(await prisma.workEvent.count({ where: { projectId: p.id, type: 'ORDER_ADDED', orderId: orders[1].id } })).toBe(1);
    expect(await prisma.auditLog.count({ where: { entity: 'ORDER', entityId: orders[1].id, meta: { path: ['trigger'], equals: 'KAM_FILL' } } })).toBe(1);
    // A second press adds nothing.
    await kamFillLimiter.reset(p.id);
    const again = await request(app).post(`/api/v1/work/projects/${p.id}/kam-fill`).set(auth(salesA2.id));
    expect(again.body.message).toBe('Nothing new in the KAM sheet yet.');
    expect(await ordersOf(p.id)).toHaveLength(2);
  });

  it('says which fields a waiting order lacks', async () => {
    const c = client(8);
    const p = await imported(c, { order: num(80), client: c });
    tab = [HEADER, row({ order: num(80), client: c }), row({ order: num(81), client: c, sheet: '' })];
    const res = await request(app).post(`/api/v1/work/projects/${p.id}/kam-fill`).set(auth(salesA2.id));
    expect(res.status).toBe(200);
    expect(res.body.message).toBe(`New order #${num(81)} is waiting. Fill these in the KAM sheet first: Instruction Sheet`);
    expect(await ordersOf(p.id)).toHaveLength(1);
  });
});

describe('the 5-minute job', () => {
  it('adds the order, reopens a closed project, tells both sides, and never adds it twice', async () => {
    const c = client(9);
    const p = await imported(c, { order: num(90), client: c, date: '15/11/2026' });
    await prisma.project.update({ where: { id: p.id }, data: { workOpen: false, workClosedAt: new Date() } });
    tab = [HEADER, row({ order: num(90), client: c, date: '15/11/2026' }), row({ order: num(91), client: c, date: '22/12/2026' }), row({ order: num(99), client: client(99) })];
    state.source = { id: sourceId, spreadsheetId: 'x', tabName: `oa ${tag}`, lastError: null };
    try {
      const out = await runStatusSync({ readTab: async () => tab, now: () => new Date('2026-12-07T11:00:00Z') }, { trigger: 'MANUAL', userId: salesA.id });
      expect(out.status).toBe('done');
    } finally {
      state.source = null;
    }
    const orders = await ordersOf(p.id);
    expect(orders.map((o) => o.orderKey)).toEqual([num(90), num(91)]);
    const after = await projectOf(c);
    expect(after).toMatchObject({ workOpen: true, currentOrderId: orders[1].id });
    const events = await prisma.workEvent.findMany({ where: { projectId: p.id, type: { in: ['ORDER_ADDED', 'REOPENED'] } }, orderBy: { id: 'asc' } });
    expect(events.map((e) => [e.type, e.actorId])).toEqual([
      ['ORDER_ADDED', null],
      ['REOPENED', null],
    ]);
    expect(events[0].meta).toMatchObject({ by: 'job' });
    expect(events[1].meta).toMatchObject({ orderNumber: num(91) });
    // Both sides (T-281): the Operation team and the profile's holder; the importer holds no profile, so is not told.
    const to = (await noticesOf(p.id)).map((n) => n.recipientId);
    expect(to).toEqual(expect.arrayContaining([opsMember.id, salesA2.id]));
    for (const u of [salesA, viewer, salesLead, salesB]) expect(to).not.toContain(u.id);
    expect(await prisma.auditLog.count({ where: { entity: 'ORDER', entityId: orders[1].id, actorId: null } })).toBe(1);
    // The job never creates a project.
    expect(await prisma.project.count({ where: { clientUserId: client(99) } })).toBe(0);

    // Same tab again (and a race of two runs): no second order and no second line.
    const now = new Date('2026-12-07T11:05:00Z');
    await Promise.all([syncOrdersFromTab(sourceId, tab, columns(), now), syncOrdersFromTab(sourceId, tab, columns(), now)]);
    expect(await ordersOf(p.id)).toHaveLength(2);
    expect(await prisma.workEvent.count({ where: { projectId: p.id, type: 'ORDER_ADDED' } })).toBe(1);
  });

  it('skips a row with no Amount and adds it on a later run once filled', async () => {
    const c = client(10);
    const p = await imported(c, { order: num(100), client: c });
    tab = [HEADER, row({ order: num(100), client: c }), row({ order: num(101), client: c, total: '', amount: '' })];
    const first = await syncOrdersFromTab(sourceId, tab, columns(), new Date());
    expect(first).toMatchObject({ added: 0, blocked: 1 });
    expect(await ordersOf(p.id)).toHaveLength(1);
    tab = [HEADER, row({ order: num(100), client: c }), row({ order: num(101), client: c })];
    expect((await syncOrdersFromTab(sourceId, tab, columns(), new Date())).added).toBe(1);
    expect(await ordersOf(p.id)).toHaveLength(2);
  });
});

describe('new rows carry the current order', () => {
  it('items, events and meetings written after the add get the new orderId', async () => {
    const c = client(11);
    const p = await imported(c, { order: num(110), client: c, date: '15/11/2026' });
    tab = [HEADER, row({ order: num(110), client: c, date: '15/11/2026' }), row({ order: num(111), client: c, date: '21/12/2026' })];
    expect((await addOrder(salesLead, c)).status).toBe(201);
    const current = (await projectOf(c)).currentOrderId!;
    // T-334 / ADR 0071: posting needs the profile held now; SalesA2 holds it.
    const post = await request(app).post(`/api/v1/work/projects/${p.id}/items`).set(auth(salesA2.id)).send({ kind: 'CLIENT_MESSAGE', body: 'Client says hello', attachments: [] });
    expect(post.status).toBeLessThan(300);
    const item = await prisma.workItem.findFirstOrThrow({ where: { projectId: p.id }, orderBy: { createdAt: 'desc' } });
    expect(item.orderId).toBe(current);
    const posted = await prisma.workEvent.findFirstOrThrow({ where: { projectId: p.id, type: 'POSTED' } });
    expect(posted.orderId).toBe(current);
    const meeting = await request(app)
      .post(`/api/v1/work/projects/${p.id}/meetings`)
      .set(auth(salesA2.id))
      .send({ scheduledAt: new Date(Date.now() + 86_400_000).toISOString() });
    expect(meeting.status).toBeLessThan(300);
    const m = await prisma.updateMeeting.findFirstOrThrow({ where: { projectId: p.id } });
    expect(m.orderId).toBe(current);
  });
});
