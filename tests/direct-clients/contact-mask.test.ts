import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// ADR 0145: contact details in the client's own messages are hidden from people without contact access.

const sent: { ids: string[]; event: Record<string, unknown> }[] = [];

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => ({
  personalChannel: (id: string) => `personal:${id}`,
  broadcast: async (ids: string[], event: Record<string, unknown>) => void sent.push({ ids, event }),
  broadcastStrict: async () => undefined,
  disconnect: async () => undefined,
  onlineUsers: async () => [],
}));
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async () => undefined }));
vi.mock('../../src/modules/WhatsApp/wa.outbound', () => ({ enqueueDcSend: async () => undefined }));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';
import { loadDcViewers } from '../../src/modules/DirectClient/dc.context';
import { dcMessageSelect, dcMessageView, publishDcMessage } from '../../src/modules/DirectClient/dc.events';
import { withContactAccess } from '../../src/modules/DirectClient/dc.view';

const tag = randomUUID().slice(0, 8);
const base = '/api/v1/direct-clients';
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
const number = `+88018${String(Math.floor(10_000_000 + Math.random() * 89_999_999))}`;
const clientName = `Farhana Akter ${tag}`;
const projectName = `Farhana site ${tag}`;

type U = { id: string };
const userIds: string[] = [];
const units: string[] = [];
let clientId = '';
let sa: U, om: U, granted: U, plain: U, gone: U;
let inId = 0n, outId = 0n, replyId = 0n;

const IN_TEXT = 'Please call me on 01711223344 tomorrow';
const IN_MASKED = 'Please call me on Phone hidden tomorrow';
const OUT_TEXT = 'Our office line is 01811223344';

const mk = async (name: string, over: Record<string, unknown> = {}): Promise<U> => {
  const u = await prisma.user.create({
    data: {
      employeeId: `CM-${tag}-${name.replace(/\s+/g, '')}`,
      fullName: `${name} ${tag}`,
      email: `cm-${tag}-${name.toLowerCase().replace(/\s+/g, '')}@example.test`,
      accountStatus: 'ACTIVE',
      ...over,
    },
    select: { id: true },
  });
  userIds.push(u.id);
  return u;
};
const dept = async () => {
  const found = await prisma.orgUnit.findFirst({ where: { departmentKind: 'OPERATION', type: 'DEPARTMENT' }, select: { id: true } });
  if (found) return found.id;
  const id = (await prisma.orgUnit.create({ data: { name: `Operation ${tag}`, type: 'DEPARTMENT', departmentKind: 'OPERATION' }, select: { id: true } })).id;
  units.push(id);
  return id;
};
const unit = async (name: string, type: 'SERVICE_LINE' | 'TEAM', parentId: string) => {
  const id = (await prisma.orgUnit.create({ data: { name: `${name} ${tag}`, type, parentId }, select: { id: true } })).id;
  units.push(id);
  return id;
};
const get = async (as: U, path: string) => {
  const res = await request(app).get(`${base}${path}`).set(auth(as.id));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.data;
};

type Msg = { id: string; body: string | null; contact?: { hidden: boolean; spans: { start: number; end: number; kind: string }[] }; author: string; replyTo: { body: string | null } | null };
const messages = async (as: U): Promise<Msg[]> => (await get(as, `/${clientId}/messages?limit=50`)).items;
const byId = (list: Msg[], id: bigint) => list.find((m) => m.id === id.toString())!;
const chatItem = async (as: U) =>
  ((await get(as, `/chats?limit=50&search=${encodeURIComponent(projectName)}`)).items as { clientId: string; title: string; lastMessage: { body: string; author: string } }[]).find((c) => c.clientId === clientId)!;

beforeAll(async () => {
  [sa, om, granted, plain, gone] = await Promise.all([
    mk('Nasrin Sultana', { systemRole: 'SUPER_ADMIN' }),
    mk('Md Nur Alam'),
    mk('Raju Mia'),
    mk('Sumon Das'),
    mk('Tanvir Ahmed'),
  ]);
  const line = await unit('Mask Web line', 'SERVICE_LINE', await dept());
  const team = await unit('Binary Bards', 'TEAM', line);
  await prisma.membership.createMany({
    data: [
      { userId: om.id, unitId: line, position: 'HEAD' },
      { userId: granted.id, unitId: team },
      { userId: plain.id, unitId: team },
      { userId: gone.id, unitId: team },
    ],
  });
  invalidateOrgTree();
  clientId = (await prisma.directClient.create({ data: { name: clientName, whatsappNumber: number, projectName, status: 'UNASSIGNED' }, select: { id: true } })).id;

  const p = (await get(sa, `/${clientId}/people-panel`)) as { version: string };
  const res = await request(app)
    .put(`${base}/${clientId}/people-panel`)
    .set(auth(sa.id))
    .send({
      version: p.version,
      managerIds: [om.id],
      opsTeamIds: [team],
      opsMemberIds: [granted.id, plain.id, gone.id],
      salesTeamIds: [],
      salesMemberIds: [],
      otherIds: [],
      contactIds: [granted.id, gone.id],
    });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  // "gone" keeps the grant row but leaves the chat (as if a stale grant stayed behind).
  await prisma.dcMember.update({ where: { clientId_userId: { clientId, userId: gone.id } }, data: { leftAt: new Date() } });

  const t = Date.now();
  inId = (await prisma.dcMessage.create({ data: { clientId, direction: 'IN', kind: 'TEXT', body: IN_TEXT, createdAt: new Date(t - 3000) }, select: { id: true } })).id;
  outId = (
    await prisma.dcMessage.create({ data: { clientId, direction: 'OUT', kind: 'TEXT', senderId: om.id, body: OUT_TEXT, sendStatus: 'SENT', createdAt: new Date(t - 2000) }, select: { id: true } })
  ).id;
  replyId = (
    await prisma.dcMessage.create({ data: { clientId, direction: 'OUT', kind: 'TEXT', senderId: om.id, body: 'Noted, we will call', replyToId: inId, sendStatus: 'SENT', createdAt: new Date(t - 1000) }, select: { id: true } })
  ).id;
  const lastIn = (await prisma.dcMessage.create({ data: { clientId, direction: 'IN', kind: 'TEXT', body: IN_TEXT, createdAt: new Date(t) }, select: { id: true, createdAt: true } }));
  await prisma.directClient.update({ where: { id: clientId }, data: { lastMessageId: lastIn.id, lastMessageAt: lastIn.createdAt, lastClientMessageAt: lastIn.createdAt } });
});

