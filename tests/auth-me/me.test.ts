import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { db, fake } = vi.hoisted(() => {
  type Row = Record<string, any>;
  const db = { users: [] as Row[] };
  const fake: Row = {
    user: {
      findUnique: async ({ where, select }: Row) => {
        const u = db.users.find((x) => x.id === where.id);
        if (!u) return null;
        if (select?.fullName) {
          return { id: u.id, employeeId: u.employeeId, fullName: u.fullName, designation: null, memberships: [], passwordHash: 'x' };
        }
        return { ...u, memberships: [], toolPermissions: [], complaintManager: null };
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
const token = (sessionVersion = 0) => `Bearer ${jwt.sign({ userId: ID, sessionVersion }, 'test_access_secret')}`;

beforeEach(() => {
  invalidateOrgTree();
  db.users = [{ id: ID, employeeId: 'E1', fullName: 'Rina', systemRole: 'USER', accountStatus: 'ACTIVE', sessionVersion: 0, deletedAt: null }];
});

describe('GET /auth/me', () => {
  it('refuses a request with no session', async () => {
    expect((await request(app).get('/api/v1/auth/me')).status).toBe(401);
  });

  it('refuses a stale session version', async () => {
    expect((await request(app).get('/api/v1/auth/me').set('Authorization', token(5))).status).toBe(401);
  });

  it('returns only the safe user shape', async () => {
    const res = await request(app).get('/api/v1/auth/me').set('Authorization', token());
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ id: ID, name: 'Rina', employeeId: 'E1' });
    expect(JSON.stringify(res.body)).not.toMatch(/passwordHash|email/i);
  });
});
