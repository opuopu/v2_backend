import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { db, fake, broadcastMock } = vi.hoisted(() => {
  type Row = Record<string, any>;
  const db = {
    users: [] as Row[],
    grants: {} as Record<string, string[]>,
    members: {} as Record<string, { unitId: string; position: string }[]>,
    units: [] as Row[],
    profiles: [] as Row[],
    entries: [] as Row[],
    activities: [] as Row[],
    sellers: [] as string[], // user ids in the profile's sales team
    sellerWhere: null as Row | null,
    notes: [] as Row[],
    lastWhere: null as Row | null,
  };
  let seq = 0;
  const uid = () => `90000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
  const userRow = (id: string | null) =>
    id ? { id, employeeId: `E-${id.slice(-3)}`, fullName: `User ${id.slice(-3)}`, designation: null, memberships: [] } : null;
  const shape = (e: Row) => ({
    ...e,
    profile: db.profiles.find((p) => p.id === e.profileId) ?? null,
    createdBy: userRow(e.createdById),
    tlCheckedBy: userRow(e.tlCheckedById),
    doneBy: userRow(e.doneById),
  });
  const fake: Row = {
    user: {
      findUnique: async ({ where }: Row) => {
        const u = db.users.find((x) => x.id === where.id);
        return u
          ? {
              ...u,
              memberships: db.members[u.id] ?? [],
              toolPermissions: (db.grants[u.id] ?? []).map((permission) => ({ permission })),
              complaintManager: null,
            }
          : null;
      },
    },
    orgUnit: { findMany: async () => db.units },
    profile: { findUnique: async ({ where }: Row) => db.profiles.find((p) => p.id === where.id) ?? null },
    // A Sales request needs its order in the portal (ADR 0026); none is here.
    project: { findUnique: async () => null },
    membership: {
      findMany: async ({ where }: Row) => {
        db.sellerWhere = where;
        return db.sellers.map((userId) => ({ userId }));
      },
    },
    updateSheetEntry: {
      create: async ({ data }: Row) => {
        const row = { id: uid(), createdAt: new Date(), reference: null, tlCheckedById: null, tlCheckedAt: null, doneById: null, sentAt: null, editedAt: null, ...data };
        db.entries.push(row);
        return shape(row);
      },
      findUnique: async ({ where }: Row) => db.entries.find((e) => e.id === where.id) ?? null,
      // { AND: [{ id }, scope] }: the scope limits a Sales person to their team's profiles (ADR 0025).
      findFirst: async ({ where, select }: Row) => {
        const [{ id }, scope] = where.AND;
        const row = db.entries.find((e) => e.id === id);
        const teams: string[] | undefined = scope?.profile?.salesTeamId?.in;
        if (!row || (teams && !teams.includes(db.profiles.find((p) => p.id === row.profileId)?.salesTeamId))) return null;
        return select?.createdBy ? shape(row) : row;
      },
      update: async ({ where, data }: Row) => {
        const row = db.entries.find((e) => e.id === where.id)!;
        Object.assign(row, data);
        return shape(row);
      },
      delete: async ({ where }: Row) => {
        db.entries = db.entries.filter((e) => e.id !== where.id);
      },
      findMany: async ({ where }: Row) => {
        db.lastWhere = where.AND ? where.AND[0] : where;
        return db.entries.map(shape);
      },
      count: async () => db.entries.length,
    },
    updateActivity: {
      create: async ({ data }: Row) => {
        const row = { id: BigInt(db.activities.length + 1), createdAt: new Date(), content: null, meta: null, ...data };
        db.activities.push(row);
        return { ...row, actor: userRow(row.actorId) };
      },
      findMany: async ({ where }: Row) =>
        db.activities.filter((a) => a.entryId === where.entryId).map((a) => ({ ...a, actor: userRow(a.actorId) })),
    },
    notification: {
      createManyAndReturn: async ({ data }: Row) =>
        data.map((d: Row) => {
          const row = { id: BigInt(db.notes.length + 1), createdAt: new Date(), ...d };
          db.notes.push(row);
          return row;
        }),
    },
    $transaction: async (fn: (tx: Row) => Promise<unknown>) => fn(fake),
  };
  return { db, fake, broadcastMock: vi.fn(async () => undefined) };
});

vi.mock('../../src/lib/prisma', () => ({ prisma: fake }));
vi.mock('../../src/lib/realtime', () => ({
  broadcast: broadcastMock,
  disconnect: vi.fn(),
  personalChannel: (id: string) => `personal:${id}`,
}));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';

const n = (k: number, p = 2) => `${p}0000000-0000-4000-8000-${String(k).padStart(12, '0')}`;
const SALES = n(1, 5);
const SALES_TEAM = n(2, 5);
const OPS = n(3, 5);
const LINE = n(4, 5);
const TEAM = n(5, 5);
const LINE2 = n(6, 5);
const PROFILE = n(1, 6);

const WRITER = n(1); // operation member with the create grant
const WRITER2 = n(2); // another operation member with the create grant
const LEAD = n(3); // head of TEAM with the TL check grant
const OTHER_LEAD = n(4); // head of a different line with the TL check grant
const DONER = n(5); // holds the done grant
const SELLER = n(6); // sales member
const SA = n(7); // super admin with the create grant
const VIEWER = n(8);
const PLAIN = n(9); // operation member, no grants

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

const body = (over: Record<string, unknown> = {}) => ({
  profileId: PROFILE,
  clientName: 'Acme',
  orderNumber: 'ORD-1',
  updateTo: 'ORDER_PAGE_UPDATE',
  message: '<p>Work started</p>',
  ...over,
});
const api = (as: string | null) => {
  const auth = (r: request.Test) => (as ? r.set('Authorization', token(as)) : r);
  return {
    get: (p: string) => auth(request(app).get(`/api/v1/update-sheet${p}`)),
    post: (p: string, b: object = {}) => auth(request(app).post(`/api/v1/update-sheet${p}`)).send(b),
    patch: (p: string, b: object) => auth(request(app).patch(`/api/v1/update-sheet${p}`)).send(b),
    del: (p: string) => auth(request(app).delete(`/api/v1/update-sheet${p}`)),
  };
};
const seedEntry = (over: Record<string, unknown> = {}) => {
  const e = {
    id: n(Math.floor(Math.random() * 1e6) + 100, 7),
    clientName: 'Acme',
    orderNumber: 'ORD-1',
    message: '<p>x</p>',
    attachments: null,
    opsComment: null,
    salesComment: null,
    updateTo: 'ORDER_PAGE_UPDATE',
    profileId: PROFILE,
    teamId: TEAM,
    serviceLineId: LINE,
    createdById: WRITER,
    createdAt: new Date(),
    reference: null,
    tlCheckedById: null,
    tlCheckedAt: null,
    doneById: null,
    sentAt: null,
    editedAt: null,
    ...over,
  };
  db.entries.push(e);
  return e;
};

beforeEach(() => {
  invalidateOrgTree();
  broadcastMock.mockClear();
  db.entries = [];
  db.activities = [];
  db.notes = [];
  db.sellers = [SELLER];
  db.sellerWhere = null;
  db.lastWhere = null;
  db.units = [
    unit(SALES, 'DEPARTMENT', null, 'SALES'),
    unit(SALES_TEAM, 'TEAM', SALES),
    unit(OPS, 'DEPARTMENT', null, 'OPERATION'),
    unit(LINE, 'SERVICE_LINE', OPS),
    unit(TEAM, 'TEAM', LINE),
    unit(LINE2, 'SERVICE_LINE', OPS),
  ];
  db.profiles = [{ id: PROFILE, name: 'app_oreo_fiverr', isActive: true, salesTeamId: SALES_TEAM, holds: [{ userId: SELLER }] }];
  db.users = [WRITER, WRITER2, LEAD, OTHER_LEAD, DONER, SELLER, VIEWER, PLAIN].map((id) =>
    person(id, id === VIEWER ? 'VIEWER' : 'USER'),
  );
  db.users.push(person(SA, 'SUPER_ADMIN'));
  db.members = {
    [WRITER]: [{ unitId: TEAM, position: 'MEMBER' }],
    [WRITER2]: [{ unitId: TEAM, position: 'MEMBER' }],
    [LEAD]: [{ unitId: TEAM, position: 'HEAD' }],
    [OTHER_LEAD]: [{ unitId: LINE2, position: 'HEAD' }],
    [DONER]: [{ unitId: TEAM, position: 'MEMBER' }],
    [PLAIN]: [{ unitId: TEAM, position: 'MEMBER' }],
    [SELLER]: [{ unitId: SALES_TEAM, position: 'MEMBER' }],
  };
  db.grants = {
    [WRITER]: ['UPDATE_SHEET_CREATE'],
    [WRITER2]: ['UPDATE_SHEET_CREATE'],
    [LEAD]: ['UPDATE_SHEET_TL_CHECK'],
    [OTHER_LEAD]: ['UPDATE_SHEET_TL_CHECK'],
    [DONER]: ['UPDATE_SHEET_DONE'],
    [SA]: ['UPDATE_SHEET_CREATE', 'UPDATE_SHEET_TL_CHECK', 'UPDATE_SHEET_DONE'],
  };
});

describe('create', () => {
  it('refuses a request with no session', async () => {
    expect((await api(null).post('/', body())).status).toBe(401);
  });

  it('refuses people with no scope and no grant, and a Viewer', async () => {
    for (const as of [PLAIN, DONER]) expect((await api(as).post('/', body())).status).toBe(403);
    expect((await api(VIEWER).post('/', body())).status).toBe(403);
    expect(db.entries).toHaveLength(0);
  });

  it('lets a Sales member and a head create without a grant (client decision 2026-11-26)', async () => {
    expect((await api(LEAD).post('/', body())).status).toBe(201);
    // A Sales member needs no grant and no station update (ADR 0026); the entry data is then checked.
    expect((await api(SELLER).post('/', body())).status).toBe(400);
    // ADR 0102: a profile they do not hold does not exist for them.
    db.profiles[0].holds = [];
    expect((await api(SELLER).post('/', body())).status).toBe(404);
  });

  it('saves the entry with its team and line, logs the activity and notifies sellers after commit', async () => {
    const res = await api(WRITER).post('/', body());
    expect(res.status).toBe(201);
    expect(db.entries[0]).toMatchObject({ teamId: TEAM, serviceLineId: LINE, createdById: WRITER, orderNumber: 'ORD-1' });
    expect(db.activities.map((a) => a.type)).toEqual(['ENTRY_CREATED']);
    expect(db.notes).toHaveLength(1);
    expect(db.notes[0]).toMatchObject({ recipientId: SELLER, type: 'UPDATE_SHEET_CREATED' });
    // The sellers are the people in the sales team that holds the profile (ADR 0025).
    expect(db.sellerWhere).toMatchObject({ unit: { salesProfiles: { some: { id: db.entries[0].profileId } } } });
    expect(broadcastMock).toHaveBeenCalledTimes(1);
  });

  it('never returns email, phone or password hash', async () => {
    const res = await api(WRITER).post('/', body());
    expect(JSON.stringify(res.body)).not.toMatch(/email|passwordHash|password|phone/i);
    expect(res.body.data.createdBy).toMatchObject({ id: WRITER, employeeId: expect.any(String) });
  });

  it('removes scripts from the message and refuses restricted words', async () => {
    const ok = await api(WRITER).post('/', body({ message: '<p>Hi</p><script>alert(1)</script>' }));
    expect(ok.body.data.message).toBe('<p>Hi</p>');
    expect((await api(WRITER).post('/', body({ message: '<p>Send me your WhatsApp</p>' }))).status).toBe(400);
  });

  it('refuses a message over 2500 characters', async () => {
    expect((await api(WRITER).post('/', body({ message: `<p>${'a'.repeat(2501)}</p>` }))).status).toBe(400);
  });

  it('needs an attachment for a DELIVERY update, and only the caller own upload', async () => {
    expect((await api(WRITER).post('/', body({ updateTo: 'DELIVERY' }))).status).toBe(400);
    const others = `UPDATE_SHEET_ATTACHMENT/${WRITER2}/${n(1, 8)}-proof.pdf`;
    expect((await api(WRITER).post('/', body({ updateTo: 'DELIVERY', attachments: others }))).status).toBe(400);
    const own = `UPDATE_SHEET_ATTACHMENT/${WRITER}/${n(1, 8)}-proof.pdf`;
    expect((await api(WRITER).post('/', body({ updateTo: 'DELIVERY', attachments: own }))).status).toBe(201);
  });

  it('refuses an unknown or inactive profile', async () => {
    expect((await api(WRITER).post('/', body({ profileId: n(9, 6) }))).status).toBe(404);
    db.profiles[0].isActive = false;
    expect((await api(WRITER).post('/', body())).status).toBe(400);
  });
});

describe('no station-update gate (ADR 0026)', () => {
  it('lets a sales user with no station read and act', async () => {
    const e = seedEntry();
    expect((await api(SELLER).get('/')).status).toBe(200);
    expect((await api(SELLER).get(`/${e.id}/activities`)).status).toBe(200);
    expect((await api(SELLER).post(`/${e.id}/sales-note`, { note: 'late' })).status).toBe(200);
  });

  it('still lets operation staff and a Viewer read', async () => {
    expect((await api(PLAIN).get('/')).status).toBe(200);
    expect((await api(VIEWER).get('/')).status).toBe(200);
  });
});

describe('edit and delete', () => {
  it('lets the writer, a Super Admin or a TL-check holder with the create grant change an entry', async () => {
    const e = seedEntry();
    expect((await api(WRITER).patch(`/${e.id}`, body({ clientName: 'Acme 2' }))).status).toBe(200);
    expect(db.entries[0].clientName).toBe('Acme 2');
    expect(db.entries[0].editedAt).toBeInstanceOf(Date);
    expect((await api(SA).patch(`/${e.id}`, body())).status).toBe(200);
    expect(db.activities.filter((a) => a.type === 'ENTRY_UPDATED')).toHaveLength(2);
  });

  it('refuses another writer without scope, and everyone else', async () => {
    const e = seedEntry();
    for (const as of [WRITER2, PLAIN, DONER]) {
      expect((await api(as).patch(`/${e.id}`, body())).status).toBe(403);
      expect((await api(as).del(`/${e.id}`)).status).toBe(403);
    }
    expect(db.entries).toHaveLength(1);
  });

  it('deletes for the writer', async () => {
    const e = seedEntry();
    expect((await api(WRITER).del(`/${e.id}`)).status).toBe(200);
    expect(db.entries).toHaveLength(0);
  });

  it('answers 404 for an unknown entry', async () => {
    expect((await api(WRITER).patch(`/${n(77, 7)}`, body())).status).toBe(404);
  });
});

describe('TL check', () => {
  it('needs the grant and a lead over the entry line, and toggles', async () => {
    const e = seedEntry();
    const on = await api(LEAD).post(`/${e.id}/tl-check`);
    expect(on.status).toBe(200);
    expect(on.body.data.tlCheckedBy.id).toBe(LEAD);
    const off = await api(LEAD).post(`/${e.id}/tl-check`);
    expect(off.body.data.tlCheckedBy).toBeNull();
    expect(db.activities.map((a) => a.type)).toEqual(['TL_CHECKED', 'TL_UNCHECKED']);
  });

  it('refuses a head of another line, and a writer with no TL grant', async () => {
    const e = seedEntry();
    expect((await api(OTHER_LEAD).post(`/${e.id}/tl-check`)).status).toBe(403);
    expect((await api(WRITER).post(`/${e.id}/tl-check`)).status).toBe(403);
    expect(db.entries[0].tlCheckedById).toBeNull();
  });

  it('lets a Super Admin with the grant check any entry', async () => {
    const e = seedEntry();
    expect((await api(SA).post(`/${e.id}/tl-check`)).status).toBe(200);
  });
});

describe('mark as sent and sales note', () => {
  it('marks sent only with the done grant, and logs the reference', async () => {
    const e = seedEntry();
    expect((await api(PLAIN).post(`/${e.id}/mark-sent`, { reference: 'R-1' })).status).toBe(403);
    expect((await api(WRITER).post(`/${e.id}/mark-sent`, { reference: 'R-1' })).status).toBe(403);
    const res = await api(DONER).post(`/${e.id}/mark-sent`, { reference: 'R-1' });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ reference: 'R-1', doneBy: { id: DONER } });
    expect(db.activities[0]).toMatchObject({ type: 'MARKED_AS_SENT', meta: { reference: 'R-1' } });
  });

  it('lets sales and a Super Admin add a sales note, nobody else', async () => {
    const e = seedEntry();
    expect((await api(PLAIN).post(`/${e.id}/sales-note`, { note: 'x' })).status).toBe(403);
    expect((await api(SELLER).post(`/${e.id}/sales-note`, { note: 'Client upset' })).status).toBe(200);
    expect(db.entries[0].salesComment).toBe('Client upset');
    expect((await api(SA).post(`/${e.id}/sales-note`, { note: 'Seen' })).status).toBe(200);
    expect(db.activities.map((a) => a.type)).toEqual(['SALES_NOTE_ADDED', 'SALES_NOTE_ADDED']);
  });
});

describe('list and activity', () => {
  it('caps the page size at 100', async () => {
    const res = await api(PLAIN).get('/?limit=500&page=1');
    expect(res.status).toBe(200);
    expect(res.body.meta.limit).toBe(100);
  });

  it('builds the concern, TL and profile filters', async () => {
    await api(PLAIN).get(`/?done=concern&tl=notTlCheck&profileId=${PROFILE}`);
    expect(db.lastWhere).toMatchObject({
      salesComment: { not: '' },
      doneById: null,
      tlCheckedById: null,
      profileId: { in: [PROFILE] },
    });
  });

  it('reads a single date as the whole day in Asia/Dhaka', async () => {
    await api(PLAIN).get('/?createdFrom=2026-02-09');
    const r = db.lastWhere!.createdAt;
    expect(r.gte.toISOString()).toBe('2026-02-08T18:00:00.000Z');
    expect(r.lte.toISOString()).toBe('2026-02-09T17:59:59.999Z');
  });

  it('refuses a bad filter value', async () => {
    expect((await api(PLAIN).get('/?tl=maybe')).status).toBe(400);
    expect((await api(PLAIN).get('/?createdFrom=notadate')).status).toBe(400);
  });

  it('lists activities and adds a comment', async () => {
    const e = seedEntry();
    expect((await api(WRITER).post(`/${e.id}/activities`, { content: ' <b>Called</b> client ' })).status).toBe(201);
    const res = await api(PLAIN).get(`/${e.id}/activities`);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0]).toMatchObject({ type: 'COMMENT', content: 'Called client' });
    expect((await api(VIEWER).post(`/${e.id}/activities`, { content: 'hi' })).status).toBe(403);
    expect((await api(VIEWER).get(`/${e.id}/activities`)).status).toBe(200);
  });
});
