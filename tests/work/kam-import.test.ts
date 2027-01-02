import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// T-260 / ADR 0058 §1: Sales imports a project from the current KAM tab; the Portal Bot line goes with it.

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => {
  const push = async () => undefined;
  return { personalChannel: (id: string) => `personal:${id}`, broadcast: push, broadcastStrict: push, onlineUsers: async () => [], disconnect: async () => undefined };
});
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async () => undefined }));
vi.mock('../../src/modules/Push/push.deliver', async (orig) => ({
  ...(await orig<typeof import('../../src/modules/Push/push.deliver')>()),
  pushNotice: async () => undefined,
}));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';
import { linkOpsMembers } from '../helpers/opsLink';
import { dropHolds, holdProfile } from '../helpers/hold';
import { findHeaders } from '../../src/lib/google/headers';
import { refreshMirrorSafely } from '../../src/modules/Sync/kam.mirror';
import { autoImportNew, kamSheet, PROFILE_HIDDEN, resetLiveMissRead } from '../../src/modules/Work/work.kamImport';
import { ensureProfile } from '../../src/lib/profileAutoCreate';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `KI-${tag}-${name}`, fullName: name, email: `ki-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

const holdShifts: string[] = [];
let salesA: U, salesA2: U, salesB: U, salesLead: U, opsMember: U, admin: U, viewer: U;
const units: string[] = [];
let sourceId = '';
let squad = '';
let teamA = '';
const squadName = `Tech Squad ${tag}`;
const alpha = `ki_${tag}_alpha`;
const client = (n: number) => `KI${tag}-${n}`;

const HEADER = ['Order Number', 'E. ID', 'Delivered By', 'Order status', 'Incoming Date', 'Profile Name', 'Client User ID', 'Total Project Value', 'Instruction Sheet'];
type R = { order?: string; team?: string; status?: string; date?: string; profile?: string; client: string; total?: string; sheet?: string };
const row = (r: R) => [r.order ?? '', '', r.team ?? `${squadName} | Rifat`, r.status ?? 'WIP', r.date ?? '20/11/2026', r.profile ?? alpha, r.client, r.total ?? '$250', r.sheet ?? 'https://docs.example/brief'];
let tab: string[][] = [];

const dept = async (kind: 'SALES' | 'OPERATION') => {
  const found = await prisma.orgUnit.findFirst({ where: { departmentKind: kind, type: 'DEPARTMENT' }, select: { id: true } });
  if (found) return found.id;
  const created = await prisma.orgUnit.create({ data: { name: `${kind} ${tag}`, type: 'DEPARTMENT', departmentKind: kind }, select: { id: true } });
  units.push(created.id);
  return created.id;
};
const unit = async (name: string, type: 'SERVICE_LINE' | 'TEAM', parentId: string) => {
  const id = (await prisma.orgUnit.create({ data: { name, type, parentId }, select: { id: true } })).id;
  units.push(id);
  return id;
};

const search = (as: U, q: string) => request(app).get(`/api/v1/work/kam-import?clientUserId=${encodeURIComponent(q)}`).set(auth(as.id));
// T-268 / ADR 0060 §3.2: search reads the KAM mirror, so the test first does what the 5-minute job does.
const get = async (as: U, q: string) => {
  const headers = findHeaders(tab[0] ?? []);
  if (headers.ok) await refreshMirrorSafely(sourceId, tab, headers.columns);
  return search(as, q);
};
const create = (as: U, clientUserId: string, profileName = alpha) => request(app).post('/api/v1/work/kam-import').set(auth(as.id)).send({ clientUserId, profileName });
const byClient = (c: string) => prisma.project.findMany({ where: { clientUserId: c } });

beforeAll(async () => {
  [salesA, salesB, salesLead, opsMember] = await Promise.all(['SalesA', 'SalesB', 'SalesLead', 'Ops'].map((n) => mk(n)));
  salesA2 = await mk('SalesA2');
  admin = await mk('Admin', { systemRole: 'SUPER_ADMIN' });
  viewer = await mk('Viewer', { systemRole: 'VIEWER' });
  const opsLine = await unit(`KI ops line ${tag}`, 'SERVICE_LINE', await dept('OPERATION'));
  squad = await unit(squadName, 'TEAM', opsLine);
  const salesLine = await unit(`KI sales line ${tag}`, 'SERVICE_LINE', await dept('SALES'));
  teamA = await unit(`KI sales A ${tag}`, 'TEAM', salesLine);
  const teamB = await unit(`KI sales B ${tag}`, 'TEAM', salesLine);
  await prisma.membership.createMany({
    data: [
      { userId: salesA.id, unitId: teamA },
      { userId: salesA2.id, unitId: teamA },
      { userId: salesB.id, unitId: teamB },
      { userId: opsMember.id, unitId: squad },
      { userId: salesLead.id, unitId: salesLine, position: 'HEAD' },
    ],
  });
  const alphaId = (await prisma.profile.create({ data: { name: alpha, salesTeamId: teamA }, select: { id: true } })).id;
  // ADR 0102 §8: a plain member imports only on the profiles they hold now.
  holdShifts.push(await holdProfile(prisma, salesA.id, alphaId));
  invalidateOrgTree();
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `ki ${tag}`, createdById: admin.id },
      select: { id: true },
    })
  ).id;
  kamSheet.currentSource = async () => ({ id: sourceId, spreadsheetId: 'x', tabName: `ki ${tag}` });
  kamSheet.readTab = async () => tab;
});

beforeEach(() => {
  kamSheet.currentSource = async () => ({ id: sourceId, spreadsheetId: 'x', tabName: `ki ${tag}` });
  kamSheet.readTab = async () => tab;
});

afterAll(async () => {
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `KI-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  await dropHolds(prisma, userIds, holdShifts);
  await prisma.syncRun.deleteMany({ where: { userId: { in: userIds } } });
  const ids = (await prisma.project.findMany({ where: { clientUserId: { startsWith: `KI${tag}-` } }, select: { id: true } })).map((p) => p.id);
  await prisma.notification.deleteMany({ where: { OR: [{ recipientId: { in: userIds } }, { projectId: { in: ids } }] } });
  const convs = (await prisma.conversation.findMany({ where: { projectId: { in: ids } }, select: { id: true } })).map((c) => c.id);
  await prisma.conversation.updateMany({ where: { id: { in: convs } }, data: { lastMessageId: null } });
  await prisma.message.deleteMany({ where: { conversationId: { in: convs } } });
  await prisma.conversationMember.deleteMany({ where: { conversationId: { in: convs } } });
  await prisma.conversation.deleteMany({ where: { id: { in: convs } } });
  await prisma.workProjectRead.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.workEvent.deleteMany({ where: { projectId: { in: ids } } });
  await prisma.project.deleteMany({ where: { id: { in: ids } } });
  const profileIds = (await prisma.profile.findMany({ where: { name: { startsWith: `ki_${tag}_` } }, select: { id: true } })).map((p) => p.id);
  await prisma.auditLog.deleteMany({ where: { entity: 'PROFILE', entityId: { in: profileIds } } });
  await prisma.profile.deleteMany({ where: { name: { startsWith: `ki_${tag}_` } } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('search', () => {
  it('returns one card per Client User ID + Profile, from the latest row, exact and case-insensitive', async () => {
    tab = [
      HEADER,
      row({ client: client(1), total: '$100', date: '10/11/2026', sheet: 'https://docs.example/old' }),
      row({ client: ` ${client(1).toLowerCase()} `, total: '$250', date: '20/11/2026' }),
      row({ client: client(1), profile: 'Ghost Profile', team: '' }),
      row({ client: `${client(1)}0` }),
    ];
    const res = await get(salesLead, client(1).toUpperCase());
    expect(res.status).toBe(200);
    const rows = res.body.data.rows;
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      profileName: alpha,
      profileKnown: true,
      totalValueCents: '25000',
      instructionUrl: 'https://docs.example/brief',
      teamId: squad,
      teamName: squadName,
      sheetRows: [2, 3],
      rowCount: 2,
      missing: [],
      existing: null,
      name: `${client(1).toLowerCase()} | ${alpha} | $250`,
    });
    expect(rows[1]).toMatchObject({ profileName: 'Ghost Profile', profileKnown: false, profileId: null, teamId: null, deliveredBy: null, sheetRows: [4] });
  });

  it("hides another Sales team's profile from cards and counts (ADR 0060); Leaders and Super Admin still see unknown profiles", async () => {
    tab = [HEADER, row({ client: client(1) })];
    expect((await get(salesB, client(1))).body.data).toEqual({ rows: [], notHeld: 0, notHeldText: null });
    tab = [...tab, row({ client: client(1), profile: 'Ghost Profile', team: '' })];
    for (const who of [salesLead, admin]) {
      const { rows, notHeld } = (await get(who, client(1))).body.data;
      expect(rows.map((r: { profileName: string }) => r.profileName)).toEqual([alpha, 'Ghost Profile']);
      expect(notHeld).toBe(0);
    }
  });

  it('ADR 0102: a plain member gets held profiles only, and a count with no name for the rest; ADR 0127: a profile not in the portal is shown', async () => {
    tab = [HEADER, row({ client: client(1) }), row({ client: client(1), profile: 'Ghost Profile', team: '' })];
    const held = await get(salesA, client(1));
    expect(held.body.data.rows.map((r: { profileName: string }) => r.profileName)).toEqual([alpha, 'Ghost Profile']);
    expect(held.body.data).toMatchObject({ notHeld: 0, notHeldText: null });
    const none = await get(salesA2, client(1));
    expect(none.body.data.rows.map((r: { profileName: string }) => r.profileName)).toEqual(['Ghost Profile']);
    expect(none.body.data).toMatchObject({ notHeld: 1, notHeldText: 'This client is on a profile you do not hold' });
    expect(JSON.stringify(none.body)).not.toContain(alpha);
  });

  it('ADR 0102: importing on a profile they do not hold is refused, new or already in the portal, with no name', async () => {
    tab = [HEADER, row({ client: client(12) })];
    const refused = async () => {
      const res = await create(salesA2, client(12));
      expect([res.status, res.body.code, res.body.message]).toEqual([403, 'PROFILE_NOT_HELD', 'This client is on a profile you do not hold']);
      expect(JSON.stringify(res.body)).not.toContain(alpha);
    };
    await refused();
    expect(await byClient(client(12))).toHaveLength(0);
    expect((await create(salesA, client(12))).status).toBe(201);
    await refused();
  });

  it('is for Sales and Super Admin only', async () => {
    tab = [HEADER, row({ client: client(1) })];
    expect((await get(admin, client(1))).status).toBe(200);
    expect((await get(salesB, client(1))).status).toBe(200);
    expect((await get(salesLead, client(1))).status).toBe(200);
    expect((await get(opsMember, client(1))).status).toBe(403);
    expect((await get(viewer, client(1))).status).toBe(403);
  });
});

