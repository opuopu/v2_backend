import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { db, fake } = vi.hoisted(() => {
  type Row = Record<string, any>;
  const db = {
    users: [] as Row[],
    members: {} as Record<string, { unitId: string; position: string }[]>,
    sources: [] as Row[],
    audits: [] as Row[],
  };
  let seq = 0;
  const id = () => `91000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
  const view = (r: Row) => ({ ...r, createdBy: { id: r.createdById, employeeId: 'E-1', fullName: 'Reg' } });
  const fake: Row = {
    user: {
      findUnique: async ({ where }: Row) => {
        const u = db.users.find((x) => x.id === where.id);
        return u
          ? {
              ...u,
              memberships: db.members[u.id] ?? [],
              toolPermissions: [],
              complaintManager: null,
            }
          : null;
      },
    },
    orgUnit: {
      findMany: async () => [
        { id: 'sales-dept', type: 'DEPARTMENT', departmentKind: 'SALES', parentId: null, isActive: true },
        { id: 'ops-dept', type: 'DEPARTMENT', departmentKind: 'OPERATION', parentId: null, isActive: true },
      ],
    },
    $transaction: async (fn: (tx: Row) => unknown) => fn(fake),
    auditLog: {
      create: async ({ data }: Row) => {
        db.audits.push(data);
        return { id: 1 };
      },
    },
    sheetSource: {
      findMany: async ({ skip = 0, take = 20 }: Row) =>
        [...db.sources]
          .sort((a, b) => b.month.getTime() - a.month.getTime())
          .slice(skip, skip + take)
          .map(view),
      count: async () => db.sources.length,
      findUnique: async ({ where }: Row) => db.sources.find((s) => s.month.getTime() === where.month.getTime()) ?? null,
      // With a filter: the current source. Without one: the newest month.
      findFirst: async ({ where }: Row) =>
        where
          ? (db.sources.find((s) => s.isCurrent === where.isCurrent) ?? null)
          : ([...db.sources].sort((x, y) => y.month.getTime() - x.month.getTime())[0] ?? null),
      updateMany: async ({ where, data }: Row) => {
        db.sources.filter((s) => s.isCurrent === where.isCurrent).forEach((s) => Object.assign(s, data));
        return { count: 1 };
      },
      create: async ({ data }: Row) => {
        const row = { id: id(), lastSyncAt: null, lastError: null, createdAt: new Date(), ...data };
        db.sources.push(row);
        return view(row);
      },
    },
  };
  return { db, fake };
});

vi.mock('../../src/lib/prisma', () => ({ prisma: fake }));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';

const p = (n: number) => `20000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ADMIN = p(1);
const SALES_HEAD = p(2);
const OPS_HEAD = p(3);
const MEMBER = p(4);
const VIEWER = p(5);

const SHEET_ID = 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6';
const LINK = `https://docs.google.com/spreadsheets/d/${SHEET_ID}/edit#gid=0`;

const auth = (userId: string) => `Bearer ${jwt.sign({ userId, sessionVersion: 0 }, 'test_access_secret')}`;
const person = (id: string, systemRole: string) => ({
  id,
  systemRole,
  accountStatus: 'ACTIVE',
  sessionVersion: 0,
  deletedAt: null,
});
const post = (as: string, body: object) =>
  request(app).post('/api/v1/sheet-sources').set('Authorization', auth(as)).send(body);
const list = (as: string) => request(app).get('/api/v1/sheet-sources').set('Authorization', auth(as));
const valid = { month: '2026-12', sheetLink: LINK, tabName: 'IncomeDelivered December 2026' };

beforeEach(() => {
  invalidateOrgTree();
  db.sources = [];
  db.audits = [];
  db.users = [
    person(ADMIN, 'SUPER_ADMIN'),
    person(SALES_HEAD, 'USER'),
    person(OPS_HEAD, 'USER'),
    person(MEMBER, 'USER'),
    person(VIEWER, 'VIEWER'),
  ];
  db.members = {
    [SALES_HEAD]: [{ unitId: 'sales-dept', position: 'HEAD' }],
    [OPS_HEAD]: [{ unitId: 'ops-dept', position: 'HEAD' }],
    [MEMBER]: [{ unitId: 'sales-dept', position: 'MEMBER' }],
  };
});

describe('sheet sources', () => {
  it('lets Super Admin and the Sales Head register and list', async () => {
    expect((await post(ADMIN, valid)).status).toBe(201);
    expect((await post(SALES_HEAD, { ...valid, month: '2027-01' })).status).toBe(201);
    const res = await list(SALES_HEAD);
    expect(res.status).toBe(200);
    expect(res.body.data.map((r: any) => r.tabName)).toHaveLength(2);
    expect(res.body.meta.total).toBe(2);
  });

  it('refuses everyone else on read and write, and the Viewer on write', async () => {
    for (const who of [OPS_HEAD, MEMBER, VIEWER]) {
      expect((await post(who, valid)).status).toBe(403);
      expect((await list(who)).status).toBe(403);
    }
    expect(db.sources).toHaveLength(0);
  });

  it('needs a login', async () => {
    expect((await request(app).get('/api/v1/sheet-sources')).status).toBe(401);
    expect((await request(app).post('/api/v1/sheet-sources').send(valid)).status).toBe(401);
  });

  it('keeps one current source and ends the previous one', async () => {
    await post(ADMIN, valid);
    await post(ADMIN, { ...valid, month: '2027-01', tabName: 'IncomeDelivered January 2027' });
    const current = db.sources.filter((s) => s.isCurrent);
    expect(current).toHaveLength(1);
    expect(current[0].tabName).toBe('IncomeDelivered January 2027');
    expect(db.sources).toHaveLength(2);
  });

  it('stores the spreadsheet id taken from the link and the first day of the month', async () => {
    const res = await post(ADMIN, valid);
    expect(res.body.data.spreadsheetId).toBe(SHEET_ID);
    expect(db.sources[0].month.toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect((await post(ADMIN, { ...valid, month: '2027-01', sheetLink: SHEET_ID })).body.data.spreadsheetId).toBe(
      SHEET_ID,
    );
  });

  it('reuses the spreadsheet of the newest month when the link is left out, since only the tab changes', async () => {
    await post(ADMIN, valid);
    const res = await post(ADMIN, { month: '2027-01', tabName: 'IncomeDelivered January 2027' });
    expect(res.status).toBe(201);
    expect(res.body.data.spreadsheetId).toBe(SHEET_ID);
    expect(db.sources.filter((s) => s.isCurrent)).toHaveLength(1);
  });

  it('asks for the link for the first month', async () => {
    const res = await post(ADMIN, { month: '2026-12', tabName: 'Tab' });
    expect(res.status).toBe(400);
    expect(res.body.message).toContain('first month');
    expect(db.sources).toHaveLength(0);
  });

  it('refuses a second source for the same month', async () => {
    await post(ADMIN, valid);
    expect((await post(ADMIN, valid)).status).toBe(409);
    expect(db.sources).toHaveLength(1);
  });

  it('rejects bad input', async () => {
    const bad = [
      { ...valid, month: '2026-13' },
      { ...valid, month: 'December' },
      { ...valid, sheetLink: 'https://evil.example.com/spreadsheets/d/' + SHEET_ID },
      { ...valid, sheetLink: 'http://docs.google.com/spreadsheets/d/' + SHEET_ID },
      { ...valid, sheetLink: 'not a link' },
      { ...valid, tabName: '   ' },
    ];
    for (const body of bad) expect((await post(ADMIN, body)).status).toBe(400);
    expect(db.sources).toHaveLength(0);
  });

  it('writes an audit row', async () => {
    await post(ADMIN, valid);
    expect(db.audits).toHaveLength(1);
    expect(db.audits[0]).toMatchObject({ entity: 'SHEET_SOURCE', action: 'CREATE', actorId: ADMIN });
  });
});
