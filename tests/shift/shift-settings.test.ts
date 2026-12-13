import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { db, fake } = vi.hoisted(() => {
  type Row = Record<string, any>;
  const db = { users: [] as Row[], units: [] as Row[], shifts: [] as Row[], audits: [] as Row[] };
  let seq = 0;
  const id = () => `90000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
  const matches = (row: Row, where: Row): boolean =>
    Object.entries(where).every(([k, v]) => {
      if (k === 'NOT') return !matches(row, v);
      if (v && typeof v === 'object' && 'equals' in v) return String(row[k]).toLowerCase() === v.equals.toLowerCase();
      return (row[k] ?? null) === v;
    });
  const pick = (r: Row) => ({ id: r.id, name: r.name, startTime: r.startTime, endTime: r.endTime, isActive: r.isActive });
  const sorted = () =>
    [...db.shifts].sort((a, b) => a.startTime.localeCompare(b.startTime) || a.name.localeCompare(b.name));
  const fake: Row = {
    user: {
      findUnique: async ({ where }: Row) => {
        const u = db.users.find((x) => x.id === where.id);
        return u ? { toolPermissions: [], complaintManager: null, ...u } : null;
      },
    },
    orgUnit: { findMany: async () => db.units },
    shift: {
      findMany: async ({ where }: Row = {}) => sorted().filter((s) => matches(s, where ?? {})).map(pick),
      findFirst: async ({ where }: Row) => {
        const r = db.shifts.find((s) => matches(s, where));
        return r ? pick(r) : null;
      },
      findUnique: async ({ where }: Row) => {
        const r = db.shifts.find((s) => s.id === where.id);
        return r ? pick(r) : null;
      },
      create: async ({ data }: Row) => {
        const row = { id: id(), isActive: true, ...data };
        db.shifts.push(row);
        return pick(row);
      },
      update: async ({ where, data }: Row) => {
        const r = db.shifts.find((s) => s.id === where.id)!;
        Object.assign(r, data);
        return pick(r);
      },
    },
    auditLog: {
      create: async ({ data }: Row) => {
        db.audits.push({ id: id(), ...data });
        return { id: 'a' };
      },
    },
    $transaction: async (fn: (tx: Row) => Promise<unknown>) => fn(fake),
  };
  return { db, fake };
});

vi.mock('../../src/lib/prisma', () => ({ prisma: fake }));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { currentShiftId } from '../../src/modules/Shift/shift.service';

const p = (n: number) => `20000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const u = (n: number) => `40000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const s = (n: number) => `30000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const SALES_DEPT = u(1);
const SALES_TEAM = u(2);
const OPS_DEPT = u(3);
const OPS_LINE = u(4);
const OPS_TEAM = u(5);
const BDT_DEPT = u(6);

const SA = p(1);
const SALES_MANAGER = p(2);
const SALES_LEAD = p(3);
const SALES_MEMBER = p(4);
const OPS_MANAGER = p(5);
const OPS_LEAD = p(6);
const OPS_MEMBER = p(7);
const VIEWER = p(8);
const BDT_MANAGER = p(9);
const NO_UNIT = p(10);

const auth = (userId: string) => `Bearer ${jwt.sign({ userId, sessionVersion: 0 }, 'test_access_secret')}`;
const person = (id: string, systemRole: string, memberships: { unitId: string; position: string }[] = []) => ({
  id,
  systemRole,
  accountStatus: 'ACTIVE',
  sessionVersion: 0,
  deletedAt: null,
  memberships,
});
const unit = (id: string, type: string, departmentKind: string | null, parentId: string | null) => ({
  id,
  type,
  departmentKind,
  parentId,
  isActive: true,
});
const shift = (n: number, name: string, startTime: string, endTime: string, isActive = true) => ({
  id: s(n),
  name,
  startTime,
  endTime,
  isActive,
});

const list = (as: string, qs = '') => request(app).get(`/api/v1/shifts${qs}`).set('Authorization', auth(as));
const post = (as: string, body: object) =>
  request(app).post('/api/v1/shifts').set('Authorization', auth(as)).send(body);
const patch = (as: string, id: string, body: object) =>
  request(app).patch(`/api/v1/shifts/${id}`).set('Authorization', auth(as)).send(body);

// Asia/Dhaka is UTC+6: 18:30 there is 12:30 UTC.
const dhaka = (hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number);
  return new Date(Date.UTC(2026, 11, 7, h - 6, m));
};

const TECHNICAL = /prisma|zod|validation error|invalid|expected|regex|constraint|P20\d\d/i;

beforeEach(() => {
  invalidateOrgTree();
  db.audits = [];
  db.units = [
    unit(SALES_DEPT, 'DEPARTMENT', 'SALES', null),
    unit(SALES_TEAM, 'TEAM', null, SALES_DEPT),
    unit(OPS_DEPT, 'DEPARTMENT', 'OPERATION', null),
    unit(OPS_LINE, 'SERVICE_LINE', null, OPS_DEPT),
    unit(OPS_TEAM, 'TEAM', null, OPS_LINE),
    unit(BDT_DEPT, 'DEPARTMENT', 'BDT', null),
  ];
  db.users = [
    person(SA, 'SUPER_ADMIN'),
    person(SALES_MANAGER, 'USER', [{ unitId: SALES_DEPT, position: 'MANAGER' }]),
    person(SALES_LEAD, 'USER', [{ unitId: SALES_TEAM, position: 'HEAD' }]),
    person(SALES_MEMBER, 'USER', [{ unitId: SALES_TEAM, position: 'MEMBER' }]),
    person(OPS_MANAGER, 'USER', [{ unitId: OPS_LINE, position: 'HEAD' }]),
    person(OPS_LEAD, 'USER', [{ unitId: OPS_TEAM, position: 'HEAD' }]),
    person(OPS_MEMBER, 'USER', [{ unitId: OPS_TEAM, position: 'MEMBER' }]),
    person(VIEWER, 'VIEWER', [{ unitId: SALES_DEPT, position: 'MANAGER' }]),
    person(BDT_MANAGER, 'USER', [{ unitId: BDT_DEPT, position: 'MANAGER' }]),
    person(NO_UNIT, 'USER'),
  ];
  db.shifts = [
    shift(1, 'Morning', '10:00', '18:00'),
    shift(2, 'Evening', '18:00', '02:00'),
    shift(3, 'Night', '02:00', '10:00'),
    shift(4, 'Old', '12:00', '20:00', false),
  ];
});

afterEach(() => {
  vi.useRealTimers();
});

describe('shift times: reading', () => {
  it('needs a session', async () => {
    expect((await request(app).get('/api/v1/shifts')).status).toBe(401);
    expect((await request(app).post('/api/v1/shifts').send({ name: 'X', startTime: '01:00', endTime: '02:00' })).status).toBe(401);
  });

  it.each([
    ['Sales member', SALES_MEMBER],
    ['Ops member', OPS_MEMBER],
    ['Viewer', VIEWER],
    ['person in no unit', NO_UNIT],
  ])('lists the active shifts for a %s', async (_l, as) => {
    const res = await list(as);
    expect(res.status).toBe(200);
    expect(res.body.data.map((x: any) => x.name)).toEqual(['Night', 'Morning', 'Evening']);
    expect(Object.keys(res.body.data[0]).sort()).toEqual(['endTime', 'id', 'isActive', 'isCurrent', 'name', 'startTime']);
  });

  it('shows switched-off shifts only to the people who edit the list', async () => {
    const names = async (as: string) => (await list(as, '?includeInactive=true')).body.data.map((x: any) => x.name);
    expect(await names(SA)).toContain('Old');
    expect(await names(SALES_MANAGER)).toContain('Old');
    expect(await names(SALES_MEMBER)).not.toContain('Old');
    expect(await names(SALES_LEAD)).not.toContain('Old');
    expect(await names(VIEWER)).not.toContain('Old');
  });

  it('marks the shift running now in Asia/Dhaka, across midnight', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const currentAt = async (hhmm: string) => {
      vi.setSystemTime(dhaka(hhmm));
      const res = await list(SALES_MEMBER);
      return res.body.data.filter((x: any) => x.isCurrent).map((x: any) => x.name);
    };
    expect(await currentAt('10:00')).toEqual(['Morning']);
    expect(await currentAt('17:59')).toEqual(['Morning']);
    expect(await currentAt('18:00')).toEqual(['Evening']);
    expect(await currentAt('23:59')).toEqual(['Evening']);
    expect(await currentAt('00:30')).toEqual(['Evening']);
    expect(await currentAt('01:59')).toEqual(['Evening']);
    expect(await currentAt('02:00')).toEqual(['Night']);
  });

  it('works out the running shift: gaps, overlaps and switched-off shifts', () => {
    const rows = [
      shift(1, 'Day', '09:00', '17:00'),
      shift(2, 'Late', '16:00', '01:00'),
      shift(3, 'Off', '00:00', '23:59', false),
    ];
    expect(currentShiftId(rows, dhaka('09:00'))).toBe(s(1));
    expect(currentShiftId(rows, dhaka('16:30'))).toBe(s(2)); // overlap: the one that started last
    expect(currentShiftId(rows, dhaka('00:59'))).toBe(s(2));
    expect(currentShiftId(rows, dhaka('01:00'))).toBeNull(); // the end minute is outside the shift
    expect(currentShiftId(rows, dhaka('05:00'))).toBeNull();
    expect(currentShiftId([], dhaka('05:00'))).toBeNull();
  });
});

