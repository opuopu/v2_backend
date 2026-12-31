import express, { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { findUnique, findMany } = vi.hoisted(() => ({ findUnique: vi.fn(), findMany: vi.fn() }));
vi.mock('../src/lib/prisma', () => ({
  prisma: { user: { findUnique }, orgUnit: { findMany } },
}));

import { invalidateOrgTree } from '../src/authz/orgTree';
import { authorize, requireActor } from '../src/middlewares/requireActor';
import { verifyAccessToken } from '../src/modules/Auth/auth.utils';

const SECRET = 'test_access_secret'; // from tests/setup-env.ts

const app = express();
app.get('/me', requireActor(), (req, res) => {
  res.json({ id: req.actor?.id, units: req.orgTree?.size });
});
app.post('/write', requireActor(), (_req, res) => {
  res.json({ ok: true });
});
app.post('/refused', requireActor(), authorize(() => false), (_req, res) => {
  res.json({ ok: true });
});
app.post('/allowed', requireActor(), authorize((actor) => actor.systemRole === 'USER'), (_req, res) => {
  res.json({ ok: true });
});
// eslint-disable-next-line @typescript-eslint/no-unused-vars
app.use((err: { statusCode?: number; message: string }, _req: Request, res: Response, _next: NextFunction) => {
  res.status(err.statusCode ?? 500).json({ success: false, message: err.message });
});

const userRow = (over: Record<string, unknown> = {}) => ({
  id: 'u1',
  systemRole: 'USER',
  accountStatus: 'ACTIVE',
  deletedAt: null,
  sessionVersion: 3,
  memberships: [{ unitId: 'T1', position: 'MEMBER' }],
  toolPermissions: [{ permission: 'ISSUE_CREATE' }],
  complaintManager: null,
  ...over,
});

const token = (payload: object = { userId: 'u1', sessionVersion: 3 }, secret = SECRET, opts = {}) =>
  jwt.sign(payload, secret, { expiresIn: '1h', ...opts });

beforeEach(() => {
  findUnique.mockReset();
  findMany.mockReset();
  findMany.mockResolvedValue([
    { id: 'OPS', type: 'DEPARTMENT', departmentKind: 'OPERATION', parentId: null, isActive: true },
    { id: 'T1', type: 'TEAM', departmentKind: null, parentId: 'OPS', isActive: true },
  ]);
  invalidateOrgTree();
});

describe('requireActor', () => {
  it('accepts a valid token with or without the Bearer prefix', async () => {
    findUnique.mockResolvedValue(userRow());
    const raw = await request(app).get('/me').set('Authorization', token());
    const bearer = await request(app).get('/me').set('Authorization', `Bearer ${token()}`);
    expect(raw.status).toBe(200);
    expect(raw.body).toEqual({ id: 'u1', units: 2 });
    expect(bearer.status).toBe(200);
  });

  it('refuses a refresh token (typ refresh) signed with the access secret', async () => {
    findUnique.mockResolvedValue(userRow());
    const res = await request(app).get('/me').set('Authorization', token({ userId: 'u1', sessionVersion: 3, typ: 'refresh' }));
    expect(res.status).toBe(401);
    expect(verifyAccessToken(token({ userId: 'u1', sessionVersion: 3, typ: 'refresh' }))).toBeNull();
    expect(verifyAccessToken(token())).toEqual({ userId: 'u1', sessionVersion: 3 });
  });

  it('P-001 / P-241 no session returns 401', async () => {
    const res = await request(app).get('/me');
    expect(res.status).toBe(401);
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('refuses a malformed, wrongly signed, expired or incomplete token with 401', async () => {
    findUnique.mockResolvedValue(userRow());
    const bad = [
      'not-a-jwt',
      token(undefined, 'some_other_secret'),
      token(undefined, SECRET, { expiresIn: -10 }),
      token({ userId: 'u1' }),
      token({ email: 'a@b.c', role: 'USER' }),
    ];
    for (const t of bad) {
      const res = await request(app).get('/me').set('Authorization', t);
      expect(res.status).toBe(401);
    }
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('refuses a token for a user that no longer exists', async () => {
    findUnique.mockResolvedValue(null);
    expect((await request(app).get('/me').set('Authorization', token())).status).toBe(401);
  });

  it('P-002 refuses a blocked user', async () => {
    findUnique.mockResolvedValue(userRow({ accountStatus: 'BLOCKED' }));
    expect((await request(app).get('/me').set('Authorization', token())).status).toBe(401);
  });

  it('P-003 refuses a soft-deleted user', async () => {
    findUnique.mockResolvedValue(userRow({ deletedAt: new Date() }));
    expect((await request(app).get('/me').set('Authorization', token())).status).toBe(401);
  });

  it('refuses an invited-only user', async () => {
    findUnique.mockResolvedValue(userRow({ accountStatus: 'INVITED' }));
    expect((await request(app).get('/me').set('Authorization', token())).status).toBe(401);
  });

  it('P-004 refuses a stale session version', async () => {
    findUnique.mockResolvedValue(userRow({ sessionVersion: 4 }));
    expect((await request(app).get('/me').set('Authorization', token())).status).toBe(401);
  });

  it('refuses a Viewer on every write with 403, but lets them read', async () => {
    findUnique.mockResolvedValue(userRow({ systemRole: 'VIEWER', memberships: [], toolPermissions: [] }));
    expect((await request(app).post('/write').set('Authorization', token())).status).toBe(403);
    expect((await request(app).get('/me').set('Authorization', token())).status).toBe(200);
  });

  it('caches the org tree until invalidated', async () => {
    findUnique.mockResolvedValue(userRow());
    await request(app).get('/me').set('Authorization', token());
    await request(app).get('/me').set('Authorization', token());
    expect(findMany).toHaveBeenCalledTimes(1);
    invalidateOrgTree();
    await request(app).get('/me').set('Authorization', token());
    expect(findMany).toHaveBeenCalledTimes(2);
  });
});

describe('authorize', () => {
  it('a refused rule returns 403', async () => {
    findUnique.mockResolvedValue(userRow());
    expect((await request(app).post('/refused').set('Authorization', token())).status).toBe(403);
  });

  it('a passed rule lets the request through', async () => {
    findUnique.mockResolvedValue(userRow());
    expect((await request(app).post('/allowed').set('Authorization', token())).status).toBe(200);
  });
});
