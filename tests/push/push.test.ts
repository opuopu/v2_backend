import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const pushes = vi.hoisted(() => ({
  sent: [] as { endpoint: string; payload: Record<string, unknown>; urgency?: string }[],
  answer: 'sent' as 'sent' | 'gone' | 'failed',
  enabled: true,
  online: [] as string[],
  queued: [] as { name: string; data: Record<string, unknown> }[],
}));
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
    onlineUsers: async (ids: string[]) => ids.filter((id) => pushes.online.includes(id)),
    disconnect: async () => undefined,
  };
});
vi.mock('../../src/lib/jobQueue', () => ({
  enqueueJob: async () => true,
  enqueueWithData: async (name: string, data: Record<string, unknown>) => {
    pushes.queued.push({ name, data });
  },
}));
vi.mock('../../src/lib/webPush', () => ({
  pushEnabled: () => pushes.enabled,
  vapidPublicKey: () => (pushes.enabled ? 'test-public-key' : null),
  sendPush: async (target: { endpoint: string }, payload: Record<string, unknown>, options: { urgency?: string } = {}) => {
    pushes.sent.push({ endpoint: target.endpoint, payload, urgency: options.urgency });
    return pushes.answer;
  },
}));

import app from '../../src/app';
import { prisma } from '../../src/lib/prisma';
import { cleanupPushSubscriptions, deliverChatPush, pushNotice } from '../../src/modules/Push/push.deliver';
import { browserLabel, endpointKey } from '../../src/modules/Push/push.service';

// T-148: push notifications when the portal is closed (ADR 0029; ADR 0030: groups only, no direct-message rule).
const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `PU-${tag}-${name}-${randomUUID().slice(0, 4)}`, fullName: `Pu ${name}`, email: `pu-${tag}-${name}-${randomUUID().slice(0, 4)}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });
const endpointOf = (u: U) => `https://fcm.googleapis.com/fcm/send/${u.id}`;
const subscribe = (u: U) => prisma.pushSubscription.create({ data: { userId: u.id, endpoint: endpointOf(u), p256dh: 'BKey', auth: 'Auth' } });

let sender: U, reader: U, other: U;
let groupId: string;
const message = async (body: string, mentionIds: string[] = []) =>
  (await prisma.message.create({ data: { conversationId: groupId, senderId: sender.id, clientId: randomUUID(), body, mentionIds }, select: { id: true } })).id;
const pushedTo = () => pushes.sent.map((s) => s.endpoint);
const mute = (u: U) =>
  prisma.conversationMember.updateMany({ where: { conversationId: groupId, userId: u.id }, data: { mutedUntil: new Date(Date.now() + 3_600_000) } });

beforeEach(async () => {
  [sender, reader, other] = await Promise.all([mk('sender'), mk('reader'), mk('other')]);
  groupId = (
    await prisma.conversation.create({
      data: { type: 'GROUP', name: 'Push group', createdById: sender.id, members: { create: [{ userId: sender.id, role: 'OWNER' }, { userId: reader.id }, { userId: other.id }] } },
    })
  ).id;
  await Promise.all([subscribe(sender), subscribe(reader), subscribe(other)]);
  pushes.sent.length = 0;
  pushes.queued.length = 0;
  pushes.answer = 'sent';
  pushes.enabled = true;
  pushes.online = [];
});

