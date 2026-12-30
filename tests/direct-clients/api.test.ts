import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  sent: [] as { users: string[]; event: any }[],
  queued: [] as { name: string; data: any }[],
  sends: [] as string[],
  objects: new Map<string, { size: number; contentType: string }>(),
}));
vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => ({
  personalChannel: (id: string) => `personal:${id}`,
  broadcast: async (users: string[], event: unknown) => {
    state.sent.push({ users, event });
  },
  broadcastStrict: async (users: string[], event: unknown) => {
    state.sent.push({ users, event });
  },
  disconnect: async () => undefined,
  onlineUsers: async () => [],
}));
vi.mock('../../src/lib/jobQueue', () => ({
  enqueueJob: async () => true,
  enqueueWithData: async (name: string, data: unknown) => {
    state.queued.push({ name, data });
  },
}));
vi.mock('../../src/lib/storage', () => ({
  UPLOAD_URL_TTL_SECONDS: 300,
  DOWNLOAD_URL_TTL_SECONDS: 600,
  presignUpload: async (key: string) => `https://upload.test/${key}`,
  presignDownload: async (key: string) => `https://files.test/${key}`,
  headObject: async (key: string) => state.objects.get(key) ?? null,
  copyObject: async () => undefined,
  putObject: async () => undefined,
  deleteObject: async () => undefined,
  getObjectBytes: async () => null,
}));
vi.mock('../../src/modules/WhatsApp/wa.outbound', () => ({
  enqueueDcSend: async (id: bigint) => {
    state.sends.push(id.toString());
  },
}));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';
import { bumpUnreadForIn, publishDcMessage } from '../../src/modules/DirectClient/dc.events';
import { dcResyncUser } from '../../src/modules/DirectClient/dc.resync';

const tag = randomUUID().slice(0, 8);
const base = '/api/v1/direct-clients';
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
const key = () => randomUUID().replace(/-/g, '').slice(0, 20);
const bdNumber = () => `017${String(Math.floor(10_000_000 + Math.random() * 89_999_999))}`;

type U = { id: string };
const userIds: string[] = [];
const units: string[] = [];
const clientIds: string[] = [];
const templateIds: string[] = [];