describe('create', () => {
  it('creates the project as the sync did, with the Portal Bot line, and only once', async () => {
    tab = [HEADER, row({ client: client(2), order: `KI-${tag}-O2`, status: 'Delivered', total: '$1,250' })];
    const res = await create(salesA, client(2));
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ created: true, project: { name: `${client(2)} | ${alpha} | $1,250` } });
    expect(res.body.message).toBe(`Project created: ${client(2)} | ${alpha} | $1,250`);
    const [p] = await byClient(client(2));
    expect(p).toMatchObject({
      origin: 'KAM',
      status: 'DELIVERED',
      teamId: squad,
      sourceId,
      sheetRow: 2,
      orderNumber: `KI-${tag}-O2`,
      totalValueCents: BigInt(125000),
      instructionUrl: 'https://docs.example/brief',
      projectKey: `${client(2).toLowerCase()}|${alpha}`,
    });

    // The bot event: no actor, the link in meta, and it did not move workActivityAt past the create.
    const events = await prisma.workEvent.findMany({ where: { projectId: p.id }, select: { type: true, actorId: true, meta: true, createdAt: true } });
    expect(events).toEqual([expect.objectContaining({ type: 'INSTRUCTION_SHEET', actorId: null, meta: { url: 'https://docs.example/brief', orderId: expect.any(String) } })]);
    expect(p.workActivityAt?.getTime()).toBe(events[0].createdAt.getTime());

    // The thread of the project returns it for the bot bubble.
    await linkOpsMembers(prisma, { id: p.id }, [opsMember.id]);
    const detail = await request(app).get(`/api/v1/work/projects/${p.id}?peek=1`).set(auth(opsMember.id));
    expect(detail.status).toBe(200);
    expect(detail.body.data.events).toEqual([expect.objectContaining({ type: 'INSTRUCTION_SHEET', itemId: null, actor: null, meta: { url: 'https://docs.example/brief', orderId: expect.any(String) } })]);

    // "New project assigned" to the Operation team; the bot line itself notifies nobody.
    const notes = await prisma.notification.findMany({ where: { payload: { path: ['projectId'], equals: p.id } }, select: { type: true, recipientId: true } });
    expect(notes).toEqual([]); // T-294: no assignee yet, so only the Lead and the away backup are told; this team has neither

    // The project group got the same line as a SYSTEM message.
    const group = await prisma.conversation.findUnique({ where: { projectId: p.id }, select: { id: true } });
    expect(group).not.toBeNull();
    const msgs = await prisma.message.findMany({ where: { conversationId: group!.id }, select: { type: true, body: true } });
    expect(msgs).toEqual([{ type: 'SYSTEM', body: 'Portal Bot · Instruction Sheet: https://docs.example/brief' }]);

    // Again: already in portal, nothing changes.
    tab = [HEADER, row({ client: client(2), status: 'WIP', total: '$9,999' })];
    const otherTeam = await create(salesB, client(2).toLowerCase());
    expect(otherTeam.status).toBe(403);
    expect(otherTeam.body.message).toBe('This profile belongs to another team. Only its own team can import it.');
    const again = await create(salesA, client(2).toLowerCase());
    expect(again.status).toBe(200);
    expect(again.body.data).toEqual({ created: false, project: { id: p.id, name: p.name } });
    const after = await byClient(client(2));
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ status: 'DELIVERED', totalValueCents: BigInt(125000) });
    const card = (await get(salesA, client(2))).body.data.rows[0];
    expect(card.existing).toEqual({ id: p.id, name: p.name });
  });

  it.each([
    ['Amount', { total: '' }, 'Fill these in the KAM sheet first, then try again: Amount.'],
    // ADR 0158: an empty Instruction Sheet no longer blocks; only the Amount is named.
    ['Amount and no sheet', { total: '', sheet: '' }, 'Fill these in the KAM sheet first, then try again: Amount.'],
  ])('blocks a row with no %s', async (_what, over, message) => {
    const c = client(3);
    tab = [HEADER, row({ client: c, ...over })];
    const card = (await get(salesA, c)).body.data.rows[0];
    expect(card.missing.length).toBeGreaterThan(0);
    const res = await create(salesA, c);
    expect(res.status).toBe(422);
    expect(res.body.message).toBe(message);
    expect(await byClient(c)).toHaveLength(0);
  });

  it("ADR 0118: a person's import is a row in the sync log, started by them, with the order, its team and the thread", async () => {
    tab = [HEADER, row({ client: client(90), order: `KI-${tag}-O90` }), row({ client: client(90), order: `KI-${tag}-O91` })];
    const res = await create(salesA, client(90));
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const [p] = await byClient(client(90));
    const run = await prisma.syncRun.findFirst({ where: { userId: salesA.id, message: 'Import from KAM' }, orderBy: { startedAt: 'desc' } });
    expect(run).toMatchObject({ trigger: 'MANUAL', ok: true, created: 1, rowsRead: 0 });
    const item = { kind: 'created', client: client(90), profile: alpha, teamId: squad, team: squadName, projectId: p.id, reason: null };
    expect(run!.details).toEqual({
      created: 1,
      joined: 0,
      skipped: 0,
      items: expect.arrayContaining([{ ...item, orderNumber: `KI-${tag}-O90` }, { ...item, orderNumber: `KI-${tag}-O91` }]),
    });
    // Finding a project that is there already adds nothing, so no row.
    const before = await prisma.syncRun.count({ where: { userId: salesA.id } });
    expect((await create(salesA, client(90))).status).toBe(200);
    expect(await prisma.syncRun.count({ where: { userId: salesA.id } })).toBe(before);
  });

  it('creates without a team when Delivered By is empty or not linked; with no Category (no service line) no Manager is told (2026-12-30)', async () => {
    const boss = await mk('OpsBoss');
    const { parentId } = await prisma.orgUnit.findUniqueOrThrow({ where: { id: squad }, select: { parentId: true } });
    await prisma.membership.create({ data: { userId: boss.id, unitId: parentId!, position: 'HEAD' } });
    invalidateOrgTree();
    tab = [HEADER, row({ client: client(4), team: '' }), row({ client: client(5), team: 'Pixel Crew' })];
    for (const n of [4, 5]) {
      const res = await create(salesA, client(n));
      expect(res.status).toBe(201);
      const [p] = await byClient(client(n));
      expect(p.teamId).toBeNull();
      // The order is the Super Admin's alone, who gets no work notification rows (ADR 0056), only the list refresh.
      expect(await prisma.notification.count({ where: { type: 'ORDER_ADDED', recipientId: boss.id, payload: { path: ['projectId'], equals: p.id } } })).toBe(0);
    }
    expect((await byClient(client(5)))[0].deliveredBy).toBe('Pixel Crew');
    await prisma.membership.deleteMany({ where: { userId: boss.id } });
    invalidateOrgTree();
  });

  const autoAudit = (profileId: string) => prisma.auditLog.findFirst({ where: { entity: 'PROFILE', entityId: profileId, action: 'CREATE' }, select: { actorId: true, meta: true } });

  it('ADR 0127: a Sales member adding a profile not in the portal makes it on their own team and links the project', async () => {
    const name = `ki_${tag}_ghost`;
    tab = [HEADER, row({ client: client(6), profile: name })];
    const res = await create(salesA, client(6), name);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const profiles = await prisma.profile.findMany({ where: { name }, select: { id: true, salesTeamId: true } });
    expect(profiles).toEqual([{ id: expect.any(String), salesTeamId: teamA }]);
    const [p] = await byClient(client(6));
    expect(p.profileId).toBe(profiles[0].id);
    expect(p.name).toContain(name);
    expect(await autoAudit(profiles[0].id)).toMatchObject({ actorId: salesA.id, meta: { auto: true, source: 'manual' } });
    // On shift, the member holds the profile they just made, so they can open the order.
    expect((await prisma.profileHold.findFirstOrThrow({ where: { profileId: profiles[0].id, endedAt: null }, select: { userId: true } })).userId).toBe(salesA.id);
  });

  it('ADR 0127: the Super Admin adding a profile not in the portal makes it Unassigned', async () => {
    const name = `ki_${tag}_ghost_sa`;
    tab = [HEADER, row({ client: client(60), profile: name })];
    expect((await create(admin, client(60), name)).status).toBe(201);
    const [profile] = await prisma.profile.findMany({ where: { name }, select: { id: true, salesTeamId: true } });
    expect(profile.salesTeamId).toBeNull();
    expect((await byClient(client(60)))[0].profileId).toBe(profile.id);
    expect(await autoAudit(profile.id)).toMatchObject({ actorId: admin.id, meta: { auto: true, source: 'manual' } });
  });

  it('ADR 0127: another spelling or an old name reuses the profile; a hidden name is refused; nothing is duplicated', async () => {
    const old = `ki_${tag}_oldname`;
    const renamed = `ki_${tag}_newname`;
    const p = await prisma.profile.create({ data: { name: old }, select: { id: true } });
    await prisma.profile.update({ where: { id: p.id }, data: { name: renamed } });
    const hidden = `ki_${tag}_hidden`;
    await prisma.profile.create({ data: { name: hidden, isActive: false } });
    const spelled = `  ${renamed.toUpperCase()} `;
    tab = [HEADER, row({ client: client(61), profile: old }), row({ client: client(62), profile: spelled }), row({ client: client(63), profile: hidden })];
    expect((await create(admin, client(61), old)).status).toBe(201);
    expect((await create(admin, client(62), spelled.trim())).status).toBe(201);
    expect((await byClient(client(61)))[0].profileId).toBe(p.id);
    expect((await byClient(client(62)))[0].profileId).toBe(p.id);
    const refused = await create(admin, client(63), hidden);
    expect([refused.status, refused.body.message]).toEqual([422, PROFILE_HIDDEN]);
    expect(await byClient(client(63))).toHaveLength(0);
    const keys = [old, renamed, hidden];
    expect(await prisma.profile.count({ where: { OR: keys.map((k) => ({ name: { equals: k, mode: 'insensitive' as const } })) } })).toBe(2);
  });

  it('ADR 0127: two adds of the same new profile at once make one profile', async () => {
    const name = `ki_${tag}_twice`;
    tab = [HEADER, row({ client: client(64), profile: name }), row({ client: client(65), profile: name })];
    const [a, b] = await Promise.all([create(admin, client(64), name), create(admin, client(65), name)]);
    expect([a.status, b.status].sort()).toEqual([201, 201]);
    const made = await prisma.profile.findMany({ where: { name }, select: { id: true } });
    expect(made).toHaveLength(1);
    expect((await byClient(client(64)))[0].profileId).toBe(made[0].id);
    expect((await byClient(client(65)))[0].profileId).toBe(made[0].id);
    // Without the KAM lock, the unique name key decides: the second writer reads the first one's profile back.
    const raw = `ki_${tag}_race`;
    const [x, y] = await Promise.all(
      [0, 1].map(() => prisma.$transaction((tx) => ensureProfile(tx, raw, { salesTeamId: null, actorId: null, source: 'sync' }))),
    );
    expect(x.status !== 'hidden' && y.status !== 'hidden' && x.profileId === y.profileId).toBe(true);
    expect(await prisma.profile.count({ where: { name: raw } })).toBe(1);
  });

  it("refuses another Sales team's profile (ADR 0060); Operation users may not import", async () => {
    tab = [HEADER, row({ client: client(7) })];
    expect((await create(opsMember, client(7))).status).toBe(403);
    const res = await create(salesB, client(7));
    expect(res.status).toBe(403);
    expect(res.body.message).toBe('This profile belongs to another team. Only its own team can import it.');
    expect(await byClient(client(7))).toHaveLength(0);
  });

  it('lets the Lead above the team and Super Admin import the profile', async () => {
    tab = [HEADER, row({ client: client(10) }), row({ client: client(11) })];
    expect((await create(salesLead, client(10))).status).toBe(201);
    expect((await create(admin, client(11))).status).toBe(201);
    expect(await byClient(client(10))).toHaveLength(1);
    expect(await byClient(client(11))).toHaveLength(1);
  });

  it('validates the body strictly', async () => {
    const res = await request(app).post('/api/v1/work/kam-import').set(auth(salesA.id)).send({ clientUserId: client(8), profileName: alpha, sheetRow: 2 });
    expect(res.status).toBe(400);
  });
});

