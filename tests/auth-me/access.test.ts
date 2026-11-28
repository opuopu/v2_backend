import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { db, fake } = vi.hoisted(() => {
  type Row = Record<string, any>;
  const db = { users: [] as Row[] };
  const fake: Row = {
    user: {
      findUnique: async ({ where }: Row) => {
        const u = db.users.find((x) => x.id === where.id);
        return u ? { ...u, memberships: [], toolPermissions: [], complaintManager: null } : null;
      },
    },
    orgUnit: { findMany: async () => [] },
  };
  return { db, fake };
});

vi.mock('../../src/lib/prisma', () => ({ prisma: fake }));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';

const ID = '20000000-0000-4000-8000-000000000001';
const auth = `Bearer ${jwt.sign({ userId: ID, sessionVersion: 0 }, 'test_access_secret')}`;
const setRole = (systemRole: string) => {
  db.users = [{ id: ID, employeeId: 'E1', fullName: 'Rina', systemRole, accountStatus: 'ACTIVE', sessionVersion: 0, deletedAt: null }];
};

beforeEach(() => invalidateOrgTree());

describe('GET /auth/me/access', () => {
  it('refuses a request with no session', async () => {
    expect((await request(app).get('/api/v1/auth/me/access')).status).toBe(401);
  });

  it('gives a member the chat item, and no Projects item without an Operation team', async () => {
    setRole('USER');
    const res = await request(app).get('/api/v1/auth/me/access').set('Authorization', auth);
    expect(res.status).toBe(200);
    expect(res.body.data.menu).toEqual(['my-work', 'issues', 'chat', 'team', 'more']);
  });

  it('gives Super Admin the Projects item (ADR 0021)', async () => {
    setRole('SUPER_ADMIN');
    const res = await request(app).get('/api/v1/auth/me/access').set('Authorization', auth);
    expect(res.body.data.menu).toEqual(['my-work', 'projects', 'issues', 'chat', 'team', 'more']);
  });

  it('hides chat from a viewer', async () => {
    setRole('VIEWER');
    const res = await request(app).get('/api/v1/auth/me/access').set('Authorization', auth);
    expect(res.status).toBe(200);
    expect(res.body.data.systemRole).toBe('VIEWER');
    expect(res.body.data.menu).toEqual(['my-work', 'issues', 'team', 'more']);
  });

  it('returns the tool permissions list', async () => {
    setRole('USER');
    const res = await request(app).get('/api/v1/auth/me/access').set('Authorization', auth);
    expect(res.body.data.toolPermissions).toEqual([]);
  });
  it('returns capability flags for the screens', async () => {
    setRole('VIEWER');
    const res = await request(app).get('/api/v1/auth/me/access').set('Authorization', auth);
    const c = res.body.data.capabilities;
    expect(c.isComplaintManager).toBe(false);
    expect(c.canReadAuditLog).toBe(true);
    expect(c.canOpenQueue).toBe(true);
    expect(c.canRequestQueue).toBe(false);
    expect(c.canJoinStation).toBe(false);
    expect(c.canRegisterSheet).toBe(false);
    expect(c.canSyncNow).toBe(false);
    expect(c.canMapTeamNames).toBe(false);
  });

  it('lets Super Admin register the sheet and map team names, but not sync now (U-20)', async () => {
    setRole('SUPER_ADMIN');
    const res = await request(app).get('/api/v1/auth/me/access').set('Authorization', auth);
    expect(res.body.data.capabilities.canRegisterSheet).toBe(true);
    expect(res.body.data.capabilities.canSyncNow).toBe(false);
  });

  it('gives a plain member no audit log or queue', async () => {
    setRole('USER');
    const res = await request(app).get('/api/v1/auth/me/access').set('Authorization', auth);
    const c = res.body.data.capabilities;
    expect(c.canReadAuditLog).toBe(false);
    expect(c.canOpenQueue).toBe(false);
    expect(c.canGiveQueueLinks).toBe(false);
  });
});
