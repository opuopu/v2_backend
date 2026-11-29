import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { state, fake } = vi.hoisted(() => {
  const state = { users: {} as Record<string, Record<string, any>> };
  const fake = { user: { findUnique: async ({ where }: any) => state.users[where.id] ?? null } };
  return { state, fake };
});
vi.mock('../../src/lib/prisma', () => ({ prisma: fake }));
vi.mock('../../src/authz/orgTree', () => ({ getOrgTree: async () => ({}) }));

import app from '../../src/app';
import { clearDownloadChecks, registerDownloadCheck } from '../../src/modules/File/file.service';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const ADMIN = '33333333-3333-4333-8333-333333333333';
const token = (id: string) => jwt.sign({ userId: id, sessionVersion: 1 }, 'test_access_secret');
const user = (id: string, systemRole = 'USER') => ({
  id,
  systemRole,
  accountStatus: 'ACTIVE',
  deletedAt: null,
  sessionVersion: 1,
  memberships: [],
  toolPermissions: [],
  complaintManager: null,
});
const upload = (id: string | null, body: object) => {
  const r = request(app).post('/api/v1/files/upload-url');
  return (id ? r.set('Authorization', `Bearer ${token(id)}`) : r).send(body);
};
const download = (id: string, key: string) =>
  request(app).get('/api/v1/files/download-url').query({ key }).set('Authorization', `Bearer ${token(id)}`);
const good = { purpose: 'COMPLAINT_DOC', fileName: 'proof.pdf', contentType: 'application/pdf', size: 1000 };

beforeEach(() => {
  state.users = { [A]: user(A), [B]: user(B), [ADMIN]: user(ADMIN, 'SUPER_ADMIN') };
  clearDownloadChecks();
});

describe('upload-url', () => {
  it('refuses a request with no session', async () => {
    expect((await upload(null, good)).status).toBe(401);
  });

  it('refuses a 26 MB file', async () => {
    const res = await upload(A, { ...good, size: 26 * 1024 * 1024 });
    expect(res.status).toBe(400);
  });

  it('refuses a type outside the allowlist, and one the purpose does not take', async () => {
    expect((await upload(A, { ...good, contentType: 'application/x-msdownload' })).status).toBe(400);
    expect((await upload(A, { ...good, purpose: 'AVATAR' })).status).toBe(400);
  });

  it('refuses an unknown purpose', async () => {
    expect((await upload(A, { ...good, purpose: 'ANYTHING' })).status).toBe(400);
  });

  it('returns a presigned PUT and a key namespaced by purpose and uploader', async () => {
    const res = await upload(A, good);
    expect(res.status).toBe(200);
    expect(res.body.data.key).toMatch(new RegExp(`^COMPLAINT_DOC/${A}/[0-9a-f-]{36}-proof\\.pdf$`));
    expect(res.body.data.url).toContain(res.body.data.key);
    expect(res.body.data.url).toContain('X-Amz-Signature');
    expect(res.body.data.url).toContain('X-Amz-Expires=300');
  });

  it('cleans the file name so it cannot climb out of its folder', async () => {
    const res = await upload(A, { ...good, fileName: '../../etc/pass wd.pdf' });
    expect(res.body.data.key.split('/')).toHaveLength(3);
    expect(res.body.data.key).not.toContain('..');
  });
});

describe('download-url', () => {
  const ownKey = `COMPLAINT_DOC/${A}/11111111-aaaa-4aaa-8aaa-111111111111-proof.pdf`;

  it('lets the uploader and a Super Admin open a file', async () => {
    const own = await download(A, ownKey);
    expect(own.status).toBe(200);
    expect(own.body.data.url).toContain('X-Amz-Signature');
    expect((await download(ADMIN, ownKey)).status).toBe(200);
  });

  it('refuses a file the caller may not see', async () => {
    expect((await download(B, ownKey)).status).toBe(403);
  });

  it('uses the purpose rule once a module registers one', async () => {
    registerDownloadCheck('COMPLAINT_DOC', (actor) => actor.id === B);
    expect((await download(B, ownKey)).status).toBe(200);
    expect((await download(A, ownKey)).status).toBe(403);
  });

  it('answers 404 for a key that is not one of ours', async () => {
    expect((await download(A, '../secrets/x')).status).toBe(404);
    expect((await download(A, `OTHER/${A}/x.pdf`)).status).toBe(404);
    expect((await download(A, `COMPLAINT_DOC/${A}/../x.pdf`)).status).toBe(404);
  });

  it('refuses a request with no session', async () => {
    expect((await request(app).get('/api/v1/files/download-url').query({ key: 'x' })).status).toBe(401);
  });
});

describe('avatar uploads', () => {
  it('accepts only images of 2 MB or less', async () => {
    state.users = { [A]: user(A) };
    const base = { purpose: 'AVATAR', fileName: 'me.png' };
    expect((await upload(A, { ...base, contentType: 'image/png', size: 3 * 1024 * 1024 })).status).toBe(400);
    expect((await upload(A, { ...base, contentType: 'application/pdf', size: 1000 })).status).toBe(400);
  });
});