describe('sheet problems', () => {
  it('search keeps working from the mirror while the sheet is down; create answers 503, and 409 when no tab is set; nothing is written', async () => {
    tab = [HEADER, row({ client: client(9) })];
    await get(salesA, client(9));
    kamSheet.readTab = async () => {
      throw new Error('boom');
    };
    const down = await search(salesA, client(9));
    expect(down.status).toBe(200);
    expect(down.body.data.rows).toHaveLength(1);
    const downCreate = await create(salesA, client(9));
    expect(downCreate.status).toBe(503);
    kamSheet.currentSource = async () => null;
    expect((await search(salesA, client(9))).status).toBe(409);
    const none = await create(salesA, client(9));
    expect(none.status).toBe(409);
    expect(none.body.message).toBe('No KAM sheet is set for this month yet.');
    expect(await byClient(client(9))).toHaveLength(0);
  });
});

describe('a row added after the last mirror refresh (ADR 0076)', () => {
  it('a miss reads the sheet once and finds the new row; a second miss within the window does not read again; a down sheet still answers 200', async () => {
    tab = [HEADER, row({ client: client(20) })];
    await get(salesA, client(20)); // the mirror now holds client 20 only
    tab = [...tab, row({ client: client(21) })]; // typed into the sheet after the job ran
    resetLiveMissRead();
    let reads = 0;
    kamSheet.readTab = async () => {
      reads++;
      return tab;
    };
    const fresh = await search(salesA, client(21));
    expect(fresh.status).toBe(200);
    expect(fresh.body.data.rows).toHaveLength(1);
    expect(reads).toBe(1);
    const unknown = await search(salesA, client(22));
    expect(unknown.status).toBe(200);
    expect(unknown.body.data.rows).toHaveLength(0);
    expect(reads).toBe(1); // inside the window: no second read
    resetLiveMissRead();
    kamSheet.readTab = async () => {
      throw new Error('boom');
    };
    const down = await search(salesA, client(23));
    expect(down.status).toBe(200);
    expect(down.body.data.rows).toHaveLength(0);
  });
});

