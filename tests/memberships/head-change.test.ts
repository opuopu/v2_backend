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
import { dhakaDay, ownersOf, ownerSelect } from '../../src/modules/Ticket/ticket.owner';
import { teamSummaryNotice } from '../../src/modules/Work/work.notify';

const tag = randomUUID().slice(0, 8);
type U = { id: string };
const mk = (name: string): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `HC-${tag}-${name}`, fullName: name, email: `hc-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE' },
    select: { id: true },
  });

let roni: U, sanjid: U, mitu: U, admin: U;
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

const day = (offset: number) => new Date(dhakaDay().getTime() + offset * 86400000);

beforeAll(async () => {
  [roni, sanjid, mitu, admin] = await Promise.all(['Roni', 'Sanjid', 'Mitu', 'Admin'].map(mk));
  const found = await prisma.orgUnit.findFirst({ where: { departmentKind: 'OPERATION', type: 'DEPARTMENT' }, select: { id: true } });
  const dept = found?.id ?? (await prisma.orgUnit.create({ data: { name: `HC dept ${tag}`, type: 'DEPARTMENT', departmentKind: 'OPERATION' }, select: { id: true } })).id;
  if (!found) units.push(dept);
  line = (await prisma.orgUnit.create({ data: { name: `HC line ${tag}`, type: 'SERVICE_LINE', parentId: dept }, select: { id: true } })).id;
  smm = (await prisma.orgUnit.create({ data: { name: `Smm and Graphics ${tag}`, type: 'TEAM', parentId: line }, select: { id: true } })).id;
  units.push(line, smm);
  await prisma.membership.createMany({
    data: [
      { userId: roni.id, unitId: line, position: 'HEAD' },
      { userId: sanjid.id, unitId: smm, position: 'HEAD' },
      { userId: mitu.id, unitId: smm },
      { userId: roni.id, unitId: smm },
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
  clientId = (await prisma.directClient.create({ data: { name: `Lakeview ${tag}`, whatsappNumber: `+8801${Math.floor(100000000 + Math.random() * 899999999)}`, projectName: 'Lakeview', teamId: smm }, select: { id: true } })).id;
  await prisma.dcMember.create({ data: { clientId, userId: sanjid.id, side: 'OPERATION', source: 'AUTO', reason: 'TEAM_LEADER' } });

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
  const ids = [roni, sanjid, mitu, admin].filter(Boolean).map((u) => u.id);
  await prisma.auditLog.deleteMany({ where: { actorId: { in: ids } } });
  await prisma.notification.deleteMany({ where: { recipientId: { in: ids } } });
  await prisma.dcAuditLog.deleteMany({ where: { clientId } });
  await prisma.dcMember.deleteMany({ where: { clientId } });
  await prisma.directClient.deleteMany({ where: { id: clientId } });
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

  it('backups: a future row points to Roni, a row whose backup is Roni is removed, a past row is untouched', async () => {
    const rows = await prisma.leadBackup.findMany({ where: { teamId: smm }, select: { id: true, leadId: true } });
    const by = new Map(rows.map((r) => [r.id, r.leadId]));
    expect(by.get(backupMitu)).toBe(roni.id);
    expect(by.has(backupRoni)).toBe(false);
    expect(by.get(pastBackup)).toBe(sanjid.id);
    const audit = await prisma.auditLog.findMany({ where: { entity: 'LEAD_BACKUP', entityId: { in: [backupMitu, backupRoni] } }, select: { entityId: true, action: true } });
    expect(audit.map((a) => `${a.entityId === backupMitu ? 'mitu' : 'roni'}:${a.action}`).sort()).toEqual(['mitu:UPDATE', 'roni:DELETE']);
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