describe('shift times: who may change them', () => {
  it.each([
    ['Sales member', SALES_MEMBER],
    ['Sales Lead', SALES_LEAD],
    ['Ops Manager', OPS_MANAGER],
    ['Ops Lead', OPS_LEAD],
    ['Ops member', OPS_MEMBER],
    ['BDT Manager', BDT_MANAGER],
    ['person in no unit', NO_UNIT],
    ['Viewer (even as Sales Manager)', VIEWER],
  ])('refuses a %s on every write', async (_l, as) => {
    const before = JSON.stringify(db.shifts);
    const results = [
      await post(as, { name: 'Extra', startTime: '08:00', endTime: '12:00' }),
      await patch(as, s(2), { startTime: '19:00' }),
      await patch(as, s(2), { name: 'Late' }),
      await patch(as, s(2), { isActive: false }),
      await patch(as, s(4), { isActive: true }),
      // A bad body or an unknown id must not change the answer.
      await post(as, { name: '' }),
      await patch(as, s(99), { name: 'Late' }),
    ];
    for (const res of results) {
      expect(res.status).toBe(403);
      expect(res.body.success).toBe(false);
      expect(res.body.message).not.toMatch(TECHNICAL);
    }
    expect(JSON.stringify(db.shifts)).toBe(before);
    expect(db.audits).toHaveLength(0);
  });

  it.each([
    ['Super Admin', SA],
    ['Sales Manager', SALES_MANAGER],
  ])('lets a %s create, update and switch off', async (_l, as) => {
    const created = await post(as, { name: '  Split  ', startTime: '06:00', endTime: '09:30' });
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({ name: 'Split', startTime: '06:00', endTime: '09:30', isActive: true });

    const changed = await patch(as, s(2), { startTime: '19:00', endTime: '03:00' });
    expect(changed.status).toBe(200);
    const evening = (await list(SALES_MEMBER)).body.data.find((x: any) => x.id === s(2));
    expect(evening).toMatchObject({ name: 'Evening', startTime: '19:00', endTime: '03:00' });

    const off = await patch(as, s(1), { isActive: false });
    expect(off.status).toBe(200);
    expect(off.body.data.isActive).toBe(false);
    expect((await list(SALES_MEMBER)).body.data.map((x: any) => x.id)).not.toContain(s(1));
    expect(db.shifts).toHaveLength(5); // switched off, never deleted

    const on = await patch(as, s(1), { isActive: true });
    expect(on.body.data.isActive).toBe(true);
  });

  it('there is no delete route', async () => {
    const res = await request(app).delete(`/api/v1/shifts/${s(1)}`).set('Authorization', auth(SA));
    expect(res.status).toBe(404);
    expect(db.shifts).toHaveLength(4);
  });
});

