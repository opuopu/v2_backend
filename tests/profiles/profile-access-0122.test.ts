import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

// ADR 0122: BDT profile access (Super Admin grants it), rename and delete follow the KAM sheet, hide instead of
// delete, and the CSV import (dry run, then commit).

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => {
  const push = async () => undefined;
  return {
    personalChannel: (id: string) => `personal:${id}`,
    broadcast: push,
    broadcastStrict: push,
    onlineUsers: async () => [],
    disconnect: async () => undefined,
  };
});
vi.mock('../../src/lib/jobQueue', () => ({
  enqueueJob: async () => true,
  enqueueWithData: async () => undefined,
}));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';
import { normaliseProfileName } from '../../src/lib/profileName';
import { profileSheet } from '../../src/modules/Profile/profile.sheet';

const tag = randomUUID().slice(0, 8);
const N = (n: string) => `PA ${tag} ${n}`;
const auth = (id: string) => ({
  Authorization: jwt.sign(
    { userId: id, sessionVersion: 0 },
    'test_access_secret',
  ),
});
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: {
      employeeId: `PA-${tag}-${name}`,
      fullName: `PA ${name}`,
      email: `pa-${tag}-${name}@example.test`.toLowerCase(),
      accountStatus: 'ACTIVE',
      ...over,
    },
    select: { id: true },
  });
const sheet = (...names: string[]) =>
  new Map(names.map((n) => [normaliseProfileName(n), { name: n, orders: 1 }]));
let inSheet: string[] = [];
let sheetDown = false;

let admin: U, bdtOn: U, bdtOff: U, salesMember: U, outsider: U;
let team = '';
let teamName = '';
let sourceId = '';
const made: string[] = [];

const api = (as: U) => ({
  get: (path: string) => request(app).get(`/api/v1${path}`).set(auth(as.id)),
  post: (path: string, body: object) =>
    request(app).post(`/api/v1${path}`).set(auth(as.id)).send(body),
  put: (path: string, body: object) =>
    request(app).put(`/api/v1${path}`).set(auth(as.id)).send(body),
  patch: (path: string, body: object) =>
    request(app).patch(`/api/v1${path}`).set(auth(as.id)).send(body),
  del: (path: string) => request(app).delete(`/api/v1${path}`).set(auth(as.id)),
});
const profile = (name: string, salesTeamId: string | null = team) =>
  prisma.profile
    .create({ data: { name, salesTeamId }, select: { id: true } })
    .then((r) => r.id);
let n = 0;
const project = (profileName: string, profileId: string, status: 'WIP' | 'DELIVERED' = 'WIP') =>
  prisma.project.create({
    data: {
      orderNumber: `PA-${tag}-${++n}`,
      projectKey: `pa-${tag}-${n}`,
      sourceId,
      rowHash: String(n),
      profileName,
      profileId,
      clientUserId: `PA-${tag}-c${n}`,
      status,
      orderDate: new Date('2026-11-01'),
      valueCents: 1n,
      lastSyncedAt: new Date(),
    },
  });

const unit = async (
  name: string,
  type: 'DEPARTMENT' | 'TEAM',
  parentId: string | null,
  kind: 'SALES' | 'BDT' | null = null,
) => {
  const id = (
    await prisma.orgUnit.create({
      data: { name, type, parentId, departmentKind: kind },
      select: { id: true },
    })
  ).id;
  made.push(id);
  return id;
};

beforeAll(async () => {
  [admin, bdtOn, bdtOff, salesMember, outsider] = await Promise.all([
    mk('admin', { systemRole: 'SUPER_ADMIN' }),
    mk('bdtOn', { profileAccess: true }),
    mk('bdtOff'),
    mk('sales'),
    mk('outsider'),
  ]);
  const sales =
    (
      await prisma.orgUnit.findFirst({
        where: { departmentKind: 'SALES', type: 'DEPARTMENT' },
        select: { id: true },
      })
    )?.id ?? (await unit(`Sales ${tag}`, 'DEPARTMENT', null, 'SALES'));
  const bdt =
    (
      await prisma.orgUnit.findFirst({
        where: { departmentKind: 'BDT', type: 'DEPARTMENT', isActive: true },
        select: { id: true },
      })
    )?.id ?? (await unit(`BDT ${tag}`, 'DEPARTMENT', null, 'BDT'));
  teamName = `PA team ${tag}`;
  team = await unit(teamName, 'TEAM', sales);
  await prisma.membership.createMany({
    data: [
      { userId: bdtOn.id, unitId: bdt, position: 'MEMBER' },
      { userId: bdtOff.id, unitId: bdt, position: 'MEMBER' },
      { userId: salesMember.id, unitId: team, position: 'MEMBER' },
    ],
  });
  invalidateOrgTree();
  sourceId = (
    await prisma.sheetSource.create({
      data: {
        month: new Date(
          Date.UTC(
            2300 + Math.floor(Math.random() * 600),
            Math.floor(Math.random() * 12),
            1,
          ),
        ),
        spreadsheetId: 'x',
        tabName: `pa ${tag}`,
        isCurrent: false,
        createdById: admin.id,
      },
      select: { id: true },
    })
  ).id;
});

