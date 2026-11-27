import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { db, fake } = vi.hoisted(() => {
  type Row = Record<string, any>;
  const db = { users: [] as Row[], grants: {} as Record<string, string[]>, notes: [] as Row[] };
  let seq = 0;
  const id = () => `90000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
  const author = (userId: string) => ({
    id: userId,
    employeeId: `E-${userId.slice(-2)}`,
    fullName: 'Poster One',
    designation: { name: 'Engineer' },
    memberships: [],
  });
  const view = (r: Row) => ({ ...r, createdBy: author(r.createdById) });
  const fake: Row = {
    user: {
      findUnique: async ({ where }: Row) => {
        const u = db.users.find((x) => x.id === where.id);
        return u
          ? {
              ...u,
              memberships: [],
              toolPermissions: (db.grants[u.id] ?? []).map((permission) => ({ permission })),
              complaintManager: null,
            }
          : null;
      },
    },
    orgUnit: { findMany: async () => [] },
    announcement: {
      findMany: async ({ skip = 0, take = 20 }: Row) =>
        [...db.notes]
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
          .slice(skip, skip + take)
          .map(view),
      count: async () => db.notes.length,
      findUnique: async ({ where }: Row) => {
        const r = db.notes.find((n) => n.id === where.id);
        return r ? view(r) : null;
      },
      create: async ({ data }: Row) => {
        const row = { id: id(), createdAt: new Date(Date.now() + db.notes.length), updatedAt: new Date(), ...data };
        db.notes.push(row);
        return view(row);
      },
      update: async ({ where, data }: Row) => {
        const r = db.notes.find((n) => n.id === where.id)!;
        Object.assign(r, data);
        return view(r);
      },
      delete: async ({ where }: Row) => {
        db.notes = db.notes.filter((n) => n.id !== where.id);
      },
    },
  };
  return { db, fake };
});

vi.mock('../../src/lib/prisma', () => ({ prisma: fake }));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';

const p = (n: number) => `20000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const POSTER = p(1);
const READER = p(2);
const VIEWER = p(3);

const auth = (userId: string) => `Bearer ${jwt.sign({ userId, sessionVersion: 0 }, 'test_access_secret')}`;
const person = (id: string, systemRole: string) => ({
  id,
  systemRole,
  accountStatus: 'ACTIVE',
  sessionVersion: 0,
  deletedAt: null,
});
const post = (as: string, body: object) =>
  request(app).post('/api/v1/announcements').set('Authorization', auth(as)).send(body);
const list = (as: string, qs = '') => request(app).get(`/api/v1/announcements${qs}`).set('Authorization', auth(as));

beforeEach(() => {
  invalidateOrgTree();
  db.notes = [];
  db.users = [person(POSTER, 'USER'), person(READER, 'USER'), person(VIEWER, 'VIEWER')];
  db.grants = { [POSTER]: ['ANNOUNCEMENT_CREATE'] };
});

describe('announcements', () => {
  it('refuses a user without the permission on every write', async () => {
    const made = await post(POSTER, { title: 'Hello', body: '<p>Hi</p>' });
    const id = made.body.data.id;
    expect((await post(READER, { title: 'X', body: 'y' })).status).toBe(403);
    expect(
      (await request(app).patch(`/api/v1/announcements/${id}`).set('Authorization', auth(READER)).send({ title: 'Z' }))
        .status,
    ).toBe(403);
    expect(
      (await request(app).delete(`/api/v1/announcements/${id}`).set('Authorization', auth(READER))).status,
    ).toBe(403);
    expect(db.notes).toHaveLength(1);
    expect(db.notes[0].title).toBe('Hello');
  });

  it('removes a script tag, event handlers and unsafe links from the body', async () => {
    const res = await post(POSTER, {
      title: 'Notice <script>alert(1)</script>',
      body: '<p onclick="x()">Hi</p><script>alert(1)</script><a href="javascript:alert(1)">bad</a><a href="https://ok.test">ok</a><img src=x onerror=alert(1)>',
    });
    expect(res.status).toBe(201);
    expect(res.body.data.title).not.toContain('script');
    expect(res.body.data.body).not.toMatch(/<script|onclick|onerror|javascript:|<img/i);
    expect(res.body.data.body).toContain('<p>Hi</p>');
    expect(res.body.data.body).toContain('href="https://ok.test"');
    expect(res.body.data.body).toContain('rel="noopener noreferrer"');
  });

  it('sanitises on edit as well', async () => {
    const made = await post(POSTER, { title: 'T', body: '<p>one</p>' });
    const res = await request(app)
      .patch(`/api/v1/announcements/${made.body.data.id}`)
      .set('Authorization', auth(POSTER))
      .send({ body: '<p>two</p><script>x</script>' });
    expect(res.status).toBe(200);
    expect(res.body.data.body).toBe('<p>two</p>');
  });

  it('lets any active user, a Viewer included, read the list and one announcement', async () => {
    const made = await post(POSTER, { title: 'Hello', body: '<p>Hi</p>' });
    for (const as of [READER, VIEWER, POSTER]) {
      const res = await list(as);
      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(1);
      const one = await request(app)
        .get(`/api/v1/announcements/${made.body.data.id}`)
        .set('Authorization', auth(as));
      expect(one.status).toBe(200);
    }
  });

  it('returns the author as a safe user, never private fields', async () => {
    await post(POSTER, { title: 'Hello', body: '<p>Hi</p>' });
    const author = (await list(READER)).body.data[0].author;
    expect(author).toMatchObject({ id: POSTER, name: 'Poster One', employeeId: expect.any(String) });
    expect(JSON.stringify(author)).not.toMatch(/password|email|phone/i);
  });

  it('lists newest first with paging', async () => {
    for (const t of ['one', 'two', 'three']) await post(POSTER, { title: t, body: '<p>x</p>' });
    const first = await list(READER, '?limit=2');
    expect(first.body.data.map((a: any) => a.title)).toEqual(['three', 'two']);
    expect(first.body.meta).toMatchObject({ page: 1, limit: 2, total: 3, totalPage: 2 });
    expect((await list(READER, '?limit=2&page=2')).body.data.map((a: any) => a.title)).toEqual(['one']);
  });

  it('deletes and 404s afterwards', async () => {
    const made = await post(POSTER, { title: 'Hello', body: '<p>Hi</p>' });
    const url = `/api/v1/announcements/${made.body.data.id}`;
    expect((await request(app).delete(url).set('Authorization', auth(POSTER))).status).toBe(200);
    expect((await request(app).get(url).set('Authorization', auth(READER))).status).toBe(404);
  });

  it('refuses a request with no session', async () => {
    expect((await request(app).get('/api/v1/announcements')).status).toBe(401);
  });
});
