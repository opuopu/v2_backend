import { createHmac, randomUUID } from 'crypto';
import http from 'http';
import type { AddressInfo } from 'net';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// ADR 0140 §8-12 (T-418): the WhatsApp webhook, event worker, sender, settings and jobs against a mock Meta server.

const env = vi.hoisted(() => {
  const port = 46000 + Math.floor(Math.random() * 3000);
  process.env.WA_GRAPH_BASE = `http://127.0.0.1:${port}/v27.0`;
  process.env.WA_SECRETS_KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1)).toString('base64');
  return { port };
});

const queue = vi.hoisted(() => ({ sent: [] as { name: string; data: any; options: any }[], eventIds: [] as string[] }));
const events = vi.hoisted(() => ({ calls: [] as string[] }));
const store = vi.hoisted(() => ({ put: [] as { key: string; size: number; type: string }[] }));

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => {
  const push = async () => undefined;
  return { personalChannel: (id: string) => `personal:${id}`, broadcast: push, broadcastStrict: push, onlineUsers: async () => [], disconnect: async () => undefined };
});
vi.mock('../../src/lib/jobQueue', () => ({
  enqueueJob: async () => true,
  enqueueWithData: async () => undefined,
  sendJob: async (name: string, data: object, options: object) => {
    queue.sent.push({ name, data, options });
    if (name === 'wa-process-event') queue.eventIds.push((data as { eventId: string }).eventId);
    return randomUUID();
  },
}));
vi.mock('../../src/lib/storage', () => ({
  UPLOAD_URL_TTL_SECONDS: 300,
  DOWNLOAD_URL_TTL_SECONDS: 600,
  presignUpload: async (key: string) => `https://s3.test/put/${key}`,
  presignDownload: async (key: string) => `https://s3.test/get/${key}`,
  headObject: async () => null,
  copyObject: async () => undefined,
  deleteObject: async () => undefined,
  putObject: async (key: string, bytes: Buffer, type: string) => void store.put.push({ key, size: bytes.length, type }),
  getObjectBytes: async () => ({ bytes: Buffer.from('%PDF-1.4 file'), contentType: 'application/pdf' }),
}));
vi.mock('../../src/modules/DirectClient/dc.events', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  publishDcMessage: async (_db: unknown, clientId: string, id: bigint) => void events.calls.push(`message:${clientId}:${id}`),
  bumpUnreadForIn: async (tx: any, clientId: string, id: bigint) => {
    events.calls.push(`unread:${clientId}:${id}`);
    const msg = await tx.dcMessage.findUniqueOrThrow({ where: { id }, select: { createdAt: true } });
    await tx.directClient.update({ where: { id: clientId }, data: { lastMessageId: id, lastMessageAt: msg.createdAt, lastClientMessageAt: msg.createdAt } });
    return [];
  },
  publishDcStatus: async (_db: unknown, clientId: string, id: bigint) => void events.calls.push(`status:${clientId}:${id}`),
  publishDcClient: async (_db: unknown, clientId: string) => void events.calls.push(`client:${clientId}`),
  publishDcRemoved: async () => undefined,
  dcUnreadTotal: async () => 0,
  dcMessageView: async () => ({}),
}));

import app from '../../src/app';
import { prisma } from '../../src/lib/prisma';
import { maybeAutoReply, runDcReminder } from '../../src/modules/WhatsApp/wa.automation';
import { encryptSecret } from '../../src/modules/WhatsApp/wa.crypto';
import { processWaEvent, WaRetryLater } from '../../src/modules/WhatsApp/wa.inbound';
import { runDcReconcile } from '../../src/modules/WhatsApp/wa.jobs';
import { OPTED_OUT_NOT_SENT, runDcSend } from '../../src/modules/WhatsApp/wa.outbound';
import { OPTED_OUT_TEMPLATE } from '../../src/modules/DirectClient/dc.chat.service';

// The shared dev database is remote; a few tests make many round trips.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

// ---- mock Meta ----
type Scripted = { status: number; body: unknown };
const meta = { sent: [] as any[], uploads: 0, script: [] as Scripted[], templates: [] as any[] };
let n = 0;
const server = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const url = new URL(req.url ?? '/', 'http://x');
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': typeof body === 'string' ? 'image/jpeg' : 'application/json' });
      res.end(typeof body === 'string' ? body : JSON.stringify(body));
    };
    if (req.headers.authorization !== 'Bearer test-access-token') return reply(401, { error: { message: 'Invalid OAuth access token', code: 190 } });
    const p = url.pathname;
    if (req.method === 'POST' && p.endsWith('/messages')) {
      meta.sent.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      const s = meta.script.shift();
      if (s) return reply(s.status, s.body);
      return reply(200, { messages: [{ id: `wamid.OUT${++n}` }] });
    }
    if (req.method === 'POST' && p.endsWith('/media')) {
      meta.uploads++;
      return reply(200, { id: `media-up-${meta.uploads}` });
    }
    if (req.method === 'GET' && p.endsWith('/message_templates')) return reply(200, { data: meta.templates });
    if (req.method === 'GET' && p.startsWith('/files/')) return reply(200, 'JPEGBYTES');
    if (req.method === 'GET' && p === '/v27.0/111222') return reply(200, { display_phone_number: '+880 1700-000000', verified_name: 'STA' });
    const tpl = req.method === 'GET' ? meta.templates.find((t: any) => p === `/v27.0/${t.id}`) : undefined;
    if (tpl) return reply(200, { id: tpl.id, components: tpl.components });
    if (req.method === 'GET' && p.startsWith('/v27.0/media-in-')) return reply(200, { url: `http://127.0.0.1:${env.port}/files/${p.split('/').pop()}`, mime_type: 'image/jpeg', file_size: 9 });
    reply(404, { error: { message: 'not found', code: 100 } });
  });
});