describe('shift times: checks', () => {
  it.each([
    ['24:00', '10:00'],
    ['9:00', '10:00'],
    ['09:60', '10:00'],
    ['09:00', '6pm'],
    ['09:00', ''],
    ['09:00:00', '10:00'],
    [900, '10:00'],
    ['09:00', null],
  ])('refuses a bad time (%s to %s)', async (startTime, endTime) => {
    const res = await post(SA, { name: 'Bad', startTime, endTime });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('Use a time like 18:00.');
    const upd = await patch(SA, s(1), { startTime, endTime });
    expect(upd.status).toBe(400);
    expect(upd.body.message).toBe('Use a time like 18:00.');
    expect(db.shifts).toHaveLength(4);
    expect(db.shifts[0]).toMatchObject({ startTime: '10:00', endTime: '18:00' });
    expect(db.audits).toHaveLength(0);
  });

  it('refuses a missing or empty name, missing times and unknown fields in plain words', async () => {
    const bad = [
      await post(SA, { startTime: '09:00', endTime: '10:00' }),
      await post(SA, { name: '   ', startTime: '09:00', endTime: '10:00' }),
      await post(SA, { name: 'x'.repeat(61), startTime: '09:00', endTime: '10:00' }),
      await post(SA, { name: 'Split' }),
      await post(SA, { name: 'Split', startTime: '09:00', endTime: '10:00', id: s(50) }),
      await post(SA, { name: 'Split', startTime: '09:00', endTime: '10:00', isActive: false }),
      await patch(SA, s(1), {}),
      await patch(SA, s(1), { isActive: 'no' }),
      await patch(SA, s(1), { createdAt: '2020-01-01' }),
    ];
    for (const res of bad) {
      expect(res.status).toBe(400);
      expect(res.body.message).not.toMatch(TECHNICAL);
      expect(res.body.message.length).toBeGreaterThan(5);
    }
    expect(db.shifts).toHaveLength(4);
    expect(db.audits).toHaveLength(0);
  });

  it('refuses the same start and end', async () => {
    const res = await post(SA, { name: 'Zero', startTime: '09:00', endTime: '09:00' });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('Start and End cannot be the same time.');
    // An update that makes them equal with the stored value is refused too.
    expect((await patch(SA, s(1), { endTime: '10:00' })).status).toBe(400);
    expect(db.shifts[0].endTime).toBe('18:00');
  });

  it('refuses a duplicate name, ignoring case', async () => {
    const res = await post(SA, { name: 'evening', startTime: '09:00', endTime: '10:00' });
    expect(res.status).toBe(409);
    expect(res.body.message).toBe('A shift with this name already exists. Use another name.');
    expect((await post(SALES_MANAGER, { name: ' Old ', startTime: '09:00', endTime: '10:00' })).status).toBe(409); // switched-off names count
    expect((await patch(SA, s(1), { name: 'NIGHT' })).status).toBe(409);
    expect((await patch(SA, s(1), { name: 'morning' })).status).toBe(200); // its own name in another case
    expect(db.shifts).toHaveLength(4);
  });

  it('turns a unique-index refusal into the same friendly message', async () => {
    const original = fake.shift.create;
    fake.shift.create = async () => {
      throw Object.assign(new Error('Unique constraint failed on the fields: (`name`)'), { code: 'P2002' });
    };
    try {
      const res = await post(SA, { name: 'Race', startTime: '09:00', endTime: '10:00' });
      expect(res.status).toBe(409);
      expect(res.body.message).toBe('A shift with this name already exists. Use another name.');
    } finally {
      fake.shift.create = original;
    }
  });

  it('accepts an overnight shift', async () => {
    const res = await post(SALES_MANAGER, { name: 'Graveyard', startTime: '22:00', endTime: '06:00' });
    expect(res.status).toBe(201);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(dhaka('03:00'));
    const rows = (await list(SALES_MEMBER)).body.data;
    expect(rows.find((x: any) => x.name === 'Graveyard').isCurrent).toBe(false); // Night started later
    vi.setSystemTime(dhaka('01:00'));
    // Evening (18:00) started before Graveyard (22:00), so Graveyard is the current one.
    expect((await list(SALES_MEMBER)).body.data.find((x: any) => x.isCurrent).name).toBe('Graveyard');
  });

  it('answers not found for an unknown or malformed id', async () => {
    for (const id of [s(99), 'abc']) {
      const res = await patch(SA, id, { name: 'X' });
      expect(res.status).toBe(404);
      expect(res.body.message).toBe('Shift not found. Reload and try again.');
    }
  });
});