afterAll(async () => {
  const ids = (await prisma.user.findMany({ where: { employeeId: { startsWith: `PU-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  await prisma.pushSubscription.deleteMany({ where: { userId: { in: ids } } });
  await prisma.conversation.updateMany({ where: { createdById: { in: ids } }, data: { lastMessageId: null } });
  await prisma.message.deleteMany({ where: { senderId: { in: ids } } });
  await prisma.conversation.deleteMany({ where: { createdById: { in: ids } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  await prisma.$disconnect();
});

describe('who is pushed', () => {
  it('pushes a mention even when the chat is muted, with high urgency', async () => {
    await mute(reader);
    await deliverChatPush(await message('hi @reader', [reader.id]));
    expect(pushedTo()).toEqual([endpointOf(reader)]);
    expect(pushes.sent[0].urgency).toBe('high');
    expect(pushes.sent[0].payload).toMatchObject({ title: 'Push group', body: 'Pu sender: hi @reader', tag: groupId, url: `/chat/${groupId}` });
  });

  it('pushes @all to everyone else even when muted', async () => {
    await mute(reader);
    await mute(other);
    await deliverChatPush(await message('@all meeting', [reader.id, other.id]));
    expect(pushedTo().sort()).toEqual([endpointOf(reader), endpointOf(other)].sort());
  });

  it('pushes an ordinary group message only to people who turned the setting on, and not in a muted chat', async () => {
    await deliverChatPush(await message('plain one'));
    expect(pushedTo()).toEqual([]);
    await prisma.user.update({ where: { id: reader.id }, data: { pushAllGroupMessages: true } });
    await deliverChatPush(await message('plain two'));
    expect(pushedTo()).toEqual([endpointOf(reader)]);
    pushes.sent.length = 0;
    await mute(reader);
    await deliverChatPush(await message('plain three'));
    expect(pushedTo()).toEqual([]);
  });

  it('pushes nobody who has an open portal tab', async () => {
    pushes.online = [reader.id];
    await deliverChatPush(await message('@all', [reader.id, other.id]));
    expect(pushedTo()).toEqual([endpointOf(other)]);
  });

  it('never pushes the sender, people who left, or blocked and deleted people', async () => {
    const blocked = await mk('blocked', { accountStatus: 'BLOCKED' });
    const gone = await mk('gone', { deletedAt: new Date() });
    await prisma.conversationMember.createMany({ data: [{ conversationId: groupId, userId: blocked.id }, { conversationId: groupId, userId: gone.id }] });
    await Promise.all([subscribe(blocked), subscribe(gone)]);
    await prisma.conversationMember.updateMany({ where: { conversationId: groupId, userId: other.id }, data: { leftAt: new Date() } });
    await deliverChatPush(await message('@all', [sender.id, other.id, blocked.id, gone.id, reader.id]));
    expect(pushedTo()).toEqual([endpointOf(reader)]);
  });

  it('holds no message text, sender or chat name when "Show message preview" is off', async () => {
    await prisma.user.update({ where: { id: reader.id }, data: { pushShowPreview: false } });
    await deliverChatPush(await message('secret plans for friday', [reader.id]));
    const json = JSON.stringify(pushes.sent[0].payload);
    expect(pushes.sent[0].payload).toMatchObject({ title: 'New message', body: '' });
    expect(json).not.toMatch(/secret|friday|Pu sender|Push group/);
  });

  it('never puts an attachment in the payload', async () => {
    const id = (await prisma.message.create({ data: { conversationId: groupId, senderId: sender.id, clientId: randomUUID(), type: 'FILE', body: null, mentionIds: [reader.id] }, select: { id: true } })).id;
    await deliverChatPush(id);
    expect(pushes.sent[0].payload.body).toBe('Pu sender: Sent a file');
  });

  it('removes a browser the push service answers 410 for, and keeps it after another failure', async () => {
    pushes.answer = 'failed';
    await deliverChatPush(await message('x', [reader.id]));
    expect(await prisma.pushSubscription.count({ where: { userId: reader.id } })).toBe(1);
    pushes.answer = 'gone';
    const result = await deliverChatPush(await message('y', [reader.id]));
    expect(result.removed).toBe(1);
    expect(await prisma.pushSubscription.count({ where: { userId: reader.id } })).toBe(0);
  });

  it('queues the push after a message is sent, and queues nothing when push is off', async () => {
    const send = () => request(app).post(`/api/v1/conversations/${groupId}/messages`).set(auth(sender.id)).send({ clientId: randomUUID().replace(/-/g, '').slice(0, 20), body: 'hello' });
    expect((await send()).status).toBe(201);
    expect(pushes.queued.map((q) => q.name)).toEqual(['chatPush']);
    pushes.enabled = false;
    expect((await send()).status).toBe(201);
    expect(pushes.queued).toHaveLength(1);
  });

  it('drops browsers unused for 60 days', async () => {
    await prisma.pushSubscription.updateMany({ where: { userId: other.id }, data: { createdAt: new Date(Date.now() - 61 * 86_400_000) } });
    await cleanupPushSubscriptions();
    expect(await prisma.pushSubscription.count({ where: { userId: other.id } })).toBe(0);
    expect(await prisma.pushSubscription.count({ where: { userId: reader.id } })).toBe(1);
  });
});

describe('push routes', () => {
  const sub = (endpoint: string) => ({ endpoint, keys: { p256dh: 'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM', auth: 'tBHItJI5svbpez7KI4CCXg' } });

  it('gives the public key, or says push is off', async () => {
    expect((await request(app).get('/api/v1/push/public-key').set(auth(reader.id))).body.data).toEqual({ enabled: true, publicKey: 'test-public-key' });
    pushes.enabled = false;
    expect((await request(app).get('/api/v1/push/public-key').set(auth(reader.id))).body.data).toEqual({ enabled: false, publicKey: null });
    expect((await request(app).post('/api/v1/push/subscriptions').set(auth(reader.id)).send(sub('https://fcm.googleapis.com/fcm/send/off'))).status).toBe(503);
  });

  it('saves this browser, and refuses an address that is not a browser push service', async () => {
    const ok = await request(app).post('/api/v1/push/subscriptions').set(auth(reader.id)).set('User-Agent', 'TestBrowser/1').send(sub(`https://updates.push.services.mozilla.com/wpush/v2/${tag}`));
    expect(ok.status).toBe(200);
    const row = await prisma.pushSubscription.findUniqueOrThrow({ where: { endpoint: `https://updates.push.services.mozilla.com/wpush/v2/${tag}` } });
    expect(row).toMatchObject({ userId: reader.id, userAgent: 'TestBrowser/1' });
    for (const bad of ['http://fcm.googleapis.com/x', 'https://169.254.169.254/latest', 'https://evil.example/fcm.googleapis.com', 'https://fcm.googleapis.com:8443/x', 'https://u:p@fcm.googleapis.com/x', 'not a url']) {
      expect((await request(app).post('/api/v1/push/subscriptions').set(auth(reader.id)).send(sub(bad))).status, bad).toBe(400);
    }
  });

  it('lets a person delete only their own browser', async () => {
    const res = await request(app).delete('/api/v1/push/subscriptions').set(auth(other.id)).send({ endpoint: endpointOf(reader) });
    expect(res.status).toBe(200);
    expect(await prisma.pushSubscription.count({ where: { endpoint: endpointOf(reader) } })).toBe(1);
    await request(app).delete('/api/v1/push/subscriptions').set(auth(reader.id)).send({ endpoint: endpointOf(reader) });
    expect(await prisma.pushSubscription.count({ where: { endpoint: endpointOf(reader) } })).toBe(0);
  });

  it('changes the two settings, with groups off and preview on by default', async () => {
    const defaults = { showLastSeen: true, pushAllGroupMessages: false, pushShowPreview: true, notifySound: true, notifyBrowser: true, notifyPush: true, openActivityOnLogin: false, leadSoundAll: false, popupText: true };
    expect((await request(app).get('/api/v1/users/me/settings').set(auth(reader.id))).body.data).toEqual(defaults);
    const res = await request(app).patch('/api/v1/users/me/notification-settings').set(auth(reader.id)).send({ pushAllGroupMessages: true, pushShowPreview: false });
    expect(res.body.data).toEqual({ ...defaults, pushAllGroupMessages: true, pushShowPreview: false });
    // ADR 0043: the Web Push switch and open Activity on login, for the caller only.
    const more = await request(app).patch('/api/v1/users/me/notification-settings').set(auth(reader.id)).send({ notifyPush: false, openActivityOnLogin: true });
    expect(more.body.data).toMatchObject({ notifyPush: false, openActivityOnLogin: true });
    // "Show message text in pop-ups": on by default, off for the caller only.
    const text = await request(app).patch('/api/v1/users/me/notification-settings').set(auth(reader.id)).send({ popupText: false });
    expect(text.body.data).toMatchObject({ popupText: false });
    expect((await request(app).get('/api/v1/users/me/settings').set(auth(reader.id))).body.data.popupText).toBe(false);
    expect((await request(app).get('/api/v1/users/me/settings').set(auth(other.id))).body.data).toEqual(defaults);
    expect((await request(app).patch('/api/v1/users/me/notification-settings').set(auth(reader.id)).send({})).status).toBe(400);
    expect((await request(app).patch('/api/v1/users/me/notification-settings').set(auth(reader.id)).send({ showLastSeen: false })).status).toBe(400);
  });
});

describe('ADR 0043: push switch and devices (T-209)', () => {
  it('nobody with Web Push off is pushed, for chat or for notices', async () => {
    await prisma.user.update({ where: { id: reader.id }, data: { pushAllGroupMessages: true, notifyPush: false } });
    await prisma.user.update({ where: { id: other.id }, data: { pushAllGroupMessages: true } });
    await deliverChatPush(await message('hello all'));
    expect(pushedTo()).toEqual([endpointOf(other)]);
    pushes.sent.length = 0;
    await pushNotice([reader.id, other.id, sender.id], { title: 'New client message · Harbor', body: 'Nadia: hi', tag: 'work-p', url: '/my-work?project=p' });
    expect(pushedTo().sort()).toEqual([endpointOf(other), endpointOf(sender)].sort());
    expect(pushes.sent[0].payload).toMatchObject({ title: 'New client message · Harbor', tag: 'work-p' });
  });

  it('blocked and deleted people get no notice push; anyone with a portal tab open is skipped', async () => {
    const blocked = await mk('blocked', { accountStatus: 'BLOCKED' });
    const gone = await mk('gone', { deletedAt: new Date() });
    await Promise.all([subscribe(blocked), subscribe(gone)]);
    pushes.online = [other.id];
    await pushNotice([blocked.id, gone.id, other.id, reader.id], { title: 't', body: 'b', tag: 'x', url: '/activity' });
    expect(pushedTo()).toEqual([endpointOf(reader)]);
  });

  it('lists only my devices, with a label and a key but never the endpoint', async () => {
    await prisma.pushSubscription.update({ where: { endpoint: endpointOf(reader) }, data: { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36' } });
    const res = await request(app).get('/api/v1/push/subscriptions').set(auth(reader.id));
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0]).toMatchObject({ browser: 'Chrome on Windows', key: endpointKey(endpointOf(reader)) });
    expect(JSON.stringify(res.body.data)).not.toContain('fcm.googleapis.com');
    expect(browserLabel('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1')).toBe('Safari on iOS');
    expect(browserLabel('Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 Edg/131.0')).toBe('Edge on Windows');
  });

  it('removes only my own device; another person id is 404 and stays', async () => {
    const mine = (await request(app).get('/api/v1/push/subscriptions').set(auth(reader.id))).body.data[0].id;
    const theirs = (await request(app).get('/api/v1/push/subscriptions').set(auth(other.id))).body.data[0].id;
    expect((await request(app).delete(`/api/v1/push/subscriptions/${theirs}`).set(auth(reader.id))).status).toBe(404);
    expect(await prisma.pushSubscription.count({ where: { id: theirs } })).toBe(1);
    expect((await request(app).delete('/api/v1/push/subscriptions/not-a-uuid').set(auth(reader.id))).status).toBe(404);
    expect((await request(app).delete(`/api/v1/push/subscriptions/${mine}`).set(auth(reader.id))).body.data).toEqual({ removed: true });
    expect(await prisma.pushSubscription.count({ where: { id: mine } })).toBe(0);
  });
});