afterAll(async () => {
  await prisma.dcAuditLog.deleteMany({ where: { OR: [{ clientId }, { actorId: { in: userIds } }] } });
  await prisma.directClient.updateMany({ where: { id: clientId }, data: { lastMessageId: null } });
  await prisma.directClient.deleteMany({ where: { id: clientId } });
  await prisma.dcAccess.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('messages, reply and chat list', () => {
  it('a member without a grant gets the contact hidden everywhere', async () => {
    const list = await messages(plain);
    const m = byId(list, inId);
    expect(m.body).toBe(IN_MASKED);
    expect(m.contact).toEqual({ hidden: true, spans: [{ start: 18, end: 30, kind: 'PHONE' }] });
    expect(m.author).toBe('Client');
    expect(byId(list, replyId).replyTo?.body).toBe(IN_MASKED);
    expect(JSON.stringify(list)).not.toContain('01711223344');
    const chat = await chatItem(plain);
    expect(chat.lastMessage.body).toBe(IN_MASKED);
    expect(chat.lastMessage.author).toBe('Client');
    expect(chat.title).toBe(projectName);
  });

  it('the Ops Manager and a granted member get the original with the spans', async () => {
    for (const u of [om, granted]) {
      const list = await messages(u);
      const m = byId(list, inId);
      expect(m.body).toBe(IN_TEXT);
      expect(m.contact).toEqual({ hidden: false, spans: [{ start: 18, end: 29, kind: 'PHONE' }] });
      expect(m.author).toBe(clientName);
      expect(byId(list, replyId).replyTo?.body).toBe(IN_TEXT);
      const chat = await chatItem(u);
      expect(chat.lastMessage.body).toBe(IN_TEXT);
      expect(chat.title).toBe(clientName);
    }
  });

  it('our own (OUT) message with a phone is never masked and has no contact field', async () => {
    const m = byId(await messages(plain), outId);
    expect(m.body).toBe(OUT_TEXT);
    expect(m.contact).toBeUndefined();
  });

  it('a grant of someone who left the chat does not count', async () => {
    const viewer = (await loadDcViewers(prisma, [gone.id])).get(gone.id)!;
    const withGrant = await withContactAccess(prisma, viewer, [clientId]);
    const row = await prisma.dcMessage.findUniqueOrThrow({ where: { id: inId }, select: dcMessageSelect });
    const m = await dcMessageView(withGrant, row);
    expect(m.body).toBe(IN_MASKED);
    expect(m.contact?.hidden).toBe(true);
    expect(m.author).toBe('Client');
  });
});

describe('name and number', () => {
  it('the grantee sees them in the header and the detail; a plain member does not', async () => {
    expect((await get(granted, `/${clientId}/chat`)).title).toBe(clientName);
    expect((await get(plain, `/${clientId}/chat`)).title).toBe(projectName);
    const g = await get(granted, `/${clientId}`);
    expect(g).toMatchObject({ name: clientName, whatsappNumber: number, clientLabel: clientName });
    expect(g.maskedNumber).not.toBeNull();
    const p = await get(plain, `/${clientId}`);
    expect(p).toMatchObject({ name: null, whatsappNumber: null, maskedNumber: null, countryCode: null, clientLabel: 'Client' });
  });
});

describe('realtime', () => {
  it('dc.message is built per viewer', async () => {
    sent.length = 0;
    await publishDcMessage(prisma, clientId, inId);
    const eventFor = (u: U) => sent.find((s) => s.event.type === 'dc.message' && s.ids.includes(u.id))?.event as { message: Msg; chat: { title: string } } | undefined;
    const g = eventFor(granted)!;
    const p = eventFor(plain)!;
    expect(g.message.body).toBe(IN_TEXT);
    expect(g.message.contact?.hidden).toBe(false);
    expect(g.chat.title).toBe(clientName);
    expect(p.message.body).toBe(IN_MASKED);
    expect(p.message.contact?.hidden).toBe(true);
    expect(p.message.author).toBe('Client');
    expect(p.chat.title).toBe(projectName);
    expect(JSON.stringify(p)).not.toContain('01711223344');
    expect(JSON.stringify(p)).not.toContain(clientName);
    expect(eventFor(om)!.message.body).toBe(IN_TEXT);
    expect(eventFor(gone)).toBeUndefined();
  });
});