const mk = async (name: string, over: Record<string, unknown> = {}): Promise<U> => {
  const u = await prisma.user.create({
    data: { employeeId: `DC-${tag}-${name}`, fullName: `${name} ${tag}`, email: `dc-${tag}-${name.toLowerCase().replace(/\s+/g, '')}@example.test`, accountStatus: 'ACTIVE', ...over },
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
const post = (as: U, path: string, body: object = {}) => request(app).post(`${base}${path}`).set(auth(as.id)).send(body);
const put = (as: U, path: string, body: object) => request(app).put(`${base}${path}`).set(auth(as.id)).send(body);

let sa: U, om: U, omB: U, omDeputy: U, tl: U, tl2: U, m1: U, m2: U, helper: U, sl: U, sd: U, sm: U, sl2: U;
let lineA: string, teamA1: string, teamA2: string, teamB1: string, salesT1: string, salesT2: string;

const NAME = `Farhana Akter ${tag}`;
let mainNumber = '';
let mainId = '';

const activeMembers = async (clientId: string) =>
  (await prisma.dcMember.findMany({ where: { clientId, leftAt: null }, select: { userId: true } })).map((m) => m.userId).sort();

const inbound = async (clientId: string, body: string) => {
  const id = await prisma.$transaction(async (tx) => {
    const m = await tx.dcMessage.create({ data: { clientId, direction: 'IN', kind: 'TEXT', body }, select: { id: true } });
    await bumpUnreadForIn(tx, clientId, m.id);
    return m.id;
  });
  await publishDcMessage(prisma, clientId, id);
  return id;
};

const people = (over: Partial<Record<string, unknown>> = {}) => ({
  opsManagerId: om.id,
  teamId: teamA1,
  salesTeamId: salesT1,
  opsMemberIds: [],
  otherTeamIds: [],
  salesMemberIds: [],
  ...over,
});

beforeAll(async () => {
  [sa, om, omB, omDeputy, tl, tl2, m1, m2, helper, sl, sd, sm, sl2] = await Promise.all([
    mk('Nasrin Admin', { systemRole: 'SUPER_ADMIN' }),
    mk('Opu Rahman'),
    mk('Kamal Hossain'),
    mk('Rina Deputy'),
    mk('Tanvir Ahmed'),
    mk('Sadia Islam'),
    mk('Raju Mia'),
    mk('Sumon Das'),
    mk('Helal Uddin'),
    mk('Lina Begum'),
    mk('Shakil Khan'),
    mk('Mitu Akter'),
    mk('Jahid Hasan'),
  ]);
  const ops = await dept('OPERATION');
  lineA = await unit('DC Web line', 'SERVICE_LINE', ops);
  const lineB = await unit('DC App line', 'SERVICE_LINE', ops);
  teamA1 = await unit('DC Code Crafters', 'TEAM', lineA);
  teamA2 = await unit('DC Pixel Works', 'TEAM', lineA);
  teamB1 = await unit('DC Mobile', 'TEAM', lineB);
  const sales = await dept('SALES');
  salesT1 = await unit('DC Falcon', 'TEAM', sales);
  salesT2 = await unit('DC Eagle', 'TEAM', sales);
  await prisma.membership.createMany({
    data: [
      { userId: om.id, unitId: lineA, position: 'HEAD' },
      { userId: omB.id, unitId: lineB, position: 'HEAD' },
      { userId: omDeputy.id, unitId: lineA, position: 'DEPUTY' },
      { userId: tl.id, unitId: teamA1, position: 'HEAD' },
      { userId: tl2.id, unitId: teamA2, position: 'HEAD' },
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
  const t = await prisma.waTemplate.create({
    data: { metaId: `m-${tag}`, name: `welcome_${tag}`, language: 'en', category: 'UTILITY', status: 'APPROVED', body: 'Hello {{1}}, thanks for writing to us.', variables: ['name'], syncedAt: new Date() },
    select: { id: true },
  });
  templateIds.push(t.id);
});

beforeEach(() => {
  state.sent.length = 0;
  state.queued.length = 0;
  state.sends.length = 0;
});

afterAll(async () => {
  const clients = await prisma.directClient.findMany({ where: { OR: [{ id: { in: clientIds } }, { createdById: { in: userIds } }] }, select: { id: true } });
  const ids = clients.map((c) => c.id);
  await prisma.dcAuditLog.deleteMany({ where: { OR: [{ clientId: { in: ids } }, { actorId: { in: userIds } }] } });
  await prisma.directClient.deleteMany({ where: { id: { in: ids } } });
  await prisma.dcAccess.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.dcSettings.deleteMany({ where: { updatedById: { in: userIds } } });
  await prisma.waTemplate.deleteMany({ where: { id: { in: templateIds } } });
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('me and menu', () => {
  it('gives each role its menu', async () => {
    const s = (await get(sl, '/me')).body.data;
    expect(s.roles).toContain('SALES_LEADER');
    expect(s.access).toEqual({ useChats: true, manageClients: true, automation: false });
    expect(s.nav).toMatchObject({ chats: true, clients: true, access: false, topLevelTab: false });
    const m = (await get(m1, '/me')).body.data;
    expect(m.nav).toMatchObject({ chats: true, clients: false, topLevelTab: true });
    const member = (await get(sm, '/me')).body.data;
    expect(member.access).toEqual({ useChats: false, manageClients: false, automation: false });
    expect((await get(sm, '/')).status).toBe(403);
    expect((await get(m1, '/')).status).toBe(403);
    expect((await get(sa, '/me')).body.data.nav).toMatchObject({ access: true, settings: true, automation: true });
  });
});

describe('check number and add client', () => {
  it('adds a client, routes it and brings the right people in', async () => {
    mainNumber = bdNumber();
    const res = await post(sl, '/', {
      name: NAME,
      country: 'BD',
      number: mainNumber,
      projectName: `Website redesign ${tag}`,
      opsManagerId: om.id,
      teamId: teamA1,
      firstMessage: { skip: true },
    });
    expect(res.status).toBe(201);
    mainId = res.body.data.id;
    clientIds.push(mainId);
    expect(res.body.data).toMatchObject({ name: NAME, status: 'ACTIVE', salesTeam: { id: salesT1 }, team: { id: teamA1 }, opsManager: { id: om.id } });
    expect(await activeMembers(mainId)).toEqual([om.id, tl.id, sl.id, sd.id].sort());
    const notes = await prisma.notification.findMany({ where: { recipientId: { in: userIds }, type: { startsWith: 'dc.' } }, select: { recipientId: true, type: true, payload: true } });
    const of = (u: U) => notes.filter((n) => n.recipientId === u.id);
    expect(of(om).map((n) => n.type)).toEqual(['dc.client_routed']);
    expect(of(tl).map((n) => n.type)).toEqual(['dc.team_set']);
    expect(of(sd).map((n) => n.type)).toEqual(['dc.added_to_chat']);
    expect(of(sl)).toHaveLength(0);
    expect((of(om)[0].payload as any).clientName).toBe(NAME);
    expect(of(tl)[0].payload as any).toMatchObject({ clientId: mainId, projectName: `Website redesign ${tag}` });
    expect((of(tl)[0].payload as any).clientName).toBeUndefined();
    const audit = await prisma.dcAuditLog.findMany({ where: { clientId: mainId }, select: { action: true } });
    expect(audit.map((a) => a.action).sort()).toEqual(['CLIENT_ADDED', 'ROUTING_CHANGED']);
  });

  it('reports a duplicate number with its label and refuses a second client on it', async () => {
    const check = await post(sl, '/check-number', { country: 'BD', number: mainNumber });
    expect(check.body.data).toMatchObject({ valid: false, duplicate: { clientId: mainId, label: NAME } });
    const dup = await post(sl, '/', { name: 'Another', number: mainNumber, projectName: 'Shop', firstMessage: { skip: true } });
    expect(dup.status).toBe(409);
    expect(dup.body.message).toContain(NAME);
    const bad = await post(sl, '/', { name: 'Another', number: '123', projectName: 'Shop', firstMessage: { skip: true } });
    expect(bad.status).toBe(422);
    expect((await post(tl, '/check-number', { country: 'BD', number: mainNumber })).status).toBe(403);
    expect((await post(om, '/', { name: 'X', number: bdNumber(), projectName: 'Y', firstMessage: { skip: true } })).status).toBe(403);
  });

  it('sets optional fields later and people join then', async () => {
    const res = await post(sl, '/', { name: `Imran Chowdhury ${tag}`, number: bdNumber(), projectName: `Logo pack ${tag}`, firstMessage: { skip: true } });
    expect(res.status).toBe(201);
    const id = res.body.data.id;
    clientIds.push(id);
    expect(res.body.data.badge).toBe('NEEDS_OPS_MANAGER');
    expect(await activeMembers(id)).toEqual([sl.id, sd.id].sort());
    const saved = await put(sa, `/${id}/people`, people());
    expect(saved.status).toBe(200);
    expect(await activeMembers(id)).toEqual([om.id, tl.id, sl.id, sd.id].sort());
  });
});

describe('visibility', () => {
  it('hides the name and number from hidden roles in every response', async () => {
    const d = await get(tl, `/${mainId}`);
    expect(d.status).toBe(200);
    expect(d.body.data).toMatchObject({ name: null, whatsappNumber: null, maskedNumber: null, clientLabel: 'Client' });
    const digits = mainNumber.slice(1);
    for (const path of [`/${mainId}`, `/${mainId}/chat`, '/chats', `/${mainId}/people`]) {
      const text = JSON.stringify((await get(tl, path)).body);
      expect(text).not.toContain(NAME);
      expect(text).not.toContain(digits);
    }
    expect((await get(om, `/${mainId}`)).body.data.name).toBe(NAME);
    expect((await get(sm, `/${mainId}`)).status).toBe(404);
  });

  it('the Super Admin sees every client with its name', async () => {
    const all = await get(sa, `/?limit=100&search=${tag}`);
    expect(all.body.data.map((c: any) => c.id)).toEqual(expect.arrayContaining(clientIds));
    expect(all.body.data.find((c: any) => c.id === mainId).name).toBe(NAME);
  });

  it('realtime payloads are built per viewer and unread counts move', async () => {
    await inbound(mainId, 'Hi, is the homepage ready?');
    const toTl = state.sent.filter((s) => s.users.includes(tl.id) && s.event.type === 'dc.message');
    const toOm = state.sent.filter((s) => s.users.includes(om.id) && s.event.type === 'dc.message');
    expect(toTl).toHaveLength(1);
    expect(JSON.stringify(toTl[0].event)).not.toContain(NAME);
    expect(toTl[0].event.message.author).toBe('Client');
    expect(toTl[0].event.chat).toMatchObject({ unread: 1, waiting: true, title: `Website redesign ${tag}` });
    expect(toOm[0].event.message.author).toBe(NAME);
    expect(state.sent.find((s) => s.users.includes(tl.id) && s.event.type === 'dc.unread')?.event.count).toBe(1);
    expect((await get(tl, '/unread')).body.data.count).toBe(1);
    const waiting = await get(tl, '/chats?filter=waiting');
    expect(waiting.body.data.items.map((i: any) => i.clientId)).toContain(mainId);
    const unread = await get(tl, '/chats?filter=unread');
    expect(unread.body.data.items.map((i: any) => i.clientId)).toEqual([mainId]);
    expect(unread.body.data.total).toBe(1);
    // With Archived the unread filter looks only at archived chats; the search still applies.
    expect((await get(tl, '/chats?filter=unread&archived=true')).body.data.items).toEqual([]);
    expect((await get(tl, `/chats?filter=unread&search=nothing-${tag}`)).body.data).toMatchObject({ items: [], total: 0 });
    expect((await get(tl, '/chats?filter=all')).body.data.total).toBeUndefined();
    const msgs = await get(tl, `/${mainId}/messages`);
    const last = msgs.body.data.items[msgs.body.data.items.length - 1];
    const read = await post(tl, `/${mainId}/read`, { messageId: last.id });
    expect(read.body.data.unread).toBe(0);
    expect((await get(tl, '/me')).body.data.unread).toBe(0);
  });
});

describe('sending', () => {
  it('queues a reply inside the window, once per clientKey, and our message raises no unread', async () => {
    const k = key();
    const a = await post(tl, `/${mainId}/messages`, { clientKey: k, body: 'Yes, sharing it today.' });
    expect(a.status).toBe(201);
    expect(a.body.data).toMatchObject({ direction: 'OUT', sendStatus: 'QUEUED', mine: true, kind: 'TEXT' });
    expect(a.body.data.author).toContain('Tanvir Ahmed');
    expect(state.sends).toEqual([a.body.data.id]);
    const b = await post(tl, `/${mainId}/messages`, { clientKey: k, body: 'Yes, sharing it today.' });
    expect(b.status).toBe(200);
    expect(b.body.data.id).toBe(a.body.data.id);
    expect((await get(om, '/unread')).body.data.count).toBe(1);
    expect((await post(tl, `/${mainId}/messages`, { clientKey: key(), body: 'x'.repeat(4097) })).status).toBe(400);
  });

  it('retries a failed message on the same row', async () => {
    const a = await post(om, `/${mainId}/messages`, { clientKey: key(), body: 'Following up.' });
    await prisma.dcMessage.update({ where: { id: BigInt(a.body.data.id) }, data: { sendStatus: 'FAILED', failReason: 'Network' } });
    state.sends.length = 0;
    const r = await post(om, `/messages/${a.body.data.id}/retry`);
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ id: a.body.data.id, sendStatus: 'QUEUED', failReason: null });
    expect(state.sends).toEqual([a.body.data.id]);
    expect(state.sent.some((s) => s.event.type === 'dc.status' && s.event.messageId === a.body.data.id)).toBe(true);
    expect((await post(om, `/messages/${a.body.data.id}/retry`)).status).toBe(409);
  });

  it('refuses free text when the window is closed and takes a template; stops templates when opted out', async () => {
    await prisma.directClient.update({ where: { id: mainId }, data: { lastClientMessageAt: new Date(Date.now() - 25 * 3600_000) } });
    const closed = await post(tl, `/${mainId}/messages`, { clientKey: key(), body: 'Hello?' });
    expect(closed.status).toBe(409);
    const tpl = await post(tl, `/${mainId}/messages/template`, { clientKey: key(), templateId: templateIds[0], variables: { name: 'Farhana' } });
    expect(tpl.status).toBe(201);
    expect(tpl.body.data).toMatchObject({ kind: 'TEMPLATE', body: 'Hello Client, thanks for writing to us.', templateName: `welcome_${tag}` });
    // ADR 0140 §4: an empty {{name}} is filled by the server from the client, so a Team Leader never types it.
    const filled = await post(tl, `/${mainId}/messages/template`, { clientKey: key(), templateId: templateIds[0], variables: {} });
    expect(filled.status).toBe(201);
    expect(filled.body.data.body).toBe('Hello Client, thanks for writing to us.');
    await prisma.directClient.update({ where: { id: mainId }, data: { optedOut: true } });
    expect((await post(tl, `/${mainId}/messages/template`, { clientKey: key(), templateId: templateIds[0], variables: { name: 'F' } })).status).toBe(409);
    await prisma.directClient.update({ where: { id: mainId }, data: { optedOut: false, lastClientMessageAt: new Date() } });
  });

  it('presigns only files WhatsApp takes and attaches own uploads', async () => {
    expect((await post(tl, `/${mainId}/attachments/presign`, { fileName: 'a.exe', mimeType: 'application/x-msdownload', size: 10 })).status).toBe(422);
    const big = await post(tl, `/${mainId}/attachments/presign`, { fileName: 'p.png', mimeType: 'image/png', size: 6 * 1024 * 1024 });
    expect(big.status).toBe(422);
    expect(big.body.message).toContain('5 MB');
    const ok = await post(tl, `/${mainId}/attachments/presign`, { fileName: 'home page.png', mimeType: 'image/png', size: 1000 });
    expect(ok.status).toBe(200);
    state.objects.set(ok.body.data.key, { size: 1000, contentType: 'image/png' });
    const sent = await post(tl, `/${mainId}/messages`, { clientKey: key(), attachments: [{ key: ok.body.data.key, fileName: 'home page.png', mimeType: 'image/png', size: 1000 }] });
    expect(sent.status).toBe(201);
    expect(sent.body.data.kind).toBe('FILE');
    expect(sent.body.data.attachments[0]).toMatchObject({ fileName: 'home page.png', state: 'READY' });
    expect(sent.body.data.attachments[0].url).toContain('https://files.test/');
    const stolen = await post(om, `/${mainId}/messages`, { clientKey: key(), attachments: [{ key: ok.body.data.key, fileName: 'x.png', mimeType: 'image/png', size: 1000 }] });
    expect(stolen.status).toBe(400);
  });
});

describe('people panel', () => {
  it('names the locked field in a 403', async () => {
    const tlTry = await put(tl, `/${mainId}/people`, people({ opsManagerId: omB.id }));
    expect(tlTry.status).toBe(403);
    expect(tlTry.body.message).toContain('Ops Manager');
    const slTry = await put(sl, `/${mainId}/people`, people({ opsMemberIds: [m1.id] }));
    expect(slTry.status).toBe(403);
    expect(slTry.body.message).toContain('Operations members');
    const own = await put(sl, `/${mainId}/people`, people({ salesTeamId: salesT2 }));
    expect(own.status).toBe(403);
    expect((await put(om, `/${mainId}/people`, people({ salesMemberIds: [sm.id] }))).status).toBe(403);
    expect((await get(m1, `/${mainId}/people`)).status).toBe(404);
  });

  it('checks that the Ops Manager is a line Head and the team is under their line', async () => {
    const deputy = await put(sa, `/${mainId}/people`, people({ opsManagerId: omDeputy.id }));
    expect(deputy.status).toBe(422);
    const other = await put(om, `/${mainId}/people`, people({ teamId: teamB1 }));
    expect(other.status).toBe(422);
  });

  it('shows each field with its rights and fixed people', async () => {
    const p = (await get(tl, `/${mainId}/people`)).body.data;
    expect(p.opsManager).toMatchObject({ editable: false, lockedBy: 'Super Admin or Sales Leader' });
    expect(p.opsPeople.editable).toBe(true);
    expect(p.opsPeople.canAddOtherTeam).toBe(false);
    expect(p.opsPeople.items.find((i: any) => i.id === tl.id)).toMatchObject({ badge: 'Team Leader', fixed: true, checked: true });
    expect(p.opsPeople.items.find((i: any) => i.id === m1.id)).toMatchObject({ badge: 'Member', checked: false, fixed: false });
    const s = (await get(sl, `/${mainId}/people`)).body.data;
    expect(s.opsManager.editable).toBe(true);
    expect(s.opsManager.options.map((o: any) => o.id)).toEqual(expect.arrayContaining([om.id, omB.id]));
    expect(s.opsManager.options.map((o: any) => o.id)).not.toContain(omDeputy.id);
    expect(s.salesTeam.options.map((o: any) => o.id)).toEqual([salesT1]);
  });

  it('team leader picks members, Ops Manager adds a helper, Sales Leader picks Sales members', async () => {
    const a = await put(tl, `/${mainId}/people`, people({ opsMemberIds: [m1.id] }));
    expect(a.status).toBe(200);
    const b = await put(om, `/${mainId}/people`, people({ opsMemberIds: [m1.id], otherTeamIds: [helper.id] }));
    expect(b.status).toBe(200);
    expect(b.body.data.opsPeople.items.find((i: any) => i.id === helper.id)).toMatchObject({ badge: 'Helper', checked: true });
    const c = await put(sl, `/${mainId}/people`, people({ opsMemberIds: [m1.id], otherTeamIds: [helper.id], salesMemberIds: [sm.id] }));
    // ADR 0144 §6: a Sales member has no chat access by default; being added gives it.
    expect(c.status).toBe(200);
    expect(await activeMembers(mainId)).toEqual([om.id, tl.id, sl.id, sd.id, m1.id, helper.id, sm.id].sort());
    expect((await prisma.dcAccess.findUnique({ where: { userId: sm.id } }))?.useChats).toBe(true);
    // Back to the state the next tests expect (removing keeps access, so the row is cleared by hand here).
    expect((await put(sl, `/${mainId}/people`, people({ opsMemberIds: [m1.id], otherTeamIds: [helper.id], salesMemberIds: [] }))).status).toBe(200);
    await prisma.dcAccess.delete({ where: { userId: sm.id } });
    expect(await activeMembers(mainId)).toEqual([om.id, tl.id, sl.id, sd.id, m1.id, helper.id].sort());
    const notes = await prisma.notification.count({ where: { recipientId: helper.id, type: 'dc.added_to_chat' } });
    expect(notes).toBe(1);
  });

  it('a team change ends the old Head and picked members and adds the new Head', async () => {
    const res = await put(om, `/${mainId}/people`, people({ teamId: teamA2, opsMemberIds: [m1.id], otherTeamIds: [helper.id] }));
    expect(res.status).toBe(200);
    expect(await activeMembers(mainId)).toEqual([om.id, tl2.id, sl.id, sd.id, helper.id].sort());
    expect(state.sent.some((s) => s.event.type === 'dc.removed' && s.users.includes(tl.id) && s.users.includes(m1.id))).toBe(true);
    expect((await get(tl, `/${mainId}/chat`)).status).toBe(404);
  });

  it('removes people who leave their team on the next resync', async () => {
    await prisma.membership.deleteMany({ where: { userId: tl2.id, unitId: teamA2 } });
    invalidateOrgTree();
    const left = await dcResyncUser(tl2.id);
    expect(left).toContain(mainId);
    expect(await activeMembers(mainId)).not.toContain(tl2.id);
    await prisma.membership.create({ data: { userId: tl2.id, unitId: teamA2, position: 'HEAD' } });
    invalidateOrgTree();
  });
});

describe('lists and pages', () => {
  it('pages the Clients list and scopes the filters', async () => {
    const r = await get(sl, `/?limit=25&page=1&search=${tag}`);
    expect(r.body.meta).toMatchObject({ page: 1, limit: 25, total: 2, totalPage: 1, unassignedCount: expect.any(Number) });
    expect((await get(sl, '/?limit=7')).status).toBe(400);
    const f = (await get(sl, '/filters')).body.data;
    expect(f.opsManagers).toEqual([]);
    expect(f.salesTeams.map((t: any) => t.id)).toEqual([salesT1]);
    expect(f.teams.map((t: any) => t.id)).toEqual(expect.arrayContaining([teamA1, teamA2]));
    const fo = (await get(om, '/filters')).body.data;
    expect(fo.teams.map((t: any) => t.id).sort()).toEqual([teamA1, teamA2].sort());
    // A filter outside the viewer's scope is ignored.
    const ignored = await get(sl, `/?search=${tag}&salesTeamId=${salesT2}`);
    expect(ignored.body.meta.total).toBe(2);
    const filtered = await get(om, `/?search=${tag}&teamId=${teamA2}`);
    expect(filtered.body.data.map((c: any) => c.id)).toEqual([mainId]);
  });

  it('pages chats by cursor and messages by id', async () => {
    const first = await get(om, '/chats?limit=1');
    expect(first.body.data.items).toHaveLength(1);
    expect(first.body.data.nextCursor).toBeTruthy();
    const second = await get(om, `/chats?limit=1&cursor=${first.body.data.nextCursor}`);
    expect(second.body.data.items[0].clientId).not.toBe(first.body.data.items[0].clientId);
    const m = await get(om, `/${mainId}/messages?limit=2`);
    expect(m.body.data.items).toHaveLength(2);
    expect(m.body.data.nextCursor).toBe(m.body.data.items[0].id);
    const older = await get(om, `/${mainId}/messages?limit=50&before=${m.body.data.nextCursor}`);
    expect(older.body.data.items.every((i: any) => BigInt(i.id) < BigInt(m.body.data.nextCursor))).toBe(true);
    expect(older.body.data.nextCursor).toBeNull();
  });

  it('pages the audit log and the access page for the Super Admin only', async () => {
    const a = await get(sa, `/audit?clientId=${mainId}&limit=2`);
    expect(a.body.meta).toMatchObject({ page: 1, limit: 2, totalPage: expect.any(Number) });
    expect(a.body.data).toHaveLength(2);
    expect((await get(sl, '/audit')).status).toBe(403);
    const acc = await get(sa, `/access?tab=sales&search=${tag}&limit=2`);
    expect(acc.body.meta).toMatchObject({ total: 4, totalPage: 2 });
    expect(acc.body.data.filter((r: any) => r.kind === 'person')).toHaveLength(2);
    expect(acc.body.data[0].kind).toBe('group');
    expect((await get(sl, '/access')).status).toBe(403);
  });
});

describe('access, automation and archive', () => {
  it('gives a Sales member chat access, and taking it away ends their chats', async () => {
    const saved = await put(sa, '/access', { changes: [{ userId: sm.id, useChats: true, manageClients: false, automation: false }] });
    expect(saved.body.data).toEqual({ saved: 1 });
    const added = await put(sl, `/${mainId}/people`, people({ teamId: teamA2, otherTeamIds: [helper.id], salesMemberIds: [sm.id] }));
    expect(added.status).toBe(200);
    expect(await activeMembers(mainId)).toContain(sm.id);
    await put(sa, '/access', { changes: [{ userId: sm.id, useChats: false, manageClients: false, automation: false }] });
    expect(await activeMembers(mainId)).not.toContain(sm.id);
    expect(await prisma.dcAuditLog.count({ where: { action: 'ACCESS_CHANGED', actorId: sa.id } })).toBe(2);
  });

  it('reads automation for people with automation only', async () => {
    expect((await get(tl, '/automation')).status).toBe(403);
    const r = await get(sa, '/automation');
    expect(r.status).toBe(200);
    expect(r.body.data).toHaveProperty('reminders');
    expect((await put(sl, '/automation', { reminders: [], autoReplyEnabled: false, autoReplyText: '', restartTemplateId: null })).status).toBe(403);
  });

  it('only the Super Admin archives, and an archived chat is read-only', async () => {
    expect((await post(sl, `/${mainId}/archive`)).status).toBe(403);
    const a = await post(sa, `/${mainId}/archive`);
    expect(a.body.data).toMatchObject({ status: 'ARCHIVED', badge: 'ARCHIVED' });
    expect((await post(om, `/${mainId}/messages`, { clientKey: key(), body: 'Hi' })).status).toBe(409);
    expect((await get(om, `/${mainId}/chat`)).body.data).toMatchObject({ archived: true, canSend: false });
    const u = await post(sa, `/${mainId}/unarchive`);
    expect(u.body.data.status).toBe('ACTIVE');
  });

  it('edits fields and a number change resets reachability', async () => {
    await prisma.directClient.update({ where: { id: mainId }, data: { reachability: 'VERIFIED' } });
    mainNumber = bdNumber();
    const r = await request(app).patch(`${base}/${mainId}`).set(auth(sl.id)).send({ number: mainNumber, projectName: `Website redesign v2 ${tag}` });
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ reachability: 'UNKNOWN', projectName: `Website redesign v2 ${tag}` });
    expect((await request(app).patch(`${base}/${mainId}`).set(auth(om.id)).send({ name: 'Nope' })).status).toBe(403);
    const actions = (await prisma.dcAuditLog.findMany({ where: { clientId: mainId }, select: { action: true } })).map((a) => a.action);
    expect(actions).toEqual(expect.arrayContaining(['NUMBER_CHANGED', 'CLIENT_EDITED', 'CLIENT_ARCHIVED', 'CLIENT_REOPENED', 'PEOPLE_CHANGED']));
  });
});
