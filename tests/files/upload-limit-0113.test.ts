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

const A = '11111111-1111-4111-8111-111111111111';
const token = (id: string) => jwt.sign({ userId: id, sessionVersion: 1 }, 'test_access_secret');
const upload = (body: object) =>
  request(app).post('/api/v1/files/upload-url').set('Authorization', `Bearer ${token(A)}`).send(body);
const MB3 = 3 * 1024 * 1024;
const good = { purpose: 'COMPLAINT_DOC', fileName: 'proof.pdf', contentType: 'application/pdf', size: 1000 };

beforeEach(() => {
  state.users = {
    [A]: { id: A, systemRole: 'USER', accountStatus: 'ACTIVE', deletedAt: null, sessionVersion: 1, memberships: [], toolPermissions: [], complaintManager: null },
  };
});

describe('upload rule (ADR 0113)', () => {
  it('refuses a file one byte over 3 MB', async () => {
    const res = await upload({ ...good, size: MB3 + 1 });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain('Files can be 3 MB at most');
  });

  it('refuses a Word file', async () => {
    const res = await upload({
      ...good,
      fileName: 'a.docx',
      contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain('This file type is not allowed');
  });

  it('refuses CSV and zip', async () => {
    expect((await upload({ ...good, fileName: 'a.csv', contentType: 'text/csv' })).status).toBe(400);
    expect((await upload({ ...good, fileName: 'a.zip', contentType: 'application/zip' })).status).toBe(400);
  });

  it('accepts a PDF of exactly 3 MB', async () => {
    const res = await upload({ ...good, size: MB3 });
    expect(res.status).toBe(200);
  });
});
