import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { db, fake } = vi.hoisted(() => {
  type Row = Record<string, any>;
  const db = {
    users: [] as Row[],
    members: {} as Record<string, { unitId: string; position: string }[]>,
    units: [] as Row[],
    profiles: [] as Row[],
    stations: [] as Row[],
    assignments: [] as Row[],
    links: [] as Row[], // { id, assignmentId, profileId }
  };
  let seq = 0;
  const uid = () => `90000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
  const userRow = (id: string) => ({
    id,
    employeeId: `E-${id.slice(-3)}`,
    fullName: `User ${id.slice(-3)}`,
    designation: null,
    memberships: [],
  });
  const shape = (s: Row) => ({
    ...s,
    assignments: db.assignments
      .filter((a) => a.stationId === s.id)
      .map((a) => ({
        id: a.id,
        user: userRow(a.userId),
        profiles: db.links
          .filter((l) => l.assignmentId === a.id)
          .map((l) => ({ profile: db.profiles.find((p) => p.id === l.profileId) })),
      })),
  });
  const fake: Row = {
    user: {
      findUnique: async ({ where }: Row) => {
        const u = db.users.find((x) => x.id === where.id);
        return u
          ? { ...u, memberships: db.members[u.id] ?? [], toolPermissions: [], complaintManager: null }
          : null;
      },
      findMany: async ({ where }: Row) =>
        db.users
          .filter((u) => where.id.in.includes(u.id))
          .map((u) => ({ ...u, memberships: db.members[u.id] ?? [] })),
    },
    orgUnit: { findMany: async () => db.units },
    profile: {
      findMany: async ({ where }: Row) =>
        db.profiles.filter(
          (p) =>
            p.isActive === where.isActive &&
            where.OR.some((o: Row) => p.name.toLowerCase() === String(o.name.equals).toLowerCase()),
        ),
    },
    stationUpdate: {
      create: async ({ data }: Row) => {
        const row = { id: uid(), createdAt: new Date(), ...data };
        db.stations.push(row);
        return row;
      },
      findUnique: async ({ where }: Row) => db.stations.find((s) => s.id === where.id) ?? null,
      findUniqueOrThrow: async ({ where }: Row) => shape(db.stations.find((s) => s.id === where.id)!),
      findMany: async () => db.stations.map(shape),
      update: async ({ where, data }: Row) => Object.assign(db.stations.find((s) => s.id === where.id)!, data),
      delete: async ({ where }: Row) => {
        db.stations = db.stations.filter((s) => s.id !== where.id);
      },
      deleteMany: async () => {
        db.stations = [];
      },
    },
    stationAssignment: {
      create: async ({ data }: Row) => {
        if (db.assignments.some((a) => a.stationId === data.stationId && a.userId === data.userId)) {
          throw new Error('unique');
        }
        const row = { id: uid(), createdAt: new Date(), stationId: data.stationId, userId: data.userId };
        db.assignments.push(row);
        for (const p of data.profiles?.create ?? []) db.links.push({ id: uid(), assignmentId: row.id, profileId: p.profileId });
        return row;
      },
      findUnique: async ({ where }: Row) =>
        db.assignments.find(
          (a) => a.stationId === where.stationId_userId.stationId && a.userId === where.stationId_userId.userId,
        ) ?? null,
      findFirst: async ({ where }: Row) => db.assignments.find((a) => a.userId === where.userId) ?? null,
      delete: async ({ where }: Row) => {
        db.assignments = db.assignments.filter((a) => a.id !== where.id);
      },
      deleteMany: async ({ where }: Row = {}) => {
        db.assignments = where?.stationId ? db.assignments.filter((a) => a.stationId !== where.stationId) : [];
      },
    },
    stationAssignmentProfile: {
      createMany: async ({ data }: Row) => {
        for (const d of data) db.links.push({ id: uid(), ...d });
      },
      deleteMany: async ({ where }: Row = {}) => {
        if (!where) db.links = [];
        else if (where.assignmentId) db.links = db.links.filter((l) => l.assignmentId !== where.assignmentId);
        else {
          const ids = db.assignments.filter((a) => a.stationId === where.assignment.stationId).map((a) => a.id);
          db.links = db.links.filter((l) => !ids.includes(l.assignmentId));
        }
      },
    },
    $transaction: async (fn: (tx: Row) => Promise<unknown>) => {
      const snap = JSON.stringify([db.stations, db.assignments, db.links]);
      try {
        return await fn(fake);
      } catch (e) {
        [db.stations, db.assignments, db.links] = JSON.parse(snap).map((rows: Row[]) =>
          rows.map((r) => (r.createdAt ? { ...r, createdAt: new Date(r.createdAt) } : r)),
        );
        throw e;
      }
    },
  };
  return { db, fake };
});

vi.mock('../../src/lib/prisma', () => ({ prisma: fake }));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { clearJobs } from '../../src/jobs/registry';

const n = (k: number, p = 2) => `${p}0000000-0000-4000-8000-${String(k).padStart(12, '0')}`;
const SALES = n(1, 5);
const SALES_TEAM = n(2, 5);
const OPS = n(3, 5);
const OPS_TEAM = n(4, 5);
const P1 = n(1, 6);
const P2 = n(2, 6);

const SELLER = n(1);
const SELLER2 = n(2);
const HEAD = n(3); // head of the Sales department
const SA = n(4);
const OPSUSER = n(5);
const VIEWER = n(6);

const token = (id: string) => `Bearer ${jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret')}`;
const person = (id: string, systemRole = 'USER') => ({
  id,
  systemRole,
  accountStatus: 'ACTIVE',
  sessionVersion: 0,
  deletedAt: null,
});
const unit = (id: string, type: string, parentId: string | null, departmentKind: string | null = null) => ({
  id,
  type,
  departmentKind,
  parentId,
  isActive: true,
});
const api = (as: string) => ({
  get: (p = '') => request(app).get(`/api/v1/stations${p}`).set('Authorization', token(as)),
  post: (p: string, b: object = {}) => request(app).post(`/api/v1/stations${p}`).set('Authorization', token(as)).send(b),
  patch: (p: string, b: object) => request(app).patch(`/api/v1/stations${p}`).set('Authorization', token(as)).send(b),
  del: (p = '') => request(app).delete(`/api/v1/stations${p}`).set('Authorization', token(as)),
});
const form = (assignments: object[], over: object = {}) => ({ shift: 'MORNING', title: 'Morning desk', assignments, ...over });
const mine = (userId: string, profiles = 'app_one') => ({ userId, profiles });

beforeEach(() => {
  invalidateOrgTree();
  db.stations = [];
  db.assignments = [];
  db.links = [];
  db.units = [
    unit(SALES, 'DEPARTMENT', null, 'SALES'),
    unit(SALES_TEAM, 'TEAM', SALES),
    unit(OPS, 'DEPARTMENT', null, 'OPERATION'),
    unit(OPS_TEAM, 'TEAM', OPS),
  ];
  db.profiles = [
    { id: P1, name: 'app_one', isActive: true },
    { id: P2, name: 'app_two', isActive: true },
    { id: n(3, 6), name: 'app_old', isActive: false },
  ];
  db.users = [SELLER, SELLER2, HEAD, OPSUSER].map((id) => person(id));
  db.users.push(person(SA, 'SUPER_ADMIN'), person(VIEWER, 'VIEWER'));
  db.members = {
    [SELLER]: [{ unitId: SALES_TEAM, position: 'MEMBER' }],
    [SELLER2]: [{ unitId: SALES_TEAM, position: 'MEMBER' }],
    [HEAD]: [{ unitId: SALES, position: 'HEAD' }],
    [OPSUSER]: [{ unitId: OPS_TEAM, position: 'MEMBER' }],
  };
});

describe('create', () => {
  it('lets a Sales person create a station with only their own assignment', async () => {
    const res = await api(SELLER).post('/', form([mine(SELLER, 'app_one\napp_two')]));
    expect(res.status).toBe(201);
    expect(res.body.data.assignments[0].profiles.map((p: any) => p.name)).toEqual(['app_one', 'app_two']);
    expect(db.assignments).toHaveLength(1);
    expect(db.links).toHaveLength(2);
  });

  it('refuses a Sales person assigning someone else', async () => {
    expect((await api(SELLER).post('/', form([mine(SELLER2)]))).status).toBe(403);
    expect((await api(SELLER).post('/', form([mine(SELLER), mine(SELLER2)]))).status).toBe(403);
    expect(db.stations).toHaveLength(0);
  });

  it('lets a Sales head and a Super Admin assign several people', async () => {
    for (const as of [HEAD, SA]) {
      const res = await api(as).post('/', form([mine(SELLER), mine(SELLER2, 'app_two')]));
      expect(res.status).toBe(201);
    }
    expect(db.assignments).toHaveLength(4);
  });

  it('refuses operation staff, a Viewer, and assigning a non-Sales person', async () => {
    expect((await api(OPSUSER).post('/', form([mine(OPSUSER)]))).status).toBe(403);
    expect((await api(VIEWER).post('/', form([]))).status).toBe(403);
    expect((await api(HEAD).post('/', form([mine(OPSUSER)]))).status).toBe(400);
    expect(db.stations).toHaveLength(0);
  });

  it('refuses a second assignment for the same person on the same station', async () => {
    const res = await api(HEAD).post('/', form([mine(SELLER), mine(SELLER, 'app_two')]));
    expect(res.status).toBe(400);
    expect(db.stations).toHaveLength(0);
  });

  it('refuses unknown and inactive profile names and rolls back', async () => {
    const res = await api(SELLER).post('/', form([mine(SELLER, 'app_one, nope, app_old')]));
    expect(res.status).toBe(400);
    expect(res.body.message).toContain('nope');
    expect(res.body.message).toContain('app_old');
    expect(db.stations).toHaveLength(0);
  });

  it('matches profile names ignoring case and repeats', async () => {
    const res = await api(SELLER).post('/', form([mine(SELLER, 'APP_ONE\napp_one , App_Two')]));
    expect(res.status).toBe(201);
    expect(db.links).toHaveLength(2);
  });

  it('refuses a bad shift and a missing title', async () => {
    expect((await api(HEAD).post('/', form([], { shift: 'NOON' }))).status).toBe(400);
    expect((await api(HEAD).post('/', form([], { title: '  ' }))).status).toBe(400);
  });
});

describe('join and leave', () => {
  let stationId: string;
  beforeEach(async () => {
    stationId = (await api(HEAD).post('/', form([]))).body.data.id;
  });

  it('lets a Sales person join once, and refuses a second join', async () => {
    expect((await api(SELLER).post(`/${stationId}/join`, { profiles: 'app_one' })).status).toBe(200);
    const again = await api(SELLER).post(`/${stationId}/join`, { profiles: 'app_two' });
    expect(again.status).toBe(409);
    expect(db.assignments).toHaveLength(1);
  });

  it('refuses joining for operation staff, a Super Admin and a Viewer', async () => {
    for (const as of [OPSUSER, SA, VIEWER]) {
      expect((await api(as).post(`/${stationId}/join`, { profiles: 'app_one' })).status).toBe(403);
    }
  });

  it('404s a station that does not exist', async () => {
    expect((await api(SELLER).post(`/${n(99, 7)}/join`, { profiles: 'app_one' })).status).toBe(404);
  });

  it('leave removes the assignment and its profile links, and repeating is harmless', async () => {
    await api(SELLER).post(`/${stationId}/join`, { profiles: 'app_one, app_two' });
    expect((await api(SELLER).post(`/${stationId}/leave`)).status).toBe(200);
    expect(db.assignments).toHaveLength(0);
    expect(db.links).toHaveLength(0);
    expect((await api(SELLER).post(`/${stationId}/leave`)).status).toBe(200);
  });
});

describe('edit', () => {
  let stationId: string;
  beforeEach(async () => {
    stationId = (await api(HEAD).post('/', form([mine(SELLER), mine(SELLER2, 'app_two')]))).body.data.id;
  });

  it('lets a Sales person change only their own profiles', async () => {
    const res = await api(SELLER).patch(`/${stationId}`, form([mine(SELLER, 'app_two')], { title: 'Hacked', shift: 'NIGHT' }));
    expect(res.status).toBe(200);
    expect(db.stations[0]).toMatchObject({ title: 'Morning desk', shift: 'MORNING' });
    expect(db.assignments).toHaveLength(2);
    const own = db.assignments.find((a) => a.userId === SELLER)!;
    expect(db.links.filter((l) => l.assignmentId === own.id).map((l) => l.profileId)).toEqual([P2]);
  });

  it('refuses a Sales person editing someone else, or a station they are not on', async () => {
    expect((await api(SELLER).patch(`/${stationId}`, form([mine(SELLER2)]))).status).toBe(403);
    const other = (await api(HEAD).post('/', form([mine(SELLER2)]))).body.data.id;
    expect((await api(SELLER).patch(`/${other}`, form([mine(SELLER)]))).status).toBe(403);
  });

  it('lets a head replace the whole station', async () => {
    const res = await api(HEAD).patch(`/${stationId}`, form([mine(SELLER2, 'app_one')], { title: 'Night desk', shift: 'NIGHT' }));
    expect(res.status).toBe(200);
    expect(db.stations[0]).toMatchObject({ title: 'Night desk', shift: 'NIGHT' });
    expect(db.assignments.map((a) => a.userId)).toEqual([SELLER2]);
  });

  it('404s an unknown station', async () => {
    expect((await api(HEAD).patch(`/${n(99, 7)}`, form([]))).status).toBe(404);
  });
});

describe('delete and validate', () => {
  it('only a head or Super Admin deletes one station or all of them', async () => {
    const a = (await api(HEAD).post('/', form([mine(SELLER)]))).body.data.id;
    await api(HEAD).post('/', form([mine(SELLER2)]));
    expect((await api(SELLER).del(`/${a}`)).status).toBe(403);
    expect((await api(SELLER).del()).status).toBe(403);
    expect((await api(HEAD).del(`/${a}`)).status).toBe(200);
    expect(db.stations).toHaveLength(1);
    expect(db.assignments).toHaveLength(1);
    expect((await api(SA).del()).status).toBe(200);
    expect(db.stations).toHaveLength(0);
    expect(db.links).toHaveLength(0);
  });

  it('reports the pasted names that match no profile', async () => {
    const res = await api(SELLER).post('/validate-profiles', { value: 'app_one\nghost, APP_TWO' });
    expect(res.body.data.invalidNames).toEqual(['ghost']);
    expect((await api(OPSUSER).post('/validate-profiles', { value: 'x' })).status).toBe(403);
  });

  it('lists stations for any active user', async () => {
    await api(HEAD).post('/', form([mine(SELLER)]));
    for (const as of [SELLER, OPSUSER, VIEWER]) {
      const res = await api(as).get();
      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(1);
    }
    expect(JSON.stringify((await api(SELLER).get()).body)).not.toMatch(/email|password|phone/i);
  });
});

describe('shift reset job', () => {
  it('is registered by the station module at 07:00, 15:00 and 23:00 Dhaka time', async () => {
    clearJobs();
    vi.resetModules();
    await import('../../src/modules/Station/station.job');
    const { getJobs: jobs } = await import('../../src/jobs/registry');
    const job = jobs().find((j) => j.name === 'shiftReset')!;
    expect(job.cron).toBe('0 7,15,23 * * *');
    expect(job.tz ?? 'Asia/Dhaka').toBe('Asia/Dhaka');
    expect(job.singleton).toBe(true);
  });

  it('clears stations, assignments and their profile links together', async () => {
    await api(HEAD).post('/', form([mine(SELLER), mine(SELLER2, 'app_two')]));
    await api(HEAD).post('/', form([mine(SELLER)]));
    expect(db.stations).toHaveLength(2);
    const { shiftReset } = await import('../../src/modules/Station/station.job');
    await shiftReset();
    expect(db.stations).toHaveLength(0);
    expect(db.assignments).toHaveLength(0);
    expect(db.links).toHaveLength(0);
  });

  it('leaves everything in place when the clear fails part way', async () => {
    await api(HEAD).post('/', form([mine(SELLER)]));
    const original = fake.stationUpdate.deleteMany;
    fake.stationUpdate.deleteMany = async () => {
      throw new Error('db down');
    };
    const { shiftReset } = await import('../../src/modules/Station/station.job');
    await expect(shiftReset()).rejects.toThrow('db down');
    fake.stationUpdate.deleteMany = original;
    expect(db.stations).toHaveLength(1);
    expect(db.assignments).toHaveLength(1);
    expect(db.links).toHaveLength(1);
  });
});

