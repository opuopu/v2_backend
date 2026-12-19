import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { db, fake } = vi.hoisted(() => {
  type Row = Record<string, any>;
  const db = {
    units: [] as Row[],
    users: [] as Row[],
    memberships: [] as Row[],
    profiles: [] as Row[],
    stations: [] as Row[],
    stationMembers: [] as Row[],
    audits: [] as Row[],
  };
  let seq = 0;
  const id = () => `90000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
  const matches = (row: Row, where: Row = {}): boolean =>
    Object.entries(where).every(([k, v]) => {
      if (k === 'NOT') return !matches(row, v);
      if (v && typeof v === 'object' && 'equals' in v) return String(row[k]).toLowerCase() === v.equals.toLowerCase();
      if (v && typeof v === 'object' && 'contains' in v) return String(row[k]).toLowerCase().includes(v.contains.toLowerCase());
      if (v && typeof v === 'object' && 'in' in v) return v.in.includes(row[k]);
      return (row[k] ?? null) === v;
    });
  const person = (userId: string | null) => {
    const u = db.users.find((x) => x.id === userId);
    return u ? { id: u.id, fullName: u.fullName } : null;
  };
  const stationShape = (s: Row) => ({
    ...s,
    leader: person(s.leaderId),
    members: db.stationMembers.filter((m) => m.stationId === s.id).map((m) => ({ user: person(m.userId) })),
    profiles: db.profiles.filter((p) => p.stationId === s.id && p.isActive).map((p) => ({ id: p.id, name: p.name })),
  });
  const fake: Row = {
    user: {
      findUnique: async ({ where }: Row) => {
        const u = db.users.find((x) => x.id === where.id);
        if (!u) return null;
        const memberships = db.memberships
          .filter((m) => m.userId === u.id)
          .map((m) => ({ unitId: m.unitId, position: m.position }));
        return { ...u, memberships, toolPermissions: [], complaintManager: null };
      },
    },
    orgUnit: { findMany: async ({ where }: Row = {}) => db.units.filter((u) => matches(u, where ?? {})) },
    membership: {
      findMany: async ({ where }: Row) =>
        db.memberships.filter((m) => m.unitId === where.unitId).map((m) => {
          const u = db.users.find((x) => x.id === m.userId)!;
          return { user: { id: u.id, fullName: u.fullName, accountStatus: u.accountStatus, deletedAt: u.deletedAt } };
        }),
    },
    profile: {
      findUnique: async ({ where }: Row) => db.profiles.find((p) => p.id === where.id) ?? null,
      findMany: async ({ where }: Row) => db.profiles.filter((p) => matches(p, where)),
      update: async ({ where, data }: Row) => {
        const p = db.profiles.find((x) => x.id === where.id)!;
        Object.assign(p, data);
        return { ...p };
      },
      updateMany: async ({ where, data }: Row) => {
        db.profiles.filter((p) => matches(p, where)).forEach((p) => Object.assign(p, data));
        return { count: 1 };
      },
    },
    profileStation: {
      findFirst: async ({ where }: Row) => db.stations.find((s) => matches(s, where)) ?? null,
      findUnique: async ({ where }: Row) => {
        const s = db.stations.find((x) => x.id === where.id);
        return s ? stationShape(s) : null;
      },
      findMany: async ({ where }: Row) => db.stations.filter((s) => matches(s, where)).map(stationShape),
      create: async ({ data }: Row) => {
        const { members, ...rest } = data;
        const row = { id: id(), ...rest };
        db.stations.push(row);
        for (const m of members.create) db.stationMembers.push({ stationId: row.id, userId: m.userId });
        return { id: row.id };
      },
      update: async ({ where, data }: Row) => {
        Object.assign(db.stations.find((s) => s.id === where.id)!, data);
        return { id: where.id };
      },
      delete: async ({ where }: Row) => {
        db.stations = db.stations.filter((s) => s.id !== where.id);
        return { id: where.id };
      },
    },
    profileStationMember: {
      deleteMany: async ({ where }: Row) => {
        db.stationMembers = db.stationMembers.filter((m) => m.stationId !== where.stationId);
        return { count: 0 };
      },
      createMany: async ({ data }: Row) => {
        db.stationMembers.push(...data);
        return { count: data.length };
      },
    },
    auditLog: {
      create: async ({ data }: Row) => {
        db.audits.push({ ...data, createdAt: new Date() });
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

const u = (n: number) => `20000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const unit = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const prof = (n: number) => `30000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const SALES = unit(1);
const T1 = unit(2);
const T2 = unit(3);
const OPS = unit(4);
const OT = unit(5);

const SA = u(1);
const HEAD = u(2); // Sales Head
const L1 = u(3); // Lead of T1
const L2 = u(4); // Lead of T2
const M1 = u(5); // member of T1, made station leader below
const M1B = u(6);
const M2 = u(7); // member of T2
const OP = u(8); // Operation member
const VIEWER = u(9);

const auth = (userId: string) => `Bearer ${jwt.sign({ userId, sessionVersion: 0 }, 'test_access_secret')}`;
const user = (id: string, fullName: string, systemRole = 'USER') => ({
  id,
  fullName,
  systemRole,
  accountStatus: 'ACTIVE',
  sessionVersion: 0,
  deletedAt: null,
});
const member = (userId: string, unitId: string, position = 'MEMBER') => ({ userId, unitId, position });

const api = {
  board: (as: string, teamId: string, q = '') =>
    request(app).get(`/api/v1/profile-stations?teamId=${teamId}${q}`).set('Authorization', auth(as)),
  create: (as: string, body: object) => request(app).post('/api/v1/profile-stations').set('Authorization', auth(as)).send(body),
  update: (as: string, id: string, body: object) =>
    request(app).patch(`/api/v1/profile-stations/${id}`).set('Authorization', auth(as)).send(body),
  place: (as: string, id: string, body: object) =>
    request(app).patch(`/api/v1/profile-stations/profiles/${id}`).set('Authorization', auth(as)).send(body),
};

beforeEach(() => {
  invalidateOrgTree();
  db.units = [
    { id: SALES, name: 'Sales', type: 'DEPARTMENT', departmentKind: 'SALES', parentId: null, isActive: true },
    { id: T1, name: 'Sales Team 1', type: 'TEAM', departmentKind: null, parentId: SALES, isActive: true },
    { id: T2, name: 'Sales Team 2', type: 'TEAM', departmentKind: null, parentId: SALES, isActive: true },
    { id: OPS, name: 'Operation', type: 'DEPARTMENT', departmentKind: 'OPERATION', parentId: null, isActive: true },
    { id: OT, name: 'Ops Team', type: 'TEAM', departmentKind: null, parentId: OPS, isActive: true },
  ];
  db.users = [
    user(SA, 'Admin', 'SUPER_ADMIN'),
    user(HEAD, 'Head'),
    user(L1, 'Lead One'),
    user(L2, 'Lead Two'),
    user(M1, 'Member One'),
    user(M1B, 'Member One B'),
    user(M2, 'Member Two'),
    user(OP, 'Ops'),
    user(VIEWER, 'Viewer', 'VIEWER'),
  ];
  db.memberships = [
    member(HEAD, SALES, 'HEAD'),
    member(L1, T1, 'HEAD'),
    member(L2, T2, 'HEAD'),
    member(M1, T1),
    member(M1B, T1),
    member(M2, T2),
    member(OP, OT),
  ];
  db.profiles = [1, 2, 3, 4].map((n) => ({ id: prof(n), name: `app_game_${n}`, isActive: true, salesTeamId: null, stationId: null }));
  db.stations = [];
  db.stationMembers = [];
  db.audits = [];
});

const createGame = async () => {
  const res = await api.create(L1, { teamId: T1, name: 'Game', category: 'Game', leaderId: M1, memberIds: [M1, M1B] });
  expect(res.status).toBe(201);
  return res.body.data.id as string;
};

describe('profile stations', () => {
  it('lets a Lead create a station, pick a leader and add three profiles, but not move one to another team (ADR 0048)', async () => {
    const station = await createGame();
    for (const n of [1, 2, 3]) {
      const res = await api.place(L1, prof(n), { salesTeamId: T1, stationId: station });
      expect(res.status).toBe(200);
    }
    const board = await api.board(L1, T1);
    expect(board.status).toBe(200);
    expect(board.body.data.canManage).toBe(true);
    const game = board.body.data.stations[0];
    expect(game.leader.id).toBe(M1);
    expect(game.members.map((m: any) => m.id).sort()).toEqual([M1, M1B].sort());
    expect(game.profiles).toHaveLength(3);
    expect(board.body.data.unassigned.map((p: any) => p.id)).toEqual([prof(4)]);

    expect((await api.place(L1, prof(1), { salesTeamId: T2, stationId: null })).status).toBe(403);
    const moved = await api.place(SA, prof(1), { salesTeamId: T2, stationId: null });
    expect(moved.status).toBe(200);
    expect(db.profiles[0]).toMatchObject({ salesTeamId: T2, stationId: null });
    expect((await api.board(L1, T1)).body.data.stations[0].profiles).toHaveLength(2);
  });

  it('logs a team move with who and when', async () => {
    db.profiles[0].salesTeamId = T1;
    await api.place(SA, prof(1), { salesTeamId: T2, stationId: null });
    const row = db.audits.at(-1)!;
    expect(row).toMatchObject({
      entity: 'PROFILE',
      entityId: prof(1),
      action: 'UPDATE',
      actorId: SA,
      changes: { before: { salesTeamId: T1, stationId: null }, after: { salesTeamId: T2, stationId: null } },
      meta: { kind: 'TEAM_MOVE' },
    });
    expect(row.createdAt).toBeInstanceOf(Date);
  });

  it('lets only a Super Admin or a Sales Manager move a profile between teams (ADR 0048)', async () => {
    const station = await createGame();
    db.profiles[0].salesTeamId = T1;
    // M1 is the station leader: the label gives no power.
    for (const as of [L1, L2, HEAD, M1, M1B, M2, OP, VIEWER]) {
      expect((await api.place(as, prof(1), { salesTeamId: T2, stationId: null })).status).toBe(403);
    }
    expect((await api.place(M1, prof(1), { salesTeamId: T1, stationId: station })).status).toBe(403);
    expect(db.audits).toHaveLength(0);
    expect((await api.place(SA, prof(1), { salesTeamId: T2, stationId: null })).status).toBe(200);
    expect(db.audits.map((a) => a.actorId)).toEqual([SA]);
  });

  it('lets a Lead claim an unassigned profile only for their own team', async () => {
    expect((await api.place(L2, prof(4), { salesTeamId: T1, stationId: null })).status).toBe(403);
    expect((await api.place(M1, prof(4), { salesTeamId: T1, stationId: null })).status).toBe(403);
    const res = await api.place(L1, prof(4), { salesTeamId: T1, stationId: null });
    expect(res.status).toBe(200);
    expect(db.audits[0].meta).toEqual({ kind: 'CLAIM' });
  });

  it('keeps a station in its team: the leader and members come from the team, profiles stay in it', async () => {
    expect((await api.create(L1, { teamId: T1, name: 'X', category: 'Game', leaderId: M2 })).status).toBe(400);
    expect((await api.create(L1, { teamId: T1, name: 'X', category: 'Game', memberIds: [M1, OP] })).status).toBe(400);
    const station = await createGame();
    expect((await api.update(L1, station, { leaderId: M2 })).status).toBe(400);
    expect((await api.create(L1, { teamId: T1, name: 'game', category: 'Game' })).status).toBe(409);

    db.profiles[0].salesTeamId = T2;
    // A T2 profile cannot go into a T1 station, even by a Super Admin, without changing team with it.
    expect((await api.place(SA, prof(1), { salesTeamId: T2, stationId: station })).status).toBe(400);
    // The holding Lead of T2 cannot drop it into a T1 station: they do not run T1.
    expect((await api.place(L2, prof(1), { salesTeamId: T1, stationId: station })).status).toBe(403);
    expect(db.profiles[0]).toMatchObject({ salesTeamId: T2, stationId: null });
  });

  it('refuses station writes to anyone but the Lead, Sales Head or Super Admin', async () => {
    for (const as of [L2, M1, M2, OP, VIEWER]) {
      expect((await api.create(as, { teamId: T1, name: 'Game', category: 'Game' })).status).toBe(403);
    }
    expect((await api.create(L1, { teamId: OT, name: 'Game', category: 'Game' })).status).toBe(403);
    expect((await api.create(HEAD, { teamId: T1, name: 'Mobile', category: 'Mobile app' })).status).toBe(201);
  });

  it('shows a board only to the Lead and above, never to a plain member (ADR 0102)', async () => {
    expect((await api.board(M2, T1)).status).toBe(403);
    expect((await api.board(OP, T1)).status).toBe(403);
    expect((await api.board(M1, T1)).status).toBe(403);
    const teams = (as: string) => request(app).get('/api/v1/profile-stations/teams').set('Authorization', auth(as));
    expect((await teams(M1)).body.data.teams).toEqual([]);
    expect((await teams(L1)).body.data.teams.map((t: any) => t.id)).toEqual([T1]);
    expect((await api.board(VIEWER, T1)).body.data.canManage).toBe(false);
    const search = await api.board(L1, T1, '&q=GAME_4');
    expect(search.body.data.unassigned.map((p: any) => p.id)).toEqual([prof(4)]);
  });
});