// ---- data ----
const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
const users: string[] = [];
const clients: string[] = [];
let admin = '';
let plain = '';
let leader = '';
let savedConfig: any = null;
let savedSettings: any = null;
let savedTemplates: { id: string; status: string; syncedAt: Date }[] = [];
const APP_SECRET = 'test-app-secret';

const randomBd = () => `88017${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`;
const mkUser = async (name: string, over: Record<string, unknown> = {}) => {
  const u = await prisma.user.create({
    data: { employeeId: `WA-${tag}-${name}`, fullName: `${name} ${tag}`, email: `wa-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });
  users.push(u.id);
  return u.id;
};
const mkClient = async (over: Record<string, unknown> = {}) => {
  const c = await prisma.directClient.create({
    data: { name: `Karim Traders ${tag}`, whatsappNumber: `+${randomBd()}`, countryCode: 'BD', projectName: 'Website redesign', status: 'ACTIVE', ...over },
  });
  clients.push(c.id);
  return c;
};
const sign = (raw: string) => `sha256=${createHmac('sha256', APP_SECRET).update(raw).digest('hex')}`;
const lastEventId = () => BigInt([...queue.sent].reverse().find((s) => s.name === 'wa-process-event')!.data.eventId);
const postEvent = async (payload: object) => {
  const raw = JSON.stringify(payload);
  const res = await request(app).post('/api/v1/whatsapp/webhook').set('content-type', 'application/json').set('x-hub-signature-256', sign(raw)).send(raw);
  expect(res.status).toBe(200);
  return lastEventId();
};
const value = (v: object) => ({ object: 'whatsapp_business_account', entry: [{ id: 'waba', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { phone_number_id: '111222' }, ...v } }] }] });
const nowTs = () => String(Math.floor(Date.now() / 1000));
const inText = (from: string, id: string, body: string, name = 'Rahim Uddin', extra: object = {}) =>
  value({ contacts: [{ wa_id: from, profile: { name } }], messages: [{ from, id, timestamp: nowTs(), type: 'text', text: { body }, ...extra }] });
const statusEv = (id: string, status: string, errors?: object[]) => value({ statuses: [{ id, status, timestamp: nowTs(), recipient_id: '1', ...(errors ? { errors } : {}) }] });
const run = async (payload: object, now?: Date) => processWaEvent(await postEvent(payload), now);
const msgByWa = (waMessageId: string) => prisma.dcMessage.findUnique({ where: { waMessageId }, include: { attachments: true } });
const queuedOut = (clientId: string, over: Record<string, unknown> = {}) =>
  prisma.dcMessage.create({ data: { clientId, direction: 'OUT', kind: 'TEXT', body: 'Hello from the team', sendStatus: 'QUEUED', senderId: plain, ...over } });

beforeAll(async () => {
  await new Promise<void>((r) => server.listen(env.port, '127.0.0.1', () => r()));
  expect((server.address() as AddressInfo).port).toBe(env.port);
  savedConfig = await prisma.waConfig.findUnique({ where: { id: 1 } });
  savedSettings = await prisma.dcSettings.findUnique({ where: { id: 1 } });
  // The template sync marks templates Meta no longer lists; put the dev database's rows back afterwards.
  savedTemplates = await prisma.waTemplate.findMany({ select: { id: true, status: true, syncedAt: true } });
  const cfg = {
    accessTokenEnc: encryptSecret('test-access-token'),
    accessTokenLast4: 'oken',
    appSecretEnc: encryptSecret(APP_SECRET),
    appSecretLast4: 'cret',
    verifyTokenEnc: encryptSecret('verify-me'),
    verifyTokenLast4: 'y-me',
    phoneNumberId: '111222',
    wabaId: '333444',
  };
  await prisma.waConfig.upsert({ where: { id: 1 }, create: { id: 1, ...cfg }, update: cfg });
  await prisma.dcSettings.upsert({ where: { id: 1 }, create: { id: 1 }, update: { reminders: [], autoReplyEnabled: false, autoReplyText: '', restartTemplateId: null } });
  admin = await mkUser('Admin', { systemRole: 'SUPER_ADMIN' });
  plain = await mkUser('Plain');
  leader = await mkUser('Leader');
});

afterAll(async () => {
  server.close();
  await prisma.notification.deleteMany({ where: { recipientId: { in: users } } });
  await prisma.dcAuditLog.deleteMany({ where: { OR: [{ clientId: { in: clients } }, { actorId: { in: users } }] } });
  await prisma.directClient.deleteMany({ where: { id: { in: clients } } });
  await prisma.waTemplate.deleteMany({ where: { name: { startsWith: `t418_${tag}` } } });
  for (const t of savedTemplates) await prisma.waTemplate.update({ where: { id: t.id }, data: { status: t.status, syncedAt: t.syncedAt } });
  await prisma.waWebhookEvent.deleteMany({ where: { id: { in: queue.eventIds.map((id) => BigInt(id)) } } });
  if (savedConfig) {
    const { id: _id, updatedAt: _u, ...rest } = savedConfig;
    await prisma.waConfig.update({ where: { id: 1 }, data: rest });
  } else await prisma.waConfig.deleteMany({ where: { id: 1 } });
  if (savedSettings) {
    const { id: _id, updatedAt: _u, ...rest } = savedSettings;
    await prisma.dcSettings.update({ where: { id: 1 }, data: { ...rest, reminders: rest.reminders ?? [] } });
  } else await prisma.dcSettings.deleteMany({ where: { id: 1 } });
  await prisma.user.deleteMany({ where: { id: { in: users } } });
  await prisma.$disconnect();
});

beforeEach(() => {
  meta.sent = [];
  meta.script = [];
  events.calls = [];
  store.put = [];
});

describe('webhook', () => {
  it('answers the verify challenge only with the right token', async () => {
    const ok = await request(app).get('/api/v1/whatsapp/webhook').query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'verify-me', 'hub.challenge': '12345' });
    expect(ok.status).toBe(200);
    expect(ok.text).toBe('12345');
    const bad = await request(app).get('/api/v1/whatsapp/webhook').query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'nope', 'hub.challenge': '1' });
    expect(bad.status).toBe(403);
  });

  it('stores a signed event and queues it; a bad signature is 401 and not stored', async () => {
    const before = await prisma.waWebhookEvent.count();
    const raw = JSON.stringify(value({ statuses: [] }));
    const bad = await request(app).post('/api/v1/whatsapp/webhook').set('content-type', 'application/json').set('x-hub-signature-256', 'sha256=' + '0'.repeat(64)).send(raw);
    expect(bad.status).toBe(401);
    const none = await request(app).post('/api/v1/whatsapp/webhook').set('content-type', 'application/json').send(raw);
    expect(none.status).toBe(401);
    expect(await prisma.waWebhookEvent.count()).toBe(before);
    const id = await postEvent(value({ statuses: [] }));
    const row = await prisma.waWebhookEvent.findUnique({ where: { id } });
    expect(row?.processedAt).toBeNull();
    expect(queue.sent.at(-1)).toMatchObject({ name: 'wa-process-event', options: { singletonKey: `event:${id}`, retryLimit: 5 } });
    await processWaEvent(id);
    expect((await prisma.waWebhookEvent.findUnique({ where: { id } }))?.processedAt).not.toBeNull();
    await prisma.waWebhookEvent.delete({ where: { id } });
  });
});

describe('inbound messages', () => {
  it('an unknown number becomes an UNASSIGNED client named from the profile, and Super Admins are told', async () => {
    const from = randomBd();
    await run(inText(from, `wamid.in.${tag}.1`, 'Hi, I need a website'));
    const c = await prisma.directClient.findUnique({ where: { whatsappNumber: `+${from}` } });
    clients.push(c!.id);
    expect(c).toMatchObject({ name: 'Rahim Uddin', status: 'UNASSIGNED', createdById: null, reachability: 'VERIFIED', countryCode: 'BD', waProfileName: 'Rahim Uddin' });
    expect(c!.lastClientMessageAt).not.toBeNull();
    const m = await msgByWa(`wamid.in.${tag}.1`);
    expect(m).toMatchObject({ direction: 'IN', kind: 'TEXT', body: 'Hi, I need a website', sendStatus: null });
    expect(events.calls).toContain(`unread:${c!.id}:${m!.id}`);
    expect(events.calls).toContain(`message:${c!.id}:${m!.id}`);
    const note = await prisma.notification.findFirst({ where: { recipientId: admin, type: 'dc.unassigned_client' }, orderBy: { id: 'desc' } });
    expect(note?.payload).toMatchObject({ clientId: c!.id, clientName: 'Rahim Uddin' });
  });

  it('is idempotent by waMessageId, and links a reply to the quoted message', async () => {
    const c = await mkClient();
    const from = c.whatsappNumber.slice(1);
    await run(inText(from, `wamid.in.${tag}.2`, 'First'));
    await run(inText(from, `wamid.in.${tag}.2`, 'First'));
    expect(await prisma.dcMessage.count({ where: { clientId: c.id } })).toBe(1);
    await run(inText(from, `wamid.in.${tag}.3`, 'About that', 'Rahim', { context: { id: `wamid.in.${tag}.2` } }));
    const first = await msgByWa(`wamid.in.${tag}.2`);
    expect(await msgByWa(`wamid.in.${tag}.3`)).toMatchObject({ replyToId: first!.id, contextWaId: `wamid.in.${tag}.2` });
  });

  it('downloads media to S3 under direct-clients/{clientId}/ at once; reactions are ignored', async () => {
    const c = await mkClient();
    const from = c.whatsappNumber.slice(1);
    await run(value({ messages: [{ from, id: `wamid.in.${tag}.img`, timestamp: nowTs(), type: 'image', image: { id: 'media-in-1', mime_type: 'image/jpeg', caption: 'The logo' } }] }));
    const m = await msgByWa(`wamid.in.${tag}.img`);
    expect(m).toMatchObject({ kind: 'FILE', body: 'The logo' });
    expect(m!.attachments[0]).toMatchObject({ state: 'READY', size: 9, mimeType: 'image/jpeg', waMediaId: 'media-in-1' });
    expect(m!.attachments[0].storageKey).toMatch(new RegExp(`^direct-clients/${c.id}/`));
    expect(store.put[0]).toMatchObject({ size: 9, type: 'image/jpeg' });
    await run(value({ messages: [{ from, id: `wamid.in.${tag}.r`, timestamp: nowTs(), type: 'reaction', reaction: { message_id: `wamid.in.${tag}.img`, emoji: '👍' } }] }));
    expect(await msgByWa(`wamid.in.${tag}.r`)).toBeNull();
  });

  it('stores a client edit (original kept) and a revoke (text dropped)', async () => {
    const c = await mkClient();
    const from = c.whatsappNumber.slice(1);
    await run(inText(from, `wamid.in.${tag}.e`, 'Budget 500'));
    await run(value({ messages: [{ from, id: `wamid.in.${tag}.e2`, timestamp: nowTs(), type: 'edit', edit: { original_message_id: `wamid.in.${tag}.e`, message: { type: 'text', text: { body: 'Budget 700' } } } }] }));
    const edited = await msgByWa(`wamid.in.${tag}.e`);
    expect(edited).toMatchObject({ body: 'Budget 700', originalBody: 'Budget 500' });
    expect(edited!.clientEditedAt).not.toBeNull();
    await run(value({ messages: [{ from, id: `wamid.in.${tag}.e3`, timestamp: nowTs(), type: 'revoke', revoke: { original_message_id: `wamid.in.${tag}.e` } }] }));
    const gone = await msgByWa(`wamid.in.${tag}.e`);
    expect(gone).toMatchObject({ body: null, originalBody: null });
    expect(gone!.clientDeletedAt).not.toBeNull();
    expect(await prisma.dcMessage.count({ where: { clientId: c.id } })).toBe(1);
  });

  it('ignores changes for another phone number once ours is saved', async () => {
    const from = randomBd();
    const other: any = inText(from, `wamid.in.${tag}.othernum`, 'Hello there');
    other.entry[0].changes[0].value.metadata.phone_number_id = '999888';
    const id = await postEvent(other);
    await processWaEvent(id);
    expect((await prisma.waWebhookEvent.findUnique({ where: { id } }))!.processedAt).not.toBeNull();
    expect(await msgByWa(`wamid.in.${tag}.othernum`)).toBeNull();
    expect(await prisma.directClient.count({ where: { whatsappNumber: `+${from}` } })).toBe(0);
  });

  it('an edit or delete of a message not saved yet is retried while fresh, then dropped', async () => {
    const from = randomBd();
    const orig = `wamid.in.${tag}.notyet`;
    const evs = [
      value({ messages: [{ from, id: `wamid.in.${tag}.notyet-e`, timestamp: nowTs(), type: 'edit', edit: { original_message_id: orig, message: { type: 'text', text: { body: 'Budget 900' } } } }] }),
      value({ messages: [{ from, id: `wamid.in.${tag}.notyet-r`, timestamp: nowTs(), type: 'revoke', revoke: { original_message_id: orig } }] }),
    ];
    for (const ev of evs) {
      const id = await postEvent(ev);
      await expect(processWaEvent(id)).rejects.toBeInstanceOf(WaRetryLater);
      expect(await prisma.waWebhookEvent.findUnique({ where: { id } })).toMatchObject({ processedAt: null, attempts: 1 });
      await prisma.waWebhookEvent.update({ where: { id }, data: { receivedAt: new Date(Date.now() - 6 * 60 * 1000) } });
      await processWaEvent(id);
      expect((await prisma.waWebhookEvent.findUnique({ where: { id } }))!.processedAt).not.toBeNull();
    }
    expect(await prisma.directClient.count({ where: { whatsappNumber: `+${from}` } })).toBe(0);
  });

  it('a message to an ARCHIVED client reopens it (audited)', async () => {
    const c = await mkClient({ status: 'ARCHIVED', archivedAt: new Date() });
    await run(inText(c.whatsappNumber.slice(1), `wamid.in.${tag}.arch`, 'Hello again'));
    expect(await prisma.directClient.findUnique({ where: { id: c.id } })).toMatchObject({ status: 'ACTIVE', archivedAt: null });
    expect(await prisma.dcAuditLog.count({ where: { clientId: c.id, action: 'CLIENT_REOPENED' } })).toBe(1);
    expect(events.calls).toContain(`client:${c.id}`);
  });

  it('STOP or UNSUBSCRIBE opts out, START opts back in', async () => {
    const c = await mkClient();
    const from = c.whatsappNumber.slice(1);
    await run(inText(from, `wamid.in.${tag}.stop`, ' stop '));
    expect((await prisma.directClient.findUnique({ where: { id: c.id } }))!.optedOut).toBe(true);
    await run(inText(from, `wamid.in.${tag}.start`, 'Start'));
    expect((await prisma.directClient.findUnique({ where: { id: c.id } }))!.optedOut).toBe(false);
    await run(inText(from, `wamid.in.${tag}.unsub`, 'UNSUBSCRIBE'));
    expect((await prisma.directClient.findUnique({ where: { id: c.id } }))!.optedOut).toBe(true);
    await run(inText(from, `wamid.in.${tag}.stop2`, 'please stop calling me'));
    expect((await prisma.directClient.findUnique({ where: { id: c.id } }))!.optedOut).toBe(true);
  });
});

describe('statuses', () => {
  it('move forward only; duplicates and late ones change nothing; delivered sets DELIVERED reachability', async () => {
    const c = await mkClient({ reachability: 'WAITING' });
    const m = await queuedOut(c.id, { sendStatus: 'SENT', waMessageId: `wamid.out.${tag}.s1` });
    await run(statusEv(`wamid.out.${tag}.s1`, 'read'));
    expect((await prisma.dcMessage.findUnique({ where: { id: m.id } }))!.sendStatus).toBe('READ');
    expect((await prisma.directClient.findUnique({ where: { id: c.id } }))!.reachability).toBe('DELIVERED');
    events.calls = [];
    await run(statusEv(`wamid.out.${tag}.s1`, 'delivered'));
    await run(statusEv(`wamid.out.${tag}.s1`, 'read'));
    await run(statusEv(`wamid.out.${tag}.s1`, 'failed', [{ code: 131026 }]));
    expect(await prisma.dcMessage.findUnique({ where: { id: m.id } })).toMatchObject({ sendStatus: 'READ', failCode: null });
    expect(events.calls).toEqual([]);
  });

  it('a delivered status does not lower VERIFIED', async () => {
    const c = await mkClient({ reachability: 'VERIFIED' });
    await queuedOut(c.id, { sendStatus: 'SENT', waMessageId: `wamid.out.${tag}.v1` });
    await run(statusEv(`wamid.out.${tag}.v1`, 'delivered'));
    expect((await prisma.directClient.findUnique({ where: { id: c.id } }))!.reachability).toBe('VERIFIED');
  });

  it('failed with 131026 sets FAILED and UNREACHABLE; 131050 opts out', async () => {
    const c = await mkClient();
    const m = await queuedOut(c.id, { sendStatus: 'SENT', waMessageId: `wamid.out.${tag}.f1` });
    await run(statusEv(`wamid.out.${tag}.f1`, 'failed', [{ code: 131026, title: 'Message undeliverable' }]));
    expect(await prisma.dcMessage.findUnique({ where: { id: m.id } })).toMatchObject({ sendStatus: 'FAILED', failCode: 131026, failReason: 'This number cannot receive WhatsApp messages' });
    expect((await prisma.directClient.findUnique({ where: { id: c.id } }))!.reachability).toBe('UNREACHABLE');
    const c2 = await mkClient();
    await queuedOut(c2.id, { sendStatus: 'SENT', waMessageId: `wamid.out.${tag}.f2` });
    await run(statusEv(`wamid.out.${tag}.f2`, 'failed', [{ code: 131050 }]));
    expect((await prisma.directClient.findUnique({ where: { id: c2.id } }))!.optedOut).toBe(true);
  });

  it('SENT then FAILED by webhook is published; Retry clears the old id and sends again; a late webhook for the old id changes nothing', async () => {
    const c = await mkClient();
    const oldId = `wamid.out.${tag}.billing`;
    const m = await queuedOut(c.id, { sendStatus: 'SENT', waMessageId: oldId });
    events.calls.length = 0;
    await run(statusEv(oldId, 'failed', [{ code: 131042, title: 'Business eligibility payment issue' }]));
    expect(await prisma.dcMessage.findUnique({ where: { id: m.id } })).toMatchObject({
      sendStatus: 'FAILED',
      failCode: 131042,
      failReason: "WhatsApp couldn't charge the payment method. Check billing in Meta Business.",
    });
    expect(events.calls).toContain(`status:${c.id}:${m.id}`);

    const r = await request(app).post(`/api/v1/direct-clients/messages/${m.id}/retry`).set(auth(admin));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(await prisma.dcMessage.findUnique({ where: { id: m.id } })).toMatchObject({ sendStatus: 'QUEUED', waMessageId: null, failCode: null, failReason: null });

    // A late webhook for the old id: no message has it any more, so nothing changes.
    await run(statusEv(oldId, 'delivered'), new Date(Date.now() + 10 * 60 * 1000));
    expect(await prisma.dcMessage.findUnique({ where: { id: m.id } })).toMatchObject({ sendStatus: 'QUEUED', waMessageId: null });

    const sent = meta.sent.length;
    await runDcSend(m.id, { final: false });
    expect(meta.sent.length).toBe(sent + 1);
    const after = await prisma.dcMessage.findUniqueOrThrow({ where: { id: m.id } });
    expect(after.sendStatus).toBe('SENT');
    expect(after.waMessageId).toBeTruthy();
    expect(after.waMessageId).not.toBe(oldId);
  });

  it('a status for a message not saved yet is retried while fresh, then dropped', async () => {
    const id = await postEvent(statusEv(`wamid.out.${tag}.unknown`, 'delivered'));
    await expect(processWaEvent(id)).rejects.toBeInstanceOf(WaRetryLater);
    expect((await prisma.waWebhookEvent.findUnique({ where: { id } }))).toMatchObject({ processedAt: null, attempts: 1 });
    await prisma.waWebhookEvent.update({ where: { id }, data: { receivedAt: new Date(Date.now() - 6 * 60 * 1000) } });
    await processWaEvent(id);
    expect((await prisma.waWebhookEvent.findUnique({ where: { id } }))!.processedAt).not.toBeNull();
    await prisma.waWebhookEvent.delete({ where: { id } });
  });
});

describe('sending (dc-send)', () => {
  it('sends text with context.message_id for a reply and marks SENT', async () => {
    const c = await mkClient();
    const quoted = await prisma.dcMessage.create({ data: { clientId: c.id, direction: 'IN', kind: 'TEXT', body: 'Q', waMessageId: `wamid.in.${tag}.q` } });
    const m = await queuedOut(c.id, { replyToId: quoted.id });
    await runDcSend(m.id, { final: false });
    expect(meta.sent[0]).toMatchObject({ messaging_product: 'whatsapp', to: c.whatsappNumber.slice(1), type: 'text', text: { body: 'Hello from the team' }, context: { message_id: `wamid.in.${tag}.q` } });
    const after = await prisma.dcMessage.findUnique({ where: { id: m.id } });
    expect(after).toMatchObject({ sendStatus: 'SENT', attempts: 1 });
    expect(after!.waMessageId).toMatch(/^wamid\.OUT/);
    expect(events.calls).toContain(`status:${c.id}:${m.id}`);
    await runDcSend(m.id, { final: false });
    expect(meta.sent).toHaveLength(1);
  });

  it('retries a temporary failure, then sends', async () => {
    const c = await mkClient();
    const m = await queuedOut(c.id);
    meta.script.push({ status: 500, body: { error: { message: 'Service unavailable', code: 131016 } } });
    await expect(runDcSend(m.id, { final: false })).rejects.toThrow();
    expect((await prisma.dcMessage.findUnique({ where: { id: m.id } }))!.sendStatus).toBe('QUEUED');
    await runDcSend(m.id, { final: false });
    expect(await prisma.dcMessage.findUnique({ where: { id: m.id } })).toMatchObject({ sendStatus: 'SENT', attempts: 2 });
  });

  it('the last attempt of a temporary failure ends FAILED with the reason', async () => {
    const c = await mkClient();
    const m = await queuedOut(c.id);
    meta.script.push({ status: 429, body: { error: { message: 'Rate limit', code: 131056 } } });
    await runDcSend(m.id, { final: true });
    expect(await prisma.dcMessage.findUnique({ where: { id: m.id } })).toMatchObject({ sendStatus: 'FAILED', failCode: 131056, failReason: 'Too many messages to this client in a short time' });
  });

  it('a final error fails at once; undeliverable sets UNREACHABLE', async () => {
    const c = await mkClient();
    const m = await queuedOut(c.id);
    meta.script.push({ status: 400, body: { error: { message: 'Message undeliverable', code: 131026 } } });
    await runDcSend(m.id, { final: false });
    expect(await prisma.dcMessage.findUnique({ where: { id: m.id } })).toMatchObject({ sendStatus: 'FAILED', failCode: 131026 });
    expect((await prisma.directClient.findUnique({ where: { id: c.id } }))!.reachability).toBe('UNREACHABLE');
  });

  it('sends a template with its variables', async () => {
    const name = `t418_${tag}_hello`;
    await prisma.waTemplate.create({ data: { metaId: '9', name, language: 'en', category: 'UTILITY', status: 'APPROVED', body: 'Hi {{1}}, about {{2}}', variables: ['1', '2'], syncedAt: new Date() } });
    const c = await mkClient();
    const m = await queuedOut(c.id, { kind: 'TEMPLATE', body: null, templateName: name, templateLanguage: 'en', templateVars: { '1': 'Rahim', '2': 'Website redesign' } });
    await runDcSend(m.id, { final: false });
    expect(meta.sent[0]).toMatchObject({
      type: 'template',
      template: { name, language: { code: 'en' }, components: [{ type: 'body', parameters: [{ type: 'text', text: 'Rahim' }, { type: 'text', text: 'Website redesign' }] }] },
    });
    expect((await prisma.dcMessage.findUnique({ where: { id: m.id } }))!.sendStatus).toBe('SENT');
  });

  it('a template or auto reply to an opted-out client is not sent and fails with the reason; text still goes; a template retry is refused', async () => {
    const c = await mkClient({ optedOut: true });
    const tpl = await queuedOut(c.id, { kind: 'TEMPLATE', body: null, templateName: `t418_${tag}_none`, templateLanguage: 'en', templateVars: {} });
    const auto = await queuedOut(c.id, { kind: 'AUTO_REPLY', body: 'We got your message', senderId: null });
    const text = await queuedOut(c.id);
    for (const m of [tpl, auto]) {
      await runDcSend(m.id, { final: false });
      expect(await prisma.dcMessage.findUnique({ where: { id: m.id } })).toMatchObject({ sendStatus: 'FAILED', failCode: null, failReason: OPTED_OUT_NOT_SENT });
    }
    expect(meta.sent).toHaveLength(0);
    await runDcSend(text.id, { final: false });
    expect(meta.sent).toHaveLength(1);
    expect((await prisma.dcMessage.findUnique({ where: { id: text.id } }))!.sendStatus).toBe('SENT');

    const r = await request(app).post(`/api/v1/direct-clients/messages/${tpl.id}/retry`).set(auth(admin));
    expect(r.status).toBe(409);
    expect(r.body.message).toBe(OPTED_OUT_TEMPLATE);
    expect((await prisma.dcMessage.findUnique({ where: { id: tpl.id } }))!.sendStatus).toBe('FAILED');
  });

  it('uploads a file and sends it with the text as caption', async () => {
    const c = await mkClient();
    const m = await queuedOut(c.id, { kind: 'FILE', body: 'The quote', attachments: { create: { storageKey: `direct-clients/${c.id}/q.pdf`, fileName: 'quote.pdf', mimeType: 'application/pdf', size: 13 } } });
    await runDcSend(m.id, { final: false });
    expect(meta.sent[0]).toMatchObject({ type: 'document', document: { caption: 'The quote', filename: 'quote.pdf' } });
    expect(meta.sent[0].document.id).toMatch(/^media-up-/);
    expect((await prisma.dcAttachment.findFirst({ where: { messageId: m.id } }))!.waMediaId).toMatch(/^media-up-/);
  });

  it('a failed message whose file the nightly job removed cannot be retried, and a send says the file is no longer kept', async () => {
    const c = await mkClient();
    const m = await queuedOut(c.id, { kind: 'FILE', sendStatus: 'FAILED', failReason: 'Timed out', attachments: { create: { storageKey: null, fileName: 'old-quote.pdf', mimeType: 'application/pdf', size: 13 } } });
    const r = await request(app).post(`/api/v1/direct-clients/messages/${m.id}/retry`).set(auth(admin));
    expect(r.status).toBe(409);
    expect(r.body.message).toMatch(/no longer kept/);
    expect((await prisma.dcMessage.findUniqueOrThrow({ where: { id: m.id } })).sendStatus).toBe('FAILED');

    // A send that was already queued when the file went.
    await prisma.dcMessage.update({ where: { id: m.id }, data: { sendStatus: 'QUEUED', failReason: null } });
    await runDcSend(m.id, { final: false }).catch(() => undefined);
    expect((await prisma.dcMessage.findUniqueOrThrow({ where: { id: m.id } })).failReason).toMatch(/no longer kept/);
  });

  it('sends each of several files as its own media message, the first with the caption', async () => {
    const c = await mkClient();
    const files = [1, 2, 3].map((i) => ({ storageKey: `direct-clients/${c.id}/f${i}.pdf`, fileName: `part-${i}.pdf`, mimeType: 'application/pdf', size: 13 }));
    const m = await queuedOut(c.id, { kind: 'FILE', body: 'Three parts', attachments: { create: files } });
    await runDcSend(m.id, { final: false });
    expect(meta.sent.map((s) => [s.type, s.document?.caption ?? null])).toEqual([['document', 'Three parts'], ['document', null], ['document', null]]);
    expect(await prisma.dcAttachment.count({ where: { messageId: m.id, waMediaId: { not: null } } })).toBe(3);
  });

  it('dc-reconcile re-queues QUEUED messages older than 10 minutes', async () => {
    const c = await mkClient();
    const m = await queuedOut(c.id, { createdAt: new Date(Date.now() - 11 * 60 * 1000) });
    queue.sent = [];
    await runDcReconcile();
    expect(queue.sent.some((s) => s.name === 'dc-send' && s.data.messageId === m.id.toString() && s.options.singletonKey === m.id.toString() && s.options.retryLimit === 5)).toBe(true);
  });
});

describe('automation', () => {
  it('an IN message schedules one reminder per enabled rule; the job notifies unless we replied', async () => {
    await prisma.dcSettings.update({
      where: { id: 1 },
      data: { reminders: [{ id: 'r1', enabled: true, after: 30, unit: 'minutes', notify: 'TEAM_LEADER' }, { id: 'r2', enabled: false, after: 2, unit: 'hours', notify: 'EVERYONE' }] },
    });
    const c = await mkClient();
    await prisma.dcMember.create({ data: { clientId: c.id, userId: leader, side: 'OPERATION', source: 'AUTO', reason: 'TEAM_LEADER' } });
    queue.sent = [];
    await run(inText(c.whatsappNumber.slice(1), `wamid.in.${tag}.rem`, 'Any news?'));
    const jobs = queue.sent.filter((s) => s.name === 'dc-reminder');
    expect(jobs).toHaveLength(1);
    expect(jobs[0].options).toMatchObject({ singletonKey: `${c.id}:r1`, startAfter: 1800 });
    const res = await runDcReminder(jobs[0].data);
    expect(res.notified).toBe(1);
    const note = await prisma.notification.findFirst({ where: { recipientId: leader, type: 'dc.reply_reminder' }, orderBy: { id: 'desc' } });
    expect(note?.payload).toMatchObject({ clientId: c.id, projectName: 'Website redesign' });
    expect((note?.payload as Record<string, unknown>).clientName).toBeUndefined();
    await queuedOut(c.id, { sendStatus: 'SENT' });
    expect((await runDcReminder(jobs[0].data)).notified).toBe(0);
    await prisma.dcSettings.update({ where: { id: 1 }, data: { reminders: [] } });
  });

  it('auto reply: once per 12 h, only while the window is open and the client has not opted out', async () => {
    await prisma.dcSettings.update({ where: { id: 1 }, data: { autoReplyEnabled: true, autoReplyText: 'Thanks, we will reply soon.' } });
    const c = await mkClient();
    queue.sent = [];
    await run(inText(c.whatsappNumber.slice(1), `wamid.in.${tag}.ar1`, 'Hello?'));
    const auto = await prisma.dcMessage.findMany({ where: { clientId: c.id, kind: 'AUTO_REPLY' } });
    expect(auto).toHaveLength(1);
    expect(auto[0]).toMatchObject({ direction: 'OUT', sendStatus: 'QUEUED', senderId: null, body: 'Thanks, we will reply soon.' });
    expect(queue.sent.some((s) => s.name === 'dc-send' && s.data.messageId === auto[0].id.toString())).toBe(true);
    await run(inText(c.whatsappNumber.slice(1), `wamid.in.${tag}.ar2`, 'Hello again?'));
    expect(await prisma.dcMessage.count({ where: { clientId: c.id, kind: 'AUTO_REPLY' } })).toBe(1);
    // 24 h rule: two days later the window from the last message is closed.
    expect(await maybeAutoReply(c.id, new Date(Date.now() + 48 * 3600 * 1000))).toBeNull();
    // A human reply in the last 12 h blocks it.
    const c2 = await mkClient({ lastClientMessageAt: new Date() });
    await queuedOut(c2.id, { sendStatus: 'SENT' });
    expect(await maybeAutoReply(c2.id)).toBeNull();
    const c3 = await mkClient({ lastClientMessageAt: new Date(), optedOut: true });
    expect(await maybeAutoReply(c3.id)).toBeNull();
    await prisma.dcSettings.update({ where: { id: 1 }, data: { autoReplyEnabled: false, autoReplyText: '' } });
  });
});

describe('settings (Super Admin)', () => {
  it('never returns secrets; others get 403', async () => {
    expect((await request(app).get('/api/v1/whatsapp/settings').set(auth(plain))).status).toBe(403);
    const res = await request(app).get('/api/v1/whatsapp/settings').set(auth(admin));
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ accessToken: { set: true, last4: 'oken' }, appSecret: { set: true }, phoneNumberId: '111222', secretsKeyMissing: false });
    expect(res.body.data.webhookUrl).toMatch(/\/api\/v1\/whatsapp\/webhook$/);
    expect(JSON.stringify(res.body)).not.toContain('test-access-token');
    expect(JSON.stringify(res.body)).not.toContain(APP_SECRET);
  });

  it('saves keys encrypted, checks the connection and makes a verify token', async () => {
    const put = await request(app).put('/api/v1/whatsapp/settings').set(auth(admin)).send({ accessToken: 'test-access-token', wabaId: '333444' });
    expect(put.status).toBe(200);
    const row = await prisma.waConfig.findUnique({ where: { id: 1 } });
    expect(row!.accessTokenEnc).not.toContain('test-access-token');
    expect(await prisma.dcAuditLog.count({ where: { actorId: admin, action: 'SETTINGS_CHANGED' } })).toBeGreaterThan(0);
    const test = await request(app).post('/api/v1/whatsapp/settings/test').set(auth(admin));
    expect(test.body.data).toMatchObject({ displayNumber: '+880 1700-000000', lastCheck: { ok: true, error: null }, live: true });
    const tok = await request(app).post('/api/v1/whatsapp/settings/verify-token').set(auth(admin));
    expect(tok.body.data.token).toHaveLength(32);
    const v = await request(app).get('/api/v1/whatsapp/webhook').query({ 'hub.mode': 'subscribe', 'hub.verify_token': tok.body.data.token, 'hub.challenge': 'ok' });
    expect(v.text).toBe('ok');
  });

  it('syncs templates (approved count, variables) and sends a test message to a checked number', async () => {
    meta.templates = [
      { id: '1', name: `t418_${tag}_restart`, language: 'en', category: 'UTILITY', status: 'PENDING', components: [{ type: 'BODY', text: 'Hi {{1}}, we are here for {{2}}.', example: { body_text: [['Rahim']] } }] },
      { id: '2', name: `t418_${tag}_promo`, language: 'en', category: 'MARKETING', status: 'PENDING', components: [{ type: 'BODY', text: 'Hello' }] },
    ];
    let res = await request(app).post('/api/v1/whatsapp/templates/sync').set(auth(admin));
    expect(res.body.data).toEqual({ synced: 2, approved: 0 });
    // None approved: no test template, and Meta's sample is never sent.
    expect((await request(app).get('/api/v1/whatsapp/settings').set(auth(admin))).body.data.testTemplate).toBeNull();
    const none = await request(app).post('/api/v1/whatsapp/test-message').set(auth(admin)).send({ country: 'BD', number: '01712345678' });
    expect(none.status).toBe(422);
    expect(none.body.message).toBe('No approved template yet — approve one in WhatsApp Manager, then Sync templates.');
    expect(meta.sent).toHaveLength(0);

    meta.templates[0].status = 'APPROVED';
    res = await request(app).post('/api/v1/whatsapp/templates/sync').set(auth(admin));
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ synced: 2, approved: 1 });
    expect(await prisma.waTemplate.findUnique({ where: { name_language: { name: `t418_${tag}_restart`, language: 'en' } } })).toMatchObject({ variables: ['1', '2'], status: 'APPROVED' });
    const bad = await request(app).post('/api/v1/whatsapp/test-message').set(auth(admin)).send({ country: 'BD', number: '123' });
    expect(bad.status).toBe(422);
    // Only a template with variables is approved: it is used, each variable filled with Meta's example or "Test".
    expect((await request(app).get('/api/v1/whatsapp/settings').set(auth(admin))).body.data.testTemplate).toEqual({ name: `t418_${tag}_restart`, language: 'en' });
    const withVars = await request(app).post('/api/v1/whatsapp/test-message').set(auth(admin)).send({ country: 'BD', number: '01712345678' });
    expect(withVars.status).toBe(200);
    expect(meta.sent.at(-1)).toMatchObject({
      type: 'template',
      template: { name: `t418_${tag}_restart`, language: { code: 'en' }, components: [{ type: 'body', parameters: [{ type: 'text', text: 'Rahim' }, { type: 'text', text: 'Test' }] }] },
    });

    meta.templates.push({ id: '3', name: `t418_${tag}_hello`, language: 'en_US', category: 'UTILITY', status: 'APPROVED', components: [{ type: 'BODY', text: 'Hello from STA' }] });
    await request(app).post('/api/v1/whatsapp/templates/sync').set(auth(admin));
    expect((await request(app).get('/api/v1/whatsapp/settings').set(auth(admin))).body.data.testTemplate).toEqual({ name: `t418_${tag}_hello`, language: 'en_US' });
    const ok = await request(app).post('/api/v1/whatsapp/test-message').set(auth(admin)).send({ country: 'BD', number: '01712345678' });
    expect(ok.status).toBe(200);
    expect(ok.body.data).toEqual({ queued: true });
    expect(meta.sent.at(-1)).toMatchObject({ to: '8801712345678', type: 'template', template: { name: `t418_${tag}_hello`, language: { code: 'en_US' } } });
    expect(meta.sent.at(-1).template.components).toBeUndefined();
  });

  it('a Meta refusal is 422 with its words and code (never 502), and is logged without the token or number', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    meta.script.push({
      status: 400,
      body: { error: { message: '(#132001) Template name does not exist in the translation', code: 132001, error_subcode: 2494073, error_data: { details: 'template name (hello) does not exist in en_US' } } },
    });
    const res = await request(app).post('/api/v1/whatsapp/test-message').set(auth(admin)).send({ country: 'BD', number: '01712345678' });
    expect(res.status).toBe(422);
    expect(res.body.message).toBe('template name (hello) does not exist in en_US (132001)');
    const line = logged.mock.calls.map((c) => c.join(' ')).find((l) => l.startsWith('WhatsApp Graph call failed'))!;
    expect(JSON.parse(line.slice('WhatsApp Graph call failed '.length))).toEqual({ endpoint: '/{id}/messages', status: 400, code: 132001, subcode: 2494073 });
    expect(line).not.toContain('111222');
    expect(line).not.toContain('8801712345678');
    expect(line).not.toContain('test-access-token');
    logged.mockRestore();
  });

  it('a failed templates sync is 422 with Meta\'s reason', async () => {
    const saved = await prisma.waConfig.findUniqueOrThrow({ where: { id: 1 } });
    await prisma.waConfig.update({ where: { id: 1 }, data: { accessTokenEnc: encryptSecret('expired-token') } });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const res = await request(app).post('/api/v1/whatsapp/templates/sync').set(auth(admin));
    logged.mockRestore();
    await prisma.waConfig.update({ where: { id: 1 }, data: { accessTokenEnc: saved.accessTokenEnc } });
    expect(res.status).toBe(422);
    expect(res.body.message).toBe('Invalid OAuth access token (190)');
  });
});