beforeEach(() => {
  inSheet = [];
  sheetDown = false;
  profileSheet.saved = async () => sheet(...inSheet);
  profileSheet.live = async () => {
    if (sheetDown) throw new Error('sheet down');
    return sheet(...inSheet);
  };
});

afterAll(async () => {
  const ids = [admin, bdtOn, bdtOff, salesMember, outsider].map((u) => u.id);
  await prisma.auditLog.deleteMany({
    where: { OR: [{ actorId: { in: ids } }, { entityId: { in: ids } }] },
  });
  await prisma.project.deleteMany({
    where: { orderNumber: { startsWith: `PA-${tag}-` } },
  });
  await prisma.profile.deleteMany({
    where: { name: { startsWith: `PA ${tag}` } },
  });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  await prisma.membership.deleteMany({ where: { userId: { in: ids } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  for (const id of [...made].reverse())
    await prisma.orgUnit.deleteMany({ where: { id } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('profile access', () => {
  it('only the Super Admin lists and grants it, with an audit row', async () => {
    const list = await api(admin).get('/profiles/access');
    expect(list.status).toBe(200);
    const ids = list.body.data.map((u: { id: string }) => u.id);
    expect(ids).toEqual(expect.arrayContaining([bdtOn.id, bdtOff.id]));
    expect(ids).not.toContain(salesMember.id);
    for (const as of [bdtOn, bdtOff, salesMember]) {
      expect((await api(as).get('/profiles/access')).status).toBe(403);
      expect(
        (await api(as).put(`/profiles/access/${bdtOff.id}`, { on: true }))
          .status,
      ).toBe(403);
    }
    expect(
      (await api(admin).put(`/profiles/access/${salesMember.id}`, { on: true }))
        .status,
    ).toBe(400);
    expect(
      (await api(admin).put(`/profiles/access/${outsider.id}`, { on: true }))
        .status,
    ).toBe(400);

    const on = await api(admin).put(`/profiles/access/${bdtOff.id}`, {
      on: true,
    });
    expect(on.status).toBe(200);
    expect(
      (await prisma.user.findUniqueOrThrow({ where: { id: bdtOff.id } }))
        .profileAccess,
    ).toBe(true);
    const row = await prisma.auditLog.findFirst({
      where: { entity: 'USER', entityId: bdtOff.id, actorId: admin.id },
    });
    expect(row?.changes).toMatchObject({
      before: { profileAccess: false },
      after: { profileAccess: true },
    });
    expect(
      (await api(admin).put(`/profiles/access/${bdtOff.id}`, { on: false }))
        .status,
    ).toBe(200);
    expect(
      (await prisma.user.findUniqueOrThrow({ where: { id: bdtOff.id } }))
        .profileAccess,
    ).toBe(false);
  });

  it('a BDT member with access adds and edits; without access, and a Sales member, get 403', async () => {
    inSheet = [N('added'), N('renamed')];
    expect((await api(bdtOn).get('/profiles/manage')).status).toBe(200);
    expect(
      (await api(bdtOn).post('/profiles', { name: N('added') })).status,
    ).toBe(201);
    const id = (
      await prisma.profile.findFirstOrThrow({ where: { name: N('added') } })
    ).id;
    inSheet = [N('renamed')];
    expect(
      (await api(bdtOn).patch(`/profiles/${id}`, { name: N('renamed') }))
        .status,
    ).toBe(200);
    expect(
      (await api(bdtOn).get('/auth/me/access')).body.data.capabilities
        .canManageProfiles,
    ).toBe(true);

    // T-408: BDT with profile access adds and edits, but only the Super Admin deletes.
    expect((await api(bdtOn).del(`/profiles/${id}`)).status).toBe(403);
    expect((await api(bdtOn).get(`/profiles/${id}/delete-check`)).status).toBe(403);
    for (const as of [bdtOff, salesMember]) {
      expect((await api(as).get('/profiles/manage')).status).toBe(403);
      expect(
        (await api(as).post('/profiles', { name: N('nope') })).status,
      ).toBe(403);
      expect(
        (await api(as).patch(`/profiles/${id}`, { name: N('nope') })).status,
      ).toBe(403);
      expect((await api(as).del(`/profiles/${id}`)).status).toBe(403);
      expect(
        (
          await api(as).post('/profiles/assign', {
            teamId: team,
            profileIds: [id],
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await api(as).post('/profiles/import', {
            rows: [{ profileName: N('nope') }],
          })
        ).status,
      ).toBe(403);
    }
    expect(
      (await api(bdtOff).get('/auth/me/access')).body.data.capabilities
        .canManageProfiles,
    ).toBe(false);
  });
});

describe('rename and delete follow the KAM sheet', () => {
  it('rename only when the sheet has the new name and not the old one', async () => {
    const id = await profile(N('old'));
    inSheet = [N('old'), N('new')];
    let res = await api(admin).patch(`/profiles/${id}`, { name: N('new') });
    expect(res.status).toBe(409);
    expect(res.body.message).toBe(
      `The KAM sheet still uses ${N('old')}. Change the name in the KAM sheet first, then edit it here.`,
    );
    inSheet = [];
    res = await api(admin).patch(`/profiles/${id}`, { name: N('new') });
    expect(res.status).toBe(409);
    expect(res.body.message).toBe(`${N('new')} is not in the KAM sheet. Change the name in the KAM sheet first, then edit it here.`);
    sheetDown = true;
    res = await api(admin).patch(`/profiles/${id}`, { name: N('new') });
    expect(res.status).toBe(503);
    expect(res.body.message).toBe("Couldn't read the KAM sheet. Try again.");
    sheetDown = false;
    inSheet = [N('NEW')];
    res = await api(admin).patch(`/profiles/${id}`, { name: N('new') });
    expect(res.status).toBe(200);
    expect(res.body.data.name).toBe(N('NEW'));
  });

  it('delete only when neither the name nor its other KAM names are in the sheet', async () => {
    const id = await profile(N('gone'));
    await prisma.profileName.create({
      data: {
        profileId: id,
        name: N('gone alias'),
        key: normaliseProfileName(N('gone alias')),
      },
    });
    inSheet = [N('gone alias')];
    const res = await api(admin).del(`/profiles/${id}`);
    expect(res.status).toBe(409);
    expect(res.body.message).toBe(`Can't delete ${N('gone')} yet. It is still in the KAM sheet. Remove it from the KAM sheet first.`);
    sheetDown = true;
    expect((await api(admin).del(`/profiles/${id}`)).status).toBe(503);
    sheetDown = false;
    inSheet = [];
    const ok = await api(admin).del(`/profiles/${id}`);
    expect(ok.status).toBe(200);
    expect(ok.body.data.hidden).toBe(false);
    expect(await prisma.profile.count({ where: { id } })).toBe(0);
  });

  it('T-408: WIP projects and the KAM sheet both block a delete, and the check lists every reason', async () => {
    const id = await profile(N('wip'));
    await project(N('wip'), id, 'WIP');
    await project(N('wip'), id, 'WIP');
    inSheet = [N('wip')];
    let check = await api(admin).get(`/profiles/${id}/delete-check`);
    expect(check.status).toBe(200);
    expect(check.body.data).toMatchObject({ wipProjects: 2, inKamSheet: true });
    expect(check.body.data.reasons).toEqual([
      'It has 2 WIP projects in the portal. Deliver them first.',
      'It is still in the KAM sheet. Remove it from the KAM sheet first.',
    ]);
    let res = await api(admin).del(`/profiles/${id}`);
    expect(res.status).toBe(409);
    expect(res.body.message).toBe(
      `Can't delete ${N('wip')} yet. It has 2 WIP projects in the portal. Deliver them first. It is still in the KAM sheet. Remove it from the KAM sheet first.`,
    );
    // Out of the sheet but still WIP: still refused.
    inSheet = [];
    res = await api(admin).del(`/profiles/${id}`);
    expect(res.status).toBe(409);
    expect(res.body.message).toBe(`Can't delete ${N('wip')} yet. It has 2 WIP projects in the portal. Deliver them first.`);
    await prisma.project.updateMany({ where: { profileId: id }, data: { status: 'DELIVERED' } });
    check = await api(admin).get(`/profiles/${id}/delete-check`);
    expect(check.body.data.reasons).toEqual([]);
    // Only people who may change the profile can ask.
    expect((await api(salesMember).get(`/profiles/${id}/delete-check`)).status).toBe(403);
    expect((await api(admin).del(`/profiles/${id}`)).status).toBe(200);
  });

  it('a profile with delivered projects is hidden, not removed, and leaves the list', async () => {
    const id = await profile(N('busy'));
    await project(N('busy'), id, 'DELIVERED');
    const res = await api(admin).del(`/profiles/${id}`);
    expect(res.status).toBe(200);
    expect(res.body.data.hidden).toBe(true);
    expect(
      (await prisma.profile.findUniqueOrThrow({ where: { id } })).isActive,
    ).toBe(false);
    expect(await prisma.project.count({ where: { profileId: id } })).toBe(1);
    const list = await api(admin).get(
      `/profiles/manage?q=${encodeURIComponent(N('busy'))}`,
    );
    expect(list.body.data).toHaveLength(0);
  });

  it('the list shows the current holder and WIP projects', async () => {
    const id = await profile(N('listed'));
    await project(N('listed'), id);
    const row = (
      await api(admin).get(
        `/profiles/manage?q=${encodeURIComponent(N('listed'))}`,
      )
    ).body.data[0];
    expect(row).toMatchObject({
      id,
      wipCount: 1,
      holder: null,
      canDelete: true,
    });
  });
});

describe('CSV import', () => {
  it('a dry run reports, the commit adds and changes teams', async () => {
    const other = await profile(N('moving'), null);
    inSheet = [N('csv one'), N('csv two')];
    const rows = [
      {
        profileName: N('csv one'),
        salesTeam: teamName,
        kamNames: [N('csv one old')],
      },
      { profileName: N('csv two'), salesTeam: '', kamNames: [] },
      {
        profileName: N('moving'),
        salesTeam: teamName.toUpperCase(),
        kamNames: [],
      },
      { profileName: '  ', salesTeam: teamName, kamNames: [] },
      { profileName: N('csv one'), salesTeam: teamName, kamNames: [] },
      { profileName: N('csv three'), salesTeam: 'No such team', kamNames: [] },
      { profileName: N('not in sheet'), salesTeam: teamName, kamNames: [] },
    ];
    const dry = await api(bdtOn).post('/profiles/import', {
      rows,
      dryRun: true,
    });
    expect(dry.status).toBe(200);
    expect(dry.body.data.add.map((a: { name: string }) => a.name)).toEqual([
      N('csv one'),
      N('csv two'),
    ]);
    expect(dry.body.data.teamChanges).toEqual([
      expect.objectContaining({ name: N('moving'), toTeam: teamName }),
    ]);
    expect(
      dry.body.data.skipped.map((s: { row: number; reason: string }) => [
        s.row,
        s.reason,
      ]),
    ).toEqual([
      [5, 'Empty name'],
      [6, 'Duplicate in file'],
      [7, 'Unknown Sales team "No such team"'],
      [8, 'Not in the KAM sheet'],
    ]);
    expect(await prisma.profile.count({ where: { name: N('csv one') } })).toBe(
      0,
    );

    const done = await api(bdtOn).post('/profiles/import', {
      rows,
      dryRun: false,
    });
    expect(done.status).toBe(200);
    const one = await prisma.profile.findFirstOrThrow({
      where: { name: N('csv one') },
      select: { salesTeamId: true, names: { select: { name: true } } },
    });
    expect(one.salesTeamId).toBe(team);
    expect(one.names.map((x) => x.name)).toContain(N('csv one old'));
    expect(
      (await prisma.profile.findFirstOrThrow({ where: { name: N('csv two') } }))
        .salesTeamId,
    ).toBeNull();
    expect(
      (await prisma.profile.findUniqueOrThrow({ where: { id: other } }))
        .salesTeamId,
    ).toBe(team);
  });

  it('refuses more than 500 rows', async () => {
    const rows = Array.from({ length: 501 }, (_, i) => ({
      profileName: N(`r${i}`),
    }));
    expect(
      (await api(admin).post('/profiles/import', { rows, dryRun: true }))
        .status,
    ).toBe(400);
  });
});
