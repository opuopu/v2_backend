import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// ADR 0104: BDT adds its own orders, talks with Sales about them, and everything goes 30 days after delivery.

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => {
  const push = async () => undefined;
  return { personalChannel: (id: string) => `personal:${id}`, broadcast: push, broadcastStrict: push, onlineUsers: async () => [], disconnect: async () => undefined };
});
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async () => true }));

const { gone, deleteObject } = vi.hoisted(() => {
  const keys: string[] = [];
  return { gone: keys, deleteObject: vi.fn(async (key: string) => void keys.push(key)) };
});
vi.mock('../../src/lib/storage', async (real) => ({ ...(await real<object>()), deleteObject }));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';
import { filesDue, removeOldFiles } from '../../src/modules/File/file.retention';
import { deliveredBdtDue, removeDeliveredBdt } from '../../src/modules/Work/work.bdtCleanup';
import { bdtThreads } from '../../src/modules/Work/work.actions';
import { dropHolds, holdProfile } from '../helpers/hold';

const tag = randomUUID().slice(0, 8);
const DAY = 86_400_000;
type U = { id: string };
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `BD-${tag}-${name}`, fullName: name, email: `bd-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });
const get = (as: U, path: string) => request(app).get(`/api/v1${path}`).set(auth(as.id));
const post = (as: U, path: string, body: object = {}) => request(app).post(`/api/v1${path}`).set(auth(as.id)).send(body);

let bela: U, babu: U, nadia: U, otto: U, rafi: U, admin: U, viewer: U;
let profA = '';
let profB = '';
let noTeam = '';
let crafters = '';
const units: string[] = [];
const shifts: string[] = [];
const made: string[] = [];

const dept = async (kind: 'SALES' | 'OPERATION' | 'BDT') => {
  const found = await prisma.orgUnit.findFirst({ where: { departmentKind: kind, type: 'DEPARTMENT' }, select: { id: true } });
  if (found) return found.id;
  const c = await prisma.orgUnit.create({ data: { name: `${kind} ${tag}`, type: 'DEPARTMENT', departmentKind: kind }, select: { id: true } });
  units.push(c.id);
  return c.id;
};
const unit = async (name: string, type: 'SERVICE_LINE' | 'TEAM', parentId: string) => {
  const id = (await prisma.orgUnit.create({ data: { name: `${name} ${tag}`, type, parentId }, select: { id: true } })).id;
  units.push(id);
  return id;
};
const body = (n: string, over: object = {}) => ({ profileId: profA, clientName: `Client ${n} ${tag}`, orderId: `BD-${tag}-${n}`, amount: 120.5, ...over });
const add = async (as: U, n: string, over: object = {}) => {
  const res = await post(as, '/work/bdt/orders', body(n, over));
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  made.push(res.body.data.projectId);
  return res.body.data as { projectId: string; orderId: string };
};
const say = (as: U, projectId: string, text: string, over: object = {}) => post(as, `/work/projects/${projectId}/items`, { kind: 'WORK_UPDATE', body: text, attachments: [], readyToShare: false, ...over });
const proofOf = (as: U) => ({ key: `SENT_PROOF/${as.id}/${randomUUID()}-sent.png`, name: 'sent.png', contentType: 'image/png', size: 2048 });
const names = async (as: U, query: string) => {
  const res = await get(as, `/work/messages?${query}`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return { text: JSON.stringify(res.body.data), meta: res.body.meta, body: res.body };
};
const has = async (as: U, query: string, projectId: string) => (await names(as, query)).text.includes(projectId);

// ADR 0123 closed BDT order threads to new posts; these ADR 0104 tests build old threads, so they reopen them.
beforeAll(() => {
  bdtThreads.closed = false;
});
afterAll(() => {
  bdtThreads.closed = true;
});

beforeAll(async () => {
  [bela, babu, nadia, otto, rafi, admin, viewer] = await Promise.all([
    mk('Bela'), mk('Babu'), mk('Nadia'), mk('Otto'), mk('Rafi'), mk('Admin', { systemRole: 'SUPER_ADMIN' }), mk('Viewer', { systemRole: 'VIEWER' }),
  ]);
  const bdt = await dept('BDT');
  const salesLine = await unit('Sales line', 'SERVICE_LINE', await dept('SALES'));
  const teamA = await unit('Sales A', 'TEAM', salesLine);
  const teamB = await unit('Sales B', 'TEAM', salesLine);
  crafters = await unit('Crafters', 'TEAM', await unit('Ops line', 'SERVICE_LINE', await dept('OPERATION')));
  await prisma.membership.createMany({
    data: [
      { userId: bela.id, unitId: bdt },
      { userId: babu.id, unitId: bdt },
      { userId: nadia.id, unitId: teamA },
      { userId: otto.id, unitId: teamB },
      { userId: rafi.id, unitId: crafters, position: 'HEAD' },
    ],
  });
  invalidateOrgTree();
  const profile = async (name: string, salesTeamId: string | null) => (await prisma.profile.create({ data: { name: `${name}_${tag}`, salesTeamId }, select: { id: true } })).id;
  profA = await profile('bd_a', teamA);
  profB = await profile('bd_b', teamB);
  noTeam = await profile('bd_none', null);
  shifts.push(await holdProfile(prisma, nadia.id, profA));
  shifts.push(await holdProfile(prisma, otto.id, profB));
});

afterAll(async () => {
  const left = (await prisma.project.findMany({ where: { id: { in: made } }, select: { id: true } })).map((p) => p.id);
  const users = [bela, babu, nadia, otto, rafi, admin, viewer].map((u) => u.id);
  await prisma.ticket.deleteMany({ where: { projectId: { in: left } } });
  await prisma.notification.deleteMany({ where: { OR: [{ recipientId: { in: users } }, { projectId: { in: made } }] } });
  await prisma.project.updateMany({ where: { id: { in: left } }, data: { currentOrderId: null } });
  await prisma.issueEntry.deleteMany({ where: { createdById: { in: users } } });
  await prisma.workEvent.deleteMany({ where: { projectId: { in: left } } });
  await prisma.workItem.deleteMany({ where: { projectId: { in: left } } });
  await prisma.workProjectRead.deleteMany({ where: { userId: { in: users } } });
  await prisma.order.deleteMany({ where: { projectId: { in: left } } });
  await prisma.project.deleteMany({ where: { id: { in: left } } });
  await prisma.auditLog.deleteMany({ where: { OR: [{ actorId: { in: users } }, { entityId: { in: made } }] } });
  await dropHolds(prisma, users, shifts);
  await prisma.profile.deleteMany({ where: { id: { in: [profA, profB, noTeam] } } });
  await prisma.membership.deleteMany({ where: { userId: { in: users } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: users } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('Add order', () => {
  it('is for BDT and the Super Admin; the list has only profiles a Sales team works on', async () => {
    for (const u of [nadia, rafi, viewer]) {
      expect((await get(u, '/work/bdt/profiles')).status).toBe(403);
      expect((await post(u, '/work/bdt/orders', body('no'))).status).toBe(403);
    }
    const ids = (await get(bela, '/work/bdt/profiles')).body.data.map((p: U) => p.id);
    // BDT never sees the whole list: the filters have only the profiles of its orders, the form suggests what was typed.
    expect(ids).not.toContain(profA);
    const find = async (q: string) => (await get(bela, `/work/bdt/profiles?q=${encodeURIComponent(q)}`)).body.data.map((p: U) => p.id);
    expect(await find(`A_${tag}`)).toEqual([profA]);
    expect(await find(`bd_b_${tag}`)).toEqual([profB]);
    expect(await find(`bd_none_${tag}`)).toEqual([]);
    for (const q of ['', ' ', 'b']) expect(await find(q)).toEqual([]);
    expect((await find('bd_')).length).toBeLessThanOrEqual(10);
    expect((await get(admin, '/work/bdt/profiles')).body.data.map((p: U) => p.id)).toEqual(expect.arrayContaining([profA, profB]));
  });

  it('needs every field but the Order ID and the document link, and takes an Order ID once', async () => {
    for (const bad of [{ profileId: noTeam }, { clientName: ' ' }, { amount: 0 }, { amount: undefined }, { documentUrl: 'javascript:alert(1)' }]) {
      expect((await post(bela, '/work/bdt/orders', body('bad', bad))).status, JSON.stringify(bad)).toBe(400);
    }
    const { orderId } = await add(bela, 'one', { documentUrl: 'https://docs.example.com/brief' });
    expect(await prisma.order.findUnique({ where: { id: orderId }, select: { opsStage: true, kamStatus: true, valueCents: true, instructionUrl: true } })).toEqual({
      opsStage: 'IN_PROGRESS', kamStatus: 'WIP', valueCents: 12050n, instructionUrl: 'https://docs.example.com/brief',
    });
    const again = await post(babu, '/work/bdt/orders', body('one', { orderId: `bd-${tag}-ONE` }));
    expect([again.status, again.body.message]).toEqual([409, 'This Order ID is already added']);
  });
});

describe('Edit order', () => {
  const put = (as: U, id: string, b: object) => request(app).put(`/api/v1/work/bdt/orders/${id}`).set(auth(as.id)).send(b);

  it('an order starts without an Order ID; anyone in BDT fills it in later, and the log follows', async () => {
    const a = await add(bela, 'later', { orderId: '' });
    const b = await add(bela, 'later2', { orderId: undefined });
    expect(await prisma.order.findMany({ where: { id: { in: [a.orderId, b.orderId] } }, select: { orderNumber: true } })).toEqual([{ orderNumber: null }, { orderNumber: null }]);
    const form = await get(babu, `/work/bdt/orders/${a.orderId}`);
    expect(form.body.data).toEqual({ orderId: a.orderId, projectId: a.projectId, profile: { id: profA, name: `bd_a_${tag}` }, clientName: `Client later ${tag}`, orderNumber: null, amount: 120.5, deliveryDate: null, documentUrl: null });

    const saved = await put(babu, a.orderId, body('later', { clientName: `Fixed ${tag}`, amount: 99, deliveryDate: '2027-01-05', documentUrl: 'https://docs.example.com/new' }));
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body.data).toMatchObject({ orderNumber: `BD-${tag}-later`, clientName: `Fixed ${tag}`, amount: 99, deliveryDate: '2027-01-05', documentUrl: 'https://docs.example.com/new' });
    expect(await prisma.project.findUnique({ where: { id: a.projectId }, select: { clientUserId: true, totalValueCents: true } })).toEqual({ clientUserId: `Fixed ${tag}`, totalValueCents: 9900n });
    expect((await put(babu, b.orderId, body('later'))).status).toBe(409);

    const log = await get(admin, `/work/bdt/log?limit=100&q=${encodeURIComponent(`fixed ${tag}`)}`);
    expect(log.body.data.items).toMatchObject([{ orderId: a.orderId, orderNumber: `BD-${tag}-later`, client: `Fixed ${tag}`, addedBy: 'Bela', state: 'WIP' }]);
    expect(log.body.meta.total).toBe(1);
    const line = await prisma.auditLog.findFirstOrThrow({ where: { entityId: a.orderId, action: 'UPDATE' }, select: { actorId: true, changes: true } });
    expect(line).toMatchObject({ actorId: babu.id, changes: { orderNumber: [null, `BD-${tag}-later`], valueCents: ['12050', '9900'] } });
  });

  it('the delivery date is optional, a real day, and both sides see it', async () => {
    const o = await add(bela, 'due', { deliveryDate: '2027-02-28' });
    for (const u of [bela, nadia]) expect((await get(u, `/flow/projects/${o.projectId}`)).body.data.dueAt).toBe('2027-02-28T17:59:00.000Z');
    for (const bad of ['2027-02-30', '28 Feb', '2027-02-28T10:00']) expect((await put(bela, o.orderId, body('due', { deliveryDate: bad }))).status, bad).toBe(400);
    expect((await put(bela, o.orderId, body('due', { deliveryDate: '' }))).body.data.deliveryDate).toBeNull();
    expect((await get(bela, `/flow/projects/${o.projectId}`)).body.data.dueAt).toBeNull();
  });

  it('another profile moves the order to its Sales team', async () => {
    const o = await add(bela, 'move');
    expect((await put(bela, o.orderId, body('move', { profileId: noTeam }))).status).toBe(400);
    expect((await put(bela, o.orderId, body('move', { profileId: profB }))).status).toBe(200);
    expect((await get(otto, `/work/projects/${o.projectId}`)).status).toBe(200);
    expect([403, 404]).toContain((await get(nadia, `/work/projects/${o.projectId}`)).status);
  });

  it('is not for Sales, Operation or a Viewer, nor for an order of the sheet', async () => {
    const o = await add(bela, 'closed');
    for (const u of [nadia, rafi, viewer]) {
      expect((await put(u, o.orderId, body('closed', { amount: 1 }))).status).toBe(403);
      expect((await get(u, `/work/bdt/orders/${o.orderId}`)).status).toBe(403);
    }
    expect((await put(bela, o.orderId, body('closed', { amount: 0 }))).status).toBe(400);
    expect((await put(bela, randomUUID(), body('closed'))).status).toBe(404);
  });
});

describe('who sees a BDT order', () => {
  it('Sales sees the client, the profile and the amount, not the Order ID', async () => {
    const o = await add(bela, 'hid');
    const page = async (u: U) => (await get(u, `/flow/projects/${o.projectId}`)).body.data;
    expect(await page(nadia)).toMatchObject({ orderNumber: null, bdt: true, profile: `bd_a_${tag}`, valueCents: '12050', can: { editBdt: false } });
    for (const u of [bela, admin]) expect(await page(u)).toMatchObject({ orderNumber: `BD-${tag}-hid`, can: { editBdt: true } });
    const row = async (u: U) => (await get(u, `/work/messages?tab=all&bdt=1&q=${encodeURIComponent(`Client hid ${tag}`)}`)).body.data[0];
    expect(await row(nadia)).toMatchObject({ orderNumber: null, profile: `bd_a_${tag}` });
    expect(await row(bela)).toMatchObject({ orderNumber: `BD-${tag}-hid` });
    const note = await prisma.notification.findFirstOrThrow({ where: { projectId: o.projectId, recipientId: nadia.id }, select: { payload: true } });
    expect(JSON.stringify(note.payload)).not.toContain(`BD-${tag}-hid`);
  });


  it('everyone in BDT, the Super Admin and the Sales person on its profile; no other Sales, no Operation', async () => {
    const { projectId } = await add(bela, 'seen');
    for (const u of [bela, babu, nadia, admin]) {
      expect((await get(u, `/work/projects/${projectId}`)).status, u.id).toBe(200);
      expect(await has(u, 'tab=all&limit=100&bdt=1', projectId)).toBe(true);
    }
    for (const u of [otto, rafi]) {
      expect([403, 404]).toContain((await get(u, `/work/projects/${projectId}`)).status);
      expect(await has(u, 'tab=all&limit=100', projectId)).toBe(false);
      expect((await say(u, projectId, 'x')).status).toBeGreaterThanOrEqual(400);
    }
  });

  it('BDT sees no other order, and the list filters by profile, client and Order ID', async () => {
    const a = await add(bela, 'fa');
    const b = await add(babu, 'fb', { profileId: profB });
    expect(await has(bela, `tab=all&limit=100&profileId=${profB}`, b.projectId)).toBe(true);
    expect(await has(bela, `tab=all&limit=100&profileId=${profB}`, a.projectId)).toBe(false);
    expect(await has(bela, `tab=all&q=${encodeURIComponent(`Client fa ${tag}`)}`, a.projectId)).toBe(true);
    expect(await has(bela, `tab=all&q=BD-${tag}-fb`, b.projectId)).toBe(true);
    expect(await has(bela, `tab=all&q=BD-${tag}-fb`, a.projectId)).toBe(false);
  });
});

describe('the Orders page of BDT', () => {
  it('filters by order date and profile, and searches by Order ID and client name', async () => {
    const a = await add(bela, 'oa');
    const b = await add(babu, 'ob', { profileId: profB });
    await prisma.order.update({ where: { id: a.orderId }, data: { startDate: new Date('2026-03-05') } });
    const list = async (query: string) => {
      const res = await get(bela, `/flow/orders?limit=30&${query}`);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const ids = res.body.data.map((r: { orderId: string }) => r.orderId) as string[];
      return { a: ids.includes(a.orderId), b: ids.includes(b.orderId), rows: res.body.data as { orderId: string; orderDate: string; profile: string }[], tabs: res.body.meta.tabs };
    };
    const day = new Date(Date.now() + 6 * 3_600_000).toISOString().slice(0, 10);
    const all = await list('tab=open');
    expect([all.a, all.b]).toEqual([true, true]);
    expect(all.rows[0].orderId).toBe(b.orderId);
    expect(all.rows.find((r) => r.orderId === b.orderId)?.orderDate).toBe(day);
    expect(await list('from=2026-03-05&to=2026-03-05')).toMatchObject({ a: true, b: false });
    expect(await list('from=2026-03-06')).toMatchObject({ a: false, b: true });
    expect(await list('to=2026-03-04')).toMatchObject({ a: false, b: false });
    expect(await list(`profileId=${profB}`)).toMatchObject({ a: false, b: true, tabs: { open: 3, delivered: 0 } });
    expect(await list(`q=bd-${tag}-oa`)).toMatchObject({ a: true, b: false });
    expect(await list(`q=${encodeURIComponent(`client ob ${tag}`)}`)).toMatchObject({ a: false, b: true });
    // The filters never show an order the person may not see.
    expect((await get(rafi, `/flow/orders?tab=all&profileId=${profB}`)).body.data).toEqual([]);

    // The Super Admin's log has the same filters, by the day the order was added.
    const log = async (query: string) => {
      const res = await get(admin, `/work/bdt/log?limit=100&${query}`);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return (res.body.data.items as { orderNumber: string }[]).map((r) => r.orderNumber).filter((n) => [`BD-${tag}-oa`, `BD-${tag}-ob`].includes(n)).sort();
    };
    const [A, B] = [`BD-${tag}-oa`, `BD-${tag}-ob`];
    expect(await log(`q=bd-${tag}-O`)).toEqual([A, B]);
    expect(await log(`q=${encodeURIComponent(`CLIENT OB ${tag}`)}`)).toEqual([B]);
    expect(await log(`profileId=${profA}`)).toEqual([A]);
    expect(await log(`profileId=${profB}&q=babu`)).toEqual([B]);
    expect(await log(`from=${day}&to=${day}&profileId=${profB}`)).toEqual([B]);
    expect(await log(`to=2026-03-05&q=${tag}`)).toEqual([]);
  });
});

describe('the conversation', () => {
  let p: { projectId: string; orderId: string };
  it('BDT sends only an update or a Delivery; no issue, no meeting, no quick reply', async () => {
    p = await add(bela, 'talk');
    expect((await say(babu, p.projectId, 'First part is ready')).status).toBeLessThan(300);
    expect((await say(babu, p.projectId, 'draft', { updateType: 'DRAFT', orderId: p.orderId })).status).toBe(400);
    expect((await say(nadia, p.projectId, 'Client says hello', { kind: 'CLIENT_MESSAGE' })).status).toBeLessThan(300);
    const shot = { key: `ISSUE_ATTACHMENT/${nadia.id}/${randomUUID()}-a.png`, name: 'a.png', contentType: 'image/png', size: 10 };
    expect((await post(nadia, `/work/projects/${p.projectId}/issues`, { reason: 'CLIENT_UNHAPPY', attachments: [shot] })).status).toBe(400);
    expect((await get(bela, '/work/bdt/log')).status).toBe(403);
  });

  it('a Delivery goes to Sales without QC; Sent with proof ends the order, and it leaves Messages', async () => {
    const d = await say(bela, p.projectId, 'All done', { updateType: 'DELIVERY', orderId: p.orderId });
    expect(d.status, JSON.stringify(d.body)).toBeLessThan(300);
    const at = () => prisma.order.findUniqueOrThrow({ where: { id: p.orderId }, select: { opsStage: true, kamStatus: true } });
    expect((await at()).opsStage).toBe('DELIVERY_REQUESTED');
    expect((await post(nadia, `/work/projects/${p.projectId}/turn`, { action: 'SENT_TO_CLIENT' })).status).toBe(400);
    const sent = await post(nadia, `/work/projects/${p.projectId}/turn`, { action: 'SENT_TO_CLIENT', proof: proofOf(nadia) });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    expect(await at()).toEqual({ opsStage: 'DELIVERED', kamStatus: 'DELIVERED' });
    // Even for someone who never opened it: no row, no unread. Nobody writes in it any more; it stays readable.
    for (const u of [bela, babu, nadia]) {
      for (const q of ['tab=all&limit=100&bdt=1', 'tab=all&limit=100', 'tab=unread&limit=100']) expect(await has(u, q, p.projectId), q).toBe(false);
      const view = await get(u, `/work/projects/${p.projectId}`);
      expect([view.status, view.body.data.archived]).toEqual([200, true]);
      expect((await say(u, p.projectId, 'One more thing', u === nadia ? { kind: 'CLIENT_MESSAGE' } : {})).status).toBe(409);
    }
  });

  it('30 days after delivery the whole order goes, with its files; the log keeps who added it', async () => {
    const running = await add(bela, 'running');
    const only = { projectIds: made };
    const gone: string[] = [];
    const remove = async (key: string) => void gone.push(key);
    expect((await deliveredBdtDue(new Date(Date.now() + 29 * DAY), made)).map((x) => x.id)).toEqual([]);
    const later = new Date(Date.now() + 31 * DAY);
    expect((await deliveredBdtDue(later, made)).map((x) => x.id)).toEqual([p.projectId]);
    // A file that cannot be deleted keeps the order for the next night.
    vi.spyOn(console, 'error').mockImplementationOnce(() => undefined);
    expect(await removeDeliveredBdt(later, { ...only, remove: async () => Promise.reject(new Error('storage down')) })).toEqual({ removed: 0, failed: 1 });
    expect(await prisma.project.count({ where: { id: p.projectId } })).toBe(1);
    expect(await removeDeliveredBdt(later, { ...only, remove })).toEqual({ removed: 1, failed: 0 });
    expect(gone.some((k) => k.startsWith(`SENT_PROOF/${nadia.id}/`))).toBe(true);
    expect(await prisma.project.count({ where: { id: p.projectId } })).toBe(0);
    expect(await prisma.workItem.count({ where: { projectId: p.projectId } })).toBe(0);
    expect(await prisma.notification.count({ where: { projectId: p.projectId } })).toBe(0);
    expect(await prisma.project.count({ where: { id: running.projectId } })).toBe(1);
    const log = await get(admin, '/work/bdt/log?limit=100');
    const row = (n: string) => log.body.data.items.find((r: { orderNumber: string }) => r.orderNumber === `BD-${tag}-${n}`);
    expect(row('talk')).toMatchObject({ client: `Client talk ${tag}`, profile: `bd_a_${tag}`, addedBy: 'Bela', state: 'REMOVED' });
    expect(row('running')).toMatchObject({ state: 'WIP', projectId: running.projectId });
    // The same Order ID can be added again.
    expect((await add(bela, 'talk')).projectId).not.toBe(p.projectId);
  });
});

describe('a Delivery after an update that was marked Sent', () => {
  it('still waits to be sent: the older mark is not its mark', async () => {
    const o = await add(bela, 'twice');
    const row = async () => (await get(nadia, `/flow/projects/${o.projectId}`)).body.data as { status: string; sent: boolean };
    expect((await say(bela, o.projectId, 'First design')).status).toBeLessThan(300);
    expect((await post(nadia, `/work/projects/${o.projectId}/turn`, { action: 'SENT_TO_CLIENT', proof: proofOf(nadia) })).status).toBe(200);
    expect((await say(bela, o.projectId, 'All done', { updateType: 'DELIVERY', orderId: o.orderId })).status).toBeLessThan(300);
    expect(await row()).toMatchObject({ status: 'readyToSend', sent: false });
    expect((await post(nadia, `/work/projects/${o.projectId}/turn`, { action: 'SENT_TO_CLIENT', proof: proofOf(nadia) })).status).toBe(200);
    expect(await row()).toMatchObject({ status: 'delivered' });
  });
});

describe('a wrong order', () => {
  it('is deleted by the Super Admin only, with its messages and files; the log says Deleted', async () => {
    const wrong = await add(bela, 'wrong');
    const other = await add(bela, 'right');
    expect((await say(nadia, wrong.projectId, 'Which client is this?', { kind: 'CLIENT_MESSAGE' })).status).toBeLessThan(300);
    const item = await prisma.workItem.findFirstOrThrow({ where: { projectId: wrong.projectId }, select: { id: true } });
    const key = `WORK_ATTACHMENT/${nadia.id}/${randomUUID()}-w.png`;
    await prisma.workItemAttachment.create({ data: { itemId: item.id, key, name: 'w.png', contentType: 'image/png', size: 5 } });
    const del = (as: U, id: string) => request(app).delete(`/api/v1/work/bdt/orders/${id}`).set(auth(as.id));
    for (const u of [bela, babu, nadia, rafi, viewer]) expect((await del(u, wrong.orderId)).status).toBe(403);
    expect((await request(app).delete(`/api/v1/work/bdt/orders/${wrong.orderId}`)).status).toBe(401);
    expect((await del(admin, 'x')).status).toBe(400);

    // A file that cannot be deleted keeps the order.
    deleteObject.mockRejectedValueOnce(new Error('storage down'));
    expect((await del(admin, wrong.orderId)).status).toBe(500);
    expect(await prisma.project.count({ where: { id: wrong.projectId } })).toBe(1);

    expect((await del(admin, wrong.orderId)).status).toBe(200);
    expect(gone).toEqual([key]);
    expect(await prisma.project.count({ where: { id: wrong.projectId } })).toBe(0);
    expect(await prisma.workItem.count({ where: { projectId: wrong.projectId } })).toBe(0);
    expect(await prisma.notification.count({ where: { projectId: wrong.projectId } })).toBe(0);
    expect(await prisma.project.count({ where: { id: other.projectId } })).toBe(1);
    expect((await del(admin, wrong.orderId)).status).toBe(404);
    const log = await get(admin, `/work/bdt/log?limit=100&q=BD-${tag}-wrong`);
    expect(log.body.data.items).toMatchObject([{ orderId: wrong.orderId, projectId: null, addedBy: 'Bela', state: 'DELETED' }]);
    expect((await add(bela, 'wrong')).orderId).not.toBe(wrong.orderId);
  });

  it('never touches an order that BDT did not add', async () => {
    const p = await prisma.project.create({
      data: { name: `Sheet ${tag}`, clientUserId: `sheet ${tag}`, profileName: `bd_a_${tag}`, profileId: profA, teamId: crafters, status: 'WIP', rowHash: 'h', lastSyncedAt: new Date(), orders: { create: { orderKey: `S-${tag}`, orderNumber: `S-${tag}`, kamStatus: 'WIP', opsStage: 'IN_PROGRESS' } } },
      select: { id: true, orders: { select: { id: true } } },
    });
    made.push(p.id);
    expect((await request(app).delete(`/api/v1/work/bdt/orders/${p.orders[0].id}`).set(auth(admin.id))).status).toBe(404);
    expect(await prisma.project.count({ where: { id: p.id } })).toBe(1);
  });
});

describe('old screenshots and PDFs', () => {
  it('go after 30 days on BDT orders and 60 on the others; Word files stay; a download says so', async () => {
    const bdt = await add(bela, 'files');
    const ops = await prisma.project.create({
      data: { name: `Ops ${tag}`, clientUserId: `ops ${tag}`, profileName: `bd_a_${tag}`, profileId: profA, teamId: crafters, status: 'WIP', rowHash: 'h', lastSyncedAt: new Date() },
      select: { id: true },
    });
    made.push(ops.id);
    const file = async (projectId: string, name: string, contentType: string) => {
      const item = await prisma.workItem.create({ data: { projectId, kind: 'WORK_UPDATE', fromSide: 'SALES', body: name, status: 'NEW', createdById: nadia.id }, select: { id: true } });
      const key = `WORK_ATTACHMENT/${nadia.id}/${randomUUID()}-${name}`;
      await prisma.workItemAttachment.create({ data: { itemId: item.id, key, name, contentType, size: 5 } });
      return key;
    };
    const line = await prisma.orgUnit.findUniqueOrThrow({ where: { id: crafters }, select: { parentId: true } });
    const issue = await prisma.issueEntry.create({
      data: { orderNumber: `BD-${tag}`, projectId: ops.id, clientName: 'c', profileName: 'p', serviceLineId: line.parentId!, summary: 's', reason: 'CLIENT_UNHAPPY', createdById: nadia.id },
      select: { id: true },
    });
    const issueKey = `ISSUE_ATTACHMENT/${nadia.id}/${randomUUID()}-i.pdf`;
    await prisma.issueAttachment.create({ data: { issueId: issue.id, key: issueKey, name: 'i.pdf', contentType: 'application/pdf', size: 5, uploadedById: nadia.id } });
    const bdtKey = await file(bdt.projectId, 'b.png', 'image/png');
    const opsKey = await file(ops.id, 'o.png', 'image/png');
    await file(ops.id, 'brief.docx', 'application/msword');
    const only = [bdt.projectId, ops.id];
    const due = async (days: number) => (await filesDue(new Date(Date.now() + days * DAY), only)).map((f) => f.key).sort();
    expect(await due(29)).toEqual([]);
    // The file of a running issue stays with it; a cancelled issue keeps its line, not its file.
    expect(await due(31)).toEqual([bdtKey]);
    expect(await due(61)).toEqual([bdtKey, opsKey].sort());
    await prisma.issueEntry.update({ where: { id: issue.id }, data: { status: 'CANCELLED', statusChangedAt: new Date() } });
    expect(await due(31)).toEqual([bdtKey, issueKey].sort());
    const gone: string[] = [];
    expect(await removeOldFiles(new Date(Date.now() + 61 * DAY), { projectIds: only, remove: async (k) => void gone.push(k) })).toEqual({ removed: 3, failed: 0 });
    expect(await due(61)).toEqual([]);
    expect((await get(nadia, `/files/download-url?key=${encodeURIComponent(opsKey)}`)).status).toBe(410);
    expect((await get(nadia, `/files/download-url?key=${encodeURIComponent(issueKey)}`)).status).toBe(410);
  });
});
