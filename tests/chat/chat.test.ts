import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { state, fake } = vi.hoisted(() => {
  const state = { user: null as null | Record<string, any> };
  const fake = { user: { findUnique: async () => state.user } };
  return { state, fake };
});
vi.mock('../../src/lib/prisma', () => ({ prisma: fake }));
vi.mock('../../src/authz/orgTree', () => ({ getOrgTree: async () => ({}) }));

import app from '../../src/app';
import { broadcast, disconnect } from '../../src/lib/realtime';
import { disconnectUser } from '../../src/modules/User/user.hooks';

const ID = '11111111-1111-4111-8111-111111111111';
const access = () => jwt.sign({ userId: ID, sessionVersion: 1 }, 'test_access_secret');
const activeUser = (over: Record<string, any> = {}) => ({
  id: ID,
  systemRole: 'MEMBER',
  accountStatus: 'ACTIVE',
  deletedAt: null,
  sessionVersion: 1,
  memberships: [],
  toolPermissions: [],
  complaintManager: null,
  ...over,
});

describe('GET /api/v1/chat/token', () => {
  beforeEach(() => {
    state.user = activeUser();
  });

  it('names only the caller channel and expires in 15 minutes', async () => {
    const res = await request(app).get('/api/v1/chat/token').set('Authorization', `Bearer ${access()}`);
    expect(res.status).toBe(200);
    const claims = jwt.verify(res.body.data.token, 'test_centrifugo_token_secret') as Record<string, any>;
    expect(claims.sub).toBe(ID);
    expect(claims.channels).toEqual([`personal:${ID}`]);
    expect(claims.exp - claims.iat).toBe(900);
  });

  it('gives a blocked user no token', async () => {
    state.user = activeUser({ accountStatus: 'BLOCKED' });
    const res = await request(app).get('/api/v1/chat/token').set('Authorization', `Bearer ${access()}`);
    expect(res.status).toBe(401);
    expect(res.body.data?.token).toBeUndefined();
  });

  it('refuses a request with no session', async () => {
    const res = await request(app).get('/api/v1/chat/token');
    expect(res.status).toBe(401);
  });
});

describe('realtime adapter', () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({}) });
    vi.stubGlobal('fetch', fetchMock);
  });

  it('broadcasts to each personal channel once, with the API key', async () => {
    await broadcast(['a', 'b', 'a'], { type: 'x' });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://centrifugo.test:8000/api/broadcast');
    expect(init.headers['X-API-Key']).toBe('test_centrifugo_api_key');
    expect(JSON.parse(init.body)).toEqual({ channels: ['personal:a', 'personal:b'], data: { type: 'x' } });
  });

  it('sends nothing for an empty list', async () => {
    await broadcast([], {});
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('disconnects by user id and swallows a Centrifugo failure', async () => {
    await disconnect('u1');
    expect(fetchMock.mock.calls[0][0]).toBe('http://centrifugo.test:8000/api/disconnect');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ user: 'u1' });
    fetchMock.mockRejectedValueOnce(new Error('down'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(disconnect('u1')).resolves.toBeUndefined();
  });

  it('the block hook triggers a disconnect', async () => {
    await disconnectUser('u9');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ user: 'u9' });
  });
});