describe('automatic import (ADR 0103, ADR 0120)', () => {
  it('creates every new project with its orders, skips rows it cannot use, and never makes one twice', async () => {
    tab = [
      HEADER,
      row({ client: client(40), order: `FO${tag}40` }),
      row({ client: client(41), order: `FO${tag}41` }),
      row({ client: client(42), profile: 'Ghost Profile', team: '' }),
      row({ client: client(43), sheet: '' }),
      row({ client: client(44), order: `FO${tag}44`, status: 'Delivered' }),
      row({ client: client(45), order: `FO${tag}45`, status: 'Cancelled' }),
      // One order delivered and one running: the project is running.
      row({ client: client(46), order: `FO${tag}46`, status: 'Delivered' }),
      row({ client: client(46), order: `FO${tag}47` }),
    ];
    const first = await autoImportNew();
    expect(first.status).toBe('done');
    if (first.status !== 'done') return;
    const mine = (await prisma.project.findMany({ where: { clientUserId: { in: [client(40), client(41), client(42), client(43)] } }, select: { clientUserId: true, id: true } }));
    expect(mine.map((p) => p.clientUserId).sort()).toEqual([client(40), client(41)]);
    expect(first.skipped.map((s) => s.key).some((k) => k.startsWith(client(42).toLowerCase()))).toBe(true);
    expect(first.skipped.map((s) => s.key).some((k) => k.startsWith(client(43).toLowerCase()))).toBe(true);
    expect(await prisma.order.count({ where: { projectId: { in: mine.map((p) => p.id) } } })).toBe(2);
    expect(await prisma.workEvent.count({ where: { projectId: { in: mine.map((p) => p.id) }, type: 'INSTRUCTION_SHEET' } })).toBe(2);
    // ADR 0120: delivered and cancelled orders come in too, with their own status.
    expect(await byClient(client(44))).toEqual([expect.objectContaining({ status: 'DELIVERED' })]);
    expect(await byClient(client(45))).toEqual([expect.objectContaining({ status: 'CANCELLED' })]);
    expect(await byClient(client(46))).toHaveLength(1);
    expect(await prisma.order.count({ where: { project: { clientUserId: client(46) } } })).toBe(2);
    // Manual import of one it already made finds it instead of making another.
    const again = await create(salesA, client(40));
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(await byClient(client(40))).toHaveLength(1);
    const second = await autoImportNew();
    expect(second.status === 'done' && second.created).toBe(0);
    expect(await byClient(client(41))).toHaveLength(1);
  });

  it('ADR 0127: a profile not in the portal is made Unassigned and the new project is linked to it', async () => {
    const name = `ki_${tag}_autosync`;
    tab = [HEADER, row({ client: client(66), order: `FO${tag}66`, profile: name })];
    const res = await autoImportNew();
    expect(res.status).toBe('done');
    const [profile] = await prisma.profile.findMany({ where: { name }, select: { id: true, salesTeamId: true } });
    expect(profile.salesTeamId).toBeNull();
    const [p] = await byClient(client(66));
    expect(p.profileId).toBe(profile.id);
    expect(await prisma.auditLog.findFirst({ where: { entity: 'PROFILE', entityId: profile.id, action: 'CREATE' }, select: { actorId: true, meta: true } })).toMatchObject({
      actorId: null,
      meta: { auto: true, source: 'sync' },
    });
    expect((await autoImportNew()).status).toBe('done');
    expect(await prisma.profile.count({ where: { name } })).toBe(1);
  });

  it('reports a sheet that cannot be read or is not set, and creates nothing', async () => {
    kamSheet.readTab = async () => {
      throw new Error('boom');
    };
    expect((await autoImportNew()).status).toBe('failed');
    kamSheet.currentSource = async () => null;
    expect((await autoImportNew()).status).toBe('no-source');
  });
});
