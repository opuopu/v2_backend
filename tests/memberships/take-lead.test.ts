import { randomUUID } from 'crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// ADR 0146 "Take the lead": the Head of an Operation service line makes themself the Lead of a team of that line.
// Maya heads line A; Nabil is a second Manager of line A and leads Copy desk; Omar heads line B; Dipu is line A's
// Deputy; Sami is a Sales department Manager. Real database.

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => ({
  personalChannel: (id: string) => `personal:${id}`,
  broadcast: async () => undefined,
  broadcastStrict: async () => undefined,
  disconnect: async () => undefined,
}));
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async () => undefined }));

import { getOrgTree, invalidateOrgTree } from '../../src/authz/orgTree';
import type { Actor } from '../../src/authz/types';
import { prisma } from '../../src/lib/prisma';
import { changeLead, getOrgTreeView } from '../../src/modules/OrgUnit/orgUnit.service';

const tag = randomUUID().slice(0, 8);
type U = { id: string };
const mk = (name: string, systemRole: 'USER' | 'SUPER_ADMIN' = 'USER'): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `TL-${tag}-${name}`, fullName: `${name} ${tag}`, email: `tl-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', systemRole },
    select: { id: true },
  });

let maya: U, nabil: U, omar: U, dipu: U, sami: U, tanim: U, rafi: U, admin: U;
const units: string[] = [];
let lineA = '';
let lineB = '';
let design = '';
let copyDesk = '';
let video = '';
let clientId = '';

const actorOf = async (u: U): Promise<Actor> => {
  const row = await prisma.user.findUniqueOrThrow({ where: { id: u.id }, select: { systemRole: true, memberships: { select: { unitId: true, position: true } } } });
  return { id: u.id, systemRole: row.systemRole, accountStatus: 'ACTIVE', deleted: false, memberships: row.memberships, toolPermissions: [], isComplaintManager: false } as unknown as Actor;
};
const take = async (u: U, teamId: string) => {
  invalidateOrgTree();
  return changeLead(await actorOf(u), await getOrgTree(), teamId, { userId: u.id });
};
const posts = async (u: U) =>
  (await prisma.membership.findMany({ where: { userId: u.id }, select: { unitId: true, position: true } })).map((m) => `${m.unitId}:${m.position}`).sort();
const treeUnit = async (u: U, teamId: string) => {
  invalidateOrgTree();
  const view = await getOrgTreeView(await actorOf(u), await getOrgTree());
  return view.units.find((x) => x.id === teamId)!;
};

beforeAll(async () => {
  [maya, nabil, omar, dipu, sami, tanim, rafi] = await Promise.all(['Maya', 'Nabil', 'Omar', 'Dipu', 'Sami', 'Tanim', 'Rafi'].map((n) => mk(n)));
  admin = await mk('Admin', 'SUPER_ADMIN');
  const dept = async (kind: 'OPERATION' | 'SALES') => {
    const found = await prisma.orgUnit.findFirst({ where: { departmentKind: kind, type: 'DEPARTMENT' }, select: { id: true } });
    if (found) return found.id;
    const id = (await prisma.orgUnit.create({ data: { name: `TL ${kind} ${tag}`, type: 'DEPARTMENT', departmentKind: kind }, select: { id: true } })).id;
    units.push(id);
    return id;
  };
  const ops = await dept('OPERATION');
  const sales = await dept('SALES');
  const unit = async (name: string, type: 'SERVICE_LINE' | 'TEAM', parentId: string) => {
    const id = (await prisma.orgUnit.create({ data: { name: `${name} ${tag}`, type, parentId }, select: { id: true } })).id;
    units.push(id);
    return id;
  };
  lineA = await unit('Line A', 'SERVICE_LINE', ops);
  lineB = await unit('Line B', 'SERVICE_LINE', ops);
  design = await unit('Design', 'TEAM', lineA);
  copyDesk = await unit('Copy desk', 'TEAM', lineA);
  video = await unit('Video', 'TEAM', lineA);
  await prisma.membership.createMany({
    data: [
      { userId: maya.id, unitId: lineA, position: 'HEAD' },
      { userId: nabil.id, unitId: lineA, position: 'HEAD' },
      { userId: nabil.id, unitId: copyDesk, position: 'HEAD' },
      { userId: dipu.id, unitId: lineA, position: 'DEPUTY' },
      { userId: omar.id, unitId: lineB, position: 'HEAD' },
      { userId: sami.id, unitId: sales, position: 'MANAGER' },
      { userId: tanim.id, unitId: design, position: 'HEAD' },
      { userId: rafi.id, unitId: design },
    ],
  });
  clientId = (
    await prisma.directClient.create({
      data: { name: `Bayside ${tag}`, whatsappNumber: `+8801${Math.floor(100000000 + Math.random() * 899999999)}`, projectName: 'Bayside', teamId: video },
      select: { id: true },
    })
  ).id;
  invalidateOrgTree();
});

afterAll(async () => {
  const ids = [maya, nabil, omar, dipu, sami, tanim, rafi, admin].filter(Boolean).map((u) => u.id);
  await prisma.auditLog.deleteMany({ where: { actorId: { in: ids } } });
  await prisma.dcAuditLog.deleteMany({ where: { clientId } });
  await prisma.dcMember.deleteMany({ where: { clientId } });
  await prisma.directClient.deleteMany({ where: { id: clientId } });
  await prisma.membership.deleteMany({ where: { userId: { in: ids } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('who may take the lead', () => {
  it('the tree offers it only to the Head of the team\'s line', async () => {
    expect((await treeUnit(maya, design)).canTakeLead).toBe(true);
    for (const u of [omar, dipu, sami, admin, tanim]) expect((await treeUnit(u, design)).canTakeLead).toBe(false);
  });

  it('a Manager of another line, the line Deputy, a Sales Manager and the Super Admin are refused', async () => {
    for (const u of [omar, dipu, sami, admin]) await expect(take(u, design)).rejects.toMatchObject({ statusCode: 403 });
    expect(await posts(tanim)).toEqual([`${design}:HEAD`]);
  });
});

describe('taking the lead', () => {
  it('Maya takes Design: Tanim becomes a member, Maya keeps the line post', async () => {
    const res = await take(maya, design);
    expect(res.lead.userId).toBe(maya.id);
    expect(await posts(tanim)).toEqual([`${design}:MEMBER`]);
    expect(await posts(maya)).toEqual([`${design}:HEAD`, `${lineA}:HEAD`].sort());
  });

  it('taking it again gives 400', async () => {
    await expect(take(maya, design)).rejects.toMatchObject({ statusCode: 400 });
  });

  it('the tree marks Maya as Lead and Manager, and no longer offers her to take it', async () => {
    const unit = await treeUnit(admin, design);
    const by = new Map(unit.members.map((m) => [m.userId, m]));
    expect(by.get(maya.id)?.alsoManager).toBe(true);
    expect(by.get(tanim.id)?.alsoManager).toBe(false);
    expect(by.get(rafi.id)?.alsoManager).toBe(false);
    expect((await treeUnit(maya, design)).canTakeLead).toBe(false);
  });

  it('Copy desk, led by Nabil (another Manager of the line): Nabil leaves the team and keeps the line post', async () => {
    await take(maya, copyDesk);
    expect(await posts(nabil)).toEqual([`${lineA}:HEAD`]);
    expect((await prisma.membership.findFirstOrThrow({ where: { unitId: copyDesk, position: 'HEAD' }, select: { userId: true } })).userId).toBe(maya.id);
  });

  it('Video, with no Lead: Maya becomes Lead and joins its client chat at once', async () => {
    await take(maya, video);
    const row = await prisma.dcMember.findUniqueOrThrow({ where: { clientId_userId: { clientId, userId: maya.id } }, select: { leftAt: true, reason: true } });
    expect(row).toEqual({ leftAt: null, reason: 'TEAM_LEADER' });
  });
});