describe('shift times: audit', () => {
  it('writes a SHIFT CREATE row with the actor', async () => {
    const res = await post(SALES_MANAGER, { name: 'Split', startTime: '06:00', endTime: '09:30' });
    expect(db.audits).toHaveLength(1);
    expect(db.audits[0]).toMatchObject({
      entity: 'SHIFT',
      entityId: res.body.data.id,
      action: 'CREATE',
      actorId: SALES_MANAGER,
      changes: { before: null, after: { name: 'Split', startTime: '06:00', endTime: '09:30', isActive: true } },
    });
  });

  it('writes a SHIFT UPDATE row with only the fields that changed', async () => {
    await patch(SA, s(2), { name: 'Evening', startTime: '19:00' });
    expect(db.audits).toHaveLength(1);
    expect(db.audits[0]).toMatchObject({ entity: 'SHIFT', entityId: s(2), action: 'UPDATE', actorId: SA });
    expect(db.audits[0].changes).toEqual({ before: { startTime: '18:00' }, after: { startTime: '19:00' } });

    await patch(SALES_MANAGER, s(2), { isActive: false });
    expect(db.audits).toHaveLength(2);
    expect(db.audits[1]).toMatchObject({ action: 'UPDATE', actorId: SALES_MANAGER });
    expect(db.audits[1].changes).toEqual({ before: { isActive: true }, after: { isActive: false } });
  });

  it('writes nothing when nothing changed or the change was refused', async () => {
    expect((await patch(SA, s(2), { name: 'Evening', startTime: '18:00', isActive: true })).status).toBe(200);
    await patch(SA, s(2), { name: 'Morning' });
    await patch(SA, s(2), { startTime: '25:00' });
    await patch(SALES_LEAD, s(2), { startTime: '19:00' });
    expect(db.audits).toHaveLength(0);
  });
});
