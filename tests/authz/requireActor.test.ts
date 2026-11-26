import express, { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { findUnique, orgTree } = vi.hoisted(() => ({ findUnique: vi.fn(), orgTree: new Map() }));

vi.mock('../../src/lib/prisma', () => ({ prisma: { user: { findUnique } } }));
vi.mock('../../src/authz/orgTree', () => ({ getOrgTree: vi.fn(async () => orgTree) }));

import { authorize, requireActor } from '../../src/middlewares/requireActor';

const SECRET = 'test_access_secret'; // matches tests/setup-env.ts

const buildApp = () => {
  const app = express();
  const ok = (req: Request, res: Response) => res.json({ actorId: req.actor?.id });
  app.get('/read', requireActor(), ok);
  app.post('/write', requireActor(), ok);
  app.post('/ruled', requireActor(), authorize(() => false), ok);
  app.post('/allowed', requireActor(), authorize(() => true), ok);
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  app.use((err: { statusCode?: number; message: string }, _req: Request, res: Response, _n: NextFunction) => {
    res.status(err.statusCode ?? 500).json({ message: err.message });
  });
  return app;
};

const dbUser = (overrides: Record<string, unknown> = {}) => ({
  id: 'u1',
  systemRole: 'USER',
  accountStatus: 'ACTIVE',
  deletedAt: null,
  sessionVersion: 3,
  memberships: [{ unitId: 'T1', position: 'MEMBER' }],
  toolPermissions: [{ permission: 'ISSUE_CREATE' }],
  complaintManager: null,
  ...overrides,
});

const token = (payload: object = { userId: 'u1', sessionVersion: 3 }, secret = SECRET) =>
  jwt.sign(payload, secret);

describe('requireActor', () => {
  const app = buildApp();
  beforeEach(() => findUnique.mockReset());

  it('loads the actor for a valid session (raw or Bearer token)', async () => {
    findUnique.mockResolvedValue(dbUser());
    const raw = await request(app).get('/read').set('Authorization', token());
    expect(raw.status).toBe(200);
    expect(raw.body.actorId).toBe('u1');
    const bearer = await request(app).post('/write').set('Authorization', `Bearer ${token()}`);
    expect(bearer.status).toBe(200);
  });

  it('P-001 no token, a bad signature or a malformed payload returns 401', async () => {
    findUnique.mockResolvedValue(dbUser());
    expect((await request(app).get('/read')).status).toBe(401);
    expect((await request(app).get('/read').set('Authorization', token(undefined, 'wrong'))).status).toBe(401);
    expect((await request(app).get('/read').set('Authorization', token({ email: 'a@b.c' }))).status).toBe(401);
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('an unknown user returns 401', async () => {
    findUnique.mockResolvedValue(null);
    expect((await request(app).get('/read').set('Authorization', token())).status).toBe(401);
  });

  it('P-002 a blocked user is refused', async () => {
    findUnique.mockResolvedValue(dbUser({ accountStatus: 'BLOCKED' }));
    expect((await request(app).get('/read').set('Authorization', token())).status).toBe(401);
  });

  it('P-003 a soft-deleted user is refused', async () => {
    findUnique.mockResolvedValue(dbUser({ deletedAt: new Date() }));
    expect((await request(app).get('/read').set('Authorization', token())).status).toBe(401);
  });

  it('an invited-only account is refused', async () => {
    findUnique.mockResolvedValue(dbUser({ accountStatus: 'INVITED' }));
    expect((await request(app).get('/read').set('Authorization', token())).status).toBe(401);
  });

  it('P-004 a stale session version is refused', async () => {
    findUnique.mockResolvedValue(dbUser({ sessionVersion: 4 }));
    expect((await request(app).get('/read').set('Authorization', token())).status).toBe(401);
  });

  it('a Viewer reads but is refused on every write with 403', async () => {
    findUnique.mockResolvedValue(dbUser({ systemRole: 'VIEWER', memberships: [] }));
    expect((await request(app).get('/read').set('Authorization', token())).status).toBe(200);
    expect((await request(app).post('/write').set('Authorization', token())).status).toBe(403);
    expect((await request(app).post('/allowed').set('Authorization', token())).status).toBe(403);
  });

  it('a refused rule returns 403, an allowed rule passes', async () => {
    findUnique.mockResolvedValue(dbUser());
    expect((await request(app).post('/ruled').set('Authorization', token())).status).toBe(403);
    expect((await request(app).post('/allowed').set('Authorization', token())).status).toBe(200);
  });
});
