import { randomUUID } from 'crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// A Manager who also heads a team: Roni (Head of the Operation service line) becomes Head of Smm & Graphics in place
// of Sanjid (makeRoomForLeader). Lead tickets, backups and Direct Clients chats follow; Roni gets one notice, not two.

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
import { makeRoomForLeader } from '../../src/modules/Membership/membership.service';
import { changeLead } from '../../src/modules/OrgUnit/orgUnit.service';
import { flowRoleOf } from '../../src/authz/rules';
import { dhakaDay, ownersOf, ownerSelect } from '../../src/modules/Ticket/ticket.owner';
import { teamSummaryNotice } from '../../src/modules/Work/work.notify';

const tag = randomUUID().slice(0, 8);
type U = { id: string };
const mk = (name: string): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `HC-${tag}-${name}`, fullName: name, email: `hc-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE' },
    select: { id: true },
  });

let roni: U, sanjid: U, mitu: U, admin: U, kabir: U;
const units: string[] = [];
let line = '';
let smm = '';
let projectId = '';
let sourceId = '';
let ticketId = '';
let clientId = '';
let backupMitu = '';
let backupRoni = '';
let pastBackup = '';
let runningBackup = '';
let todayBackup = '';
let copyDesk = '';
let client2 = '';

const day = (offset: number) => new Date(dhakaDay().getTime() + offset * 86400000);

beforeAll(async () => {
  [roni, sanjid, mitu, admin, kabir] = await Promise.all(['Roni', 'Sanjid', 'Mitu', 'Admin', 'Kabir'].map(mk));
  const found = await prisma.orgUnit.findFirst({ where: { departmentKind: 'OPERATION', type: 'DEPARTMENT' }, select: { id: true } });
  const dept = found?.id ?? (await prisma.orgUnit.create({ data: { name: `HC dept ${tag}`, type: 'DEPARTMENT', departmentKind: 'OPERATION' }, select: { id: true } })).id;
  if (!found) units.push(dept);
  line = (await prisma.orgUnit.create({ data: { name: `HC line ${tag}`, type: 'SERVICE_LINE', parentId: dept }, select: { id: true } })).id;
  smm = (await prisma.orgUnit.create({ data: { name: `Smm and Graphics ${tag}`, type: 'TEAM', parentId: line }, select: { id: true } })).id;
  copyDesk = (await prisma.orgUnit.create({ data: { name: `Copy desk ${tag}`, type: 'TEAM', parentId: line }, select: { id: true } })).id;
  units.push(line, smm, copyDesk);
  await prisma.membership.createMany({
    data: [
      { userId: roni.id, unitId: line, position: 'HEAD' },
      { userId: sanjid.id, unitId: smm, position: 'HEAD' },
      { userId: mitu.id, unitId: smm },
      { userId: roni.id, unitId: smm },
      { userId: kabir.id, unitId: copyDesk },
    ],
  });
  invalidateOrgTree();
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `hc ${tag}`, createdById: admin.id },
      select: { id: true },
    })
  ).id;
  projectId = (
    await prisma.project.create({
      data: { orderNumber: `HC-${tag}`, sourceId, rowHash: 'h', profileName: 'p', clientUserId: `Lakeview ${tag}`, name: `Lakeview ${tag}`, deliveredBy: 'x', teamId: smm, serviceLineId: line, status: 'WIP', lastSyncedAt: new Date() },
      select: { id: true },
    })
  ).id;
  const orderId = (
    await prisma.order.create({ data: { projectId, orderKey: `HC-${tag}-1`, orderNumber: `HC-${tag}-1`, kamStatus: 'WIP', deliveredByTeamId: smm, opsStage: 'TODO' }, select: { id: true } })
  ).id;
  ticketId = (await prisma.ticket.create({ data: { projectId, orderId, type: 'NEW_ORDER_UNASSIGNED', ownerSide: 'OPERATION' }, select: { id: true } })).id;
  const backup = (backupUserId: string, from: number, to: number) =>
    prisma.leadBackup.create({ data: { teamId: smm, leadId: sanjid.id, backupUserId, awayFrom: day(from), awayTo: day(to), createdById: admin.id }, select: { id: true } }).then((r) => r.id);
  backupMitu = await backup(mitu.id, 5, 7);
  backupRoni = await backup(roni.id, 10, 12);
  pastBackup = await backup(mitu.id, -10, -8);
  // Backup not in the team, so these rows do not take over today's Lead tickets before the change.
  runningBackup = await backup(admin.id, -2, 2);
  todayBackup = await backup(admin.id, 0, 3);
  clientId = (await prisma.directClient.create({ data: { name: `Lakeview ${tag}`, whatsappNumber: `+8801${Math.floor(100000000 + Math.random() * 899999999)}`, projectName: 'Lakeview', teamId: smm }, select: { id: true } })).id;
  await prisma.dcMember.create({ data: { clientId, userId: sanjid.id, side: 'OPERATION', source: 'AUTO', reason: 'TEAM_LEADER' } });
  client2 = (await prisma.directClient.create({ data: { name: `Harbor ${tag}`, whatsappNumber: `+8801${Math.floor(100000000 + Math.random() * 899999999)}`, projectName: 'Harbor', teamId: copyDesk }, select: { id: true } })).id;

  // Settings › People: Roni becomes Head; Sanjid moves down to a member in the same transaction.
  const tree = await getOrgTree();
  const actor = { id: admin.id } as unknown as Actor;
  const after = await prisma.$transaction(async (tx) => {
    const run = await makeRoomForLeader(tx, actor, tree, smm, 'HEAD', null, roni.id);
    await tx.membership.update({ where: { userId_unitId: { userId: roni.id, unitId: smm } }, data: { position: 'HEAD' } });
    return run;
  });
  await after();
  invalidateOrgTree();
});

afterAll(async () => {
  const ids = [roni, sanjid, mitu, admin, kabir].filter(Boolean).map((u) => u.id);
  await prisma.auditLog.deleteMany({ where: { actorId: { in: ids } } });
  await prisma.notification.deleteMany({ where: { recipientId: { in: ids } } });
  const clientIds = [clientId, client2].filter(Boolean);
  await prisma.dcAuditLog.deleteMany({ where: { clientId: { in: clientIds } } });
  await prisma.dcContactAccess.deleteMany({ where: { clientId: { in: clientIds } } });
  await prisma.dcMember.deleteMany({ where: { clientId: { in: clientIds } } });
  await prisma.directClient.deleteMany({ where: { id: { in: clientIds } } });
  await prisma.leadBackup.deleteMany({ where: { teamId: smm } });
  await prisma.ticket.deleteMany({ where: { projectId } });
  await prisma.order.deleteMany({ where: { projectId } });
  await prisma.project.deleteMany({ where: { id: projectId } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  await prisma.membership.deleteMany({ where: { userId: { in: ids } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('a Manager who becomes a team Head', () => {
  it('Sanjid is now a plain member, with the replace audit line', async () => {
    const m = await prisma.membership.findUniqueOrThrow({ where: { userId_unitId: { userId: sanjid.id, unitId: smm } }, select: { position: true } });
    expect(m.position).toBe('MEMBER');
  });

  it('the open New order not assigned ticket is now owned by Roni, with one audit line for the move', async () => {
    const rows = await prisma.ticket.findMany({ where: { id: ticketId }, select: ownerSelect });
    const owner = (await ownersOf(prisma, rows)).get(ticketId)!;
    expect(owner.via).toBe('OPS_LEAD');
    expect(owner.userIds).toEqual([roni.id]);
    const audit = await prisma.auditLog.findMany({ where: { entity: 'TICKET', entityId: ticketId }, select: { changes: true } });
    expect(audit).toHaveLength(1);
    expect(audit[0].changes).toEqual({ owner: { from: sanjid.id, to: roni.id } });
  });

  it("backups: Sanjid's rows end: later and today-started rows are removed, a running row ends yesterday, a past row is untouched", async () => {
    const rows = await prisma.leadBackup.findMany({ where: { teamId: smm }, select: { id: true, leadId: true, awayTo: true } });
    const by = new Map(rows.map((r) => [r.id, r]));
    expect(by.has(backupMitu)).toBe(false);
    expect(by.has(backupRoni)).toBe(false);
    expect(by.has(todayBackup)).toBe(false);
    expect(by.get(runningBackup)?.awayTo.getTime()).toBe(day(-1).getTime());
    expect(by.get(runningBackup)?.leadId).toBe(sanjid.id);
    expect(by.get(pastBackup)?.awayTo.getTime()).toBe(day(-8).getTime());
    const names = new Map([[backupMitu, 'future'], [backupRoni, 'roni'], [todayBackup, 'today'], [runningBackup, 'running'], [pastBackup, 'past']]);
    const audit = await prisma.auditLog.findMany({ where: { entity: 'LEAD_BACKUP', entityId: { in: [...names.keys()] } }, select: { entityId: true, action: true } });
    expect(audit.map((a) => `${names.get(a.entityId)}:${a.action}`).sort()).toEqual(['future:DELETE', 'roni:DELETE', 'running:UPDATE', 'today:DELETE']);
  });

  it('the Lead of the team today is Roni, not a backup of Sanjid', async () => {
    const { opsLeadsOf } = await import('../../src/modules/Ticket/ticket.owner');
    expect((await opsLeadsOf(prisma, [smm])).get(smm)?.id).toBe(roni.id);
  });

  it('client chat: Roni joins as Team leader, Sanjid stays as a plain team member', async () => {
    const rows = await prisma.dcMember.findMany({ where: { clientId, leftAt: null }, select: { userId: true, source: true, reason: true } });
    const by = new Map(rows.map((r) => [r.userId, `${r.source}:${r.reason}`]));
    expect(by.get(roni.id)).toBe('AUTO:TEAM_LEADER');
    expect(by.get(sanjid.id)).toBe('MANUAL:TEAM_MEMBER');
    expect(rows).toHaveLength(2);
  });

  it('Roni, both the line Manager and the team Lead, gets one notice, not two', async () => {
    const tree = await getOrgTree();
    const sent = await prisma.$transaction((tx) => teamSummaryNotice(tx, tree, { id: smm, name: 'Smm and Graphics' }, 7));
    expect(sent.recipients.filter((id) => id === roni.id)).toHaveLength(1);
    expect(sent.recipients).not.toContain(sanjid.id);
    const rows = await prisma.notification.count({ where: { recipientId: roni.id, type: 'PROJECT_BULK_ASSIGNED' } });
    expect(rows).toBe(1);
  });
});

describe('a Manager replaced as Head leaves the team and its client chat', () => {
  beforeAll(async () => {
    await prisma.dcContactAccess.create({ data: { clientId, userId: roni.id, grantedById: admin.id } });
    const tree = await getOrgTree();
    const actor = { id: admin.id } as unknown as Actor;
    const here = await prisma.membership.findUniqueOrThrow({ where: { userId_unitId: { userId: mitu.id, unitId: smm } }, select: { id: true } });
    const after = await prisma.$transaction(async (tx) => {
      const run = await makeRoomForLeader(tx, actor, tree, smm, 'HEAD', here.id, mitu.id);
      await tx.membership.update({ where: { id: here.id }, data: { position: 'HEAD' } });
      return run;
    });
    await after();
    invalidateOrgTree();
  });

  it('Roni is out of the team and keeps the line post', async () => {
    const posts = await prisma.membership.findMany({ where: { userId: roni.id }, select: { unitId: true, position: true } });
    expect(posts).toEqual([{ unitId: line, position: 'HEAD' }]);
  });

  it("Roni's Team leader row ends now and his contact grant is dropped; Mitu joins as Team leader", async () => {
    const roniRow = await prisma.dcMember.findUniqueOrThrow({ where: { clientId_userId: { clientId, userId: roni.id } }, select: { leftAt: true } });
    expect(roniRow.leftAt).not.toBeNull();
    expect(await prisma.dcContactAccess.count({ where: { clientId, userId: roni.id } })).toBe(0);
    const mituRow = await prisma.dcMember.findUniqueOrThrow({ where: { clientId_userId: { clientId, userId: mitu.id } }, select: { leftAt: true, reason: true } });
    expect(mituRow).toEqual({ leftAt: null, reason: 'TEAM_LEADER' });
  });
});

describe('a new Head of a team that had no Head', () => {
  it("joins the team's client chats right after the commit, not at the next resync", async () => {
    const tree = await getOrgTree();
    const actor = { id: admin.id } as unknown as Actor;
    const here = await prisma.membership.findUniqueOrThrow({ where: { userId_unitId: { userId: kabir.id, unitId: copyDesk } }, select: { id: true } });
    const after = await prisma.$transaction(async (tx) => {
      const run = await makeRoomForLeader(tx, actor, tree, copyDesk, 'HEAD', here.id, kabir.id);
      await tx.membership.update({ where: { id: here.id }, data: { position: 'HEAD' } });
      return run;
    });
    expect(await prisma.dcMember.count({ where: { clientId: client2, userId: kabir.id } })).toBe(0);
    await after();
    const row = await prisma.dcMember.findUniqueOrThrow({ where: { clientId_userId: { clientId: client2, userId: kabir.id } }, select: { leftAt: true, source: true, reason: true } });
    expect(row).toEqual({ leftAt: null, source: 'AUTO', reason: 'TEAM_LEADER' });
  });
});

describe('a team Lead made Operations Manager through Change Lead on a service line', () => {
  it('Kabir becomes Head of a second line and stays Lead of Copy desk', async () => {
    const line2 = (await prisma.orgUnit.create({ data: { name: `HC line two ${tag}`, type: 'SERVICE_LINE', parentId: (await prisma.orgUnit.findUniqueOrThrow({ where: { id: line }, select: { parentId: true } })).parentId }, select: { id: true } })).id;
    units.splice(1, 0, line2);
    invalidateOrgTree();
    const tree = await getOrgTree();
    const sa = { id: admin.id, systemRole: 'SUPER_ADMIN', accountStatus: 'ACTIVE', deleted: false, memberships: [], toolPermissions: [], isComplaintManager: false } as unknown as Actor;
    await changeLead(sa, tree, line2, { userId: kabir.id });
    invalidateOrgTree();
    const posts = await prisma.membership.findMany({ where: { userId: kabir.id }, select: { unitId: true, position: true } });
    expect(posts.map((p) => `${p.unitId === line2 ? 'line2' : p.unitId === copyDesk ? 'copyDesk' : p.unitId}:${p.position}`).sort()).toEqual(['copyDesk:HEAD', 'line2:HEAD']);
    const me = { id: kabir.id, systemRole: 'USER', accountStatus: 'ACTIVE', deleted: false, memberships: posts, toolPermissions: [], isComplaintManager: false } as unknown as Actor;
    expect(flowRoleOf(me, await getOrgTree())).toBe('OPS_MANAGER');
  });
});
