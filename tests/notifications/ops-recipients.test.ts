import { randomUUID } from 'crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// T-294 / ADR 0060 §6.3: a Sales action goes, on the Ops side, to the current order's assignee, the helpers and the
// Ops Lead (silent by default). With no assignee: the Ops Lead and the Lead's backup only. Never anyone on the Sales
// side, never a plain Ops member who is neither assignee nor helper, and never the person who lost the order.

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});

import { getOrgTree, invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';
import { dhakaDay } from '../../src/modules/Ticket/ticket.owner';
import { noticeAudience, noticeProjectSelect, projectEventPeople } from '../../src/modules/Work/work.notify';

const tag = randomUUID().slice(0, 8);
type U = { id: string };
const mk = (name: string): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `OR-${tag}-${name}`, fullName: name, email: `or-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE' },
    select: { id: true },
  });

// Ops (Crafters): Nusrat assignee, Hasan helper, Rafi member, Dina Deputy, Imran Head; Mona service line Head.
// Sales (Team A): Nadia and Tanvir members, Lina Lead.
let nusrat: U, hasan: U, rafi: U, dina: U, imran: U, mona: U, nadia: U, tanvir: U, lina: U;
const units: string[] = [];
let crafters = '';
let harbor = '';
let order = '';
let profileId = '';
let sourceId = '';

const dept = async (kind: 'SALES' | 'OPERATION') => {
  const found = await prisma.orgUnit.findFirst({ where: { departmentKind: kind, type: 'DEPARTMENT' }, select: { id: true } });
  if (found) return found.id;
  const id = (await prisma.orgUnit.create({ data: { name: `${kind} ${tag}`, type: 'DEPARTMENT', departmentKind: kind }, select: { id: true } })).id;
  units.push(id);
  return id;
};
const unit = async (name: string, type: 'SERVICE_LINE' | 'TEAM', parentId: string) => {
  const id = (await prisma.orgUnit.create({ data: { name: `${name} ${tag}`, type, parentId }, select: { id: true } })).id;
  units.push(id);
  return id;
};

const salesAction = async (type = 'WORK_ITEM_NEW') => {
  const p = await prisma.project.findUniqueOrThrow({ where: { id: harbor }, select: noticeProjectSelect });
  return noticeAudience(prisma, await getOrgTree(), p, ['OPERATION'], 'SALES', nadia.id, { type });
};
const setAssignee = (u: U | null) => prisma.order.update({ where: { id: order }, data: { assigneeId: u?.id ?? null, assignedAt: u ? new Date() : null } });
const noSalesSide = (ids: string[]) => {
  for (const u of [nadia, tanvir, lina]) expect(ids).not.toContain(u.id);
};

beforeAll(async () => {
  [nusrat, hasan, rafi, dina, imran, mona, nadia, tanvir, lina] = await Promise.all(['Nusrat', 'Hasan', 'Rafi', 'Dina', 'Imran', 'Mona', 'Nadia', 'Tanvir', 'Lina'].map(mk));
  const opsLine = await unit('OR ops line', 'SERVICE_LINE', await dept('OPERATION'));
  crafters = await unit('OR crafters', 'TEAM', opsLine);
  const teamA = await unit('OR sales A', 'TEAM', await unit('OR sales line', 'SERVICE_LINE', await dept('SALES')));
  await prisma.membership.createMany({
    data: [
      { userId: nusrat.id, unitId: crafters },
      { userId: hasan.id, unitId: crafters },
      { userId: rafi.id, unitId: crafters },
      { userId: dina.id, unitId: crafters, position: 'DEPUTY' },
      { userId: imran.id, unitId: crafters, position: 'HEAD' },
      { userId: mona.id, unitId: opsLine, position: 'HEAD' },
      { userId: nadia.id, unitId: teamA },
      { userId: tanvir.id, unitId: teamA },
      { userId: lina.id, unitId: teamA, position: 'HEAD' },
    ],
  });
  invalidateOrgTree();
  profileId = (await prisma.profile.create({ data: { name: `or_${tag}_a`, salesTeamId: teamA }, select: { id: true } })).id;
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `or ${tag}`, createdById: mona.id },
      select: { id: true },
    })
  ).id;
  harbor = (
    await prisma.project.create({
      data: {
        orderNumber: `OR-${tag}-harbor`, sourceId, rowHash: 'h', profileName: `or_${tag}_a`, profileId, clientUserId: `Harbor ${tag}`, name: `Harbor ${tag}`,
        deliveredBy: 'x', teamId: crafters, serviceLineId: opsLine, status: 'WIP', orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(),
      },
      select: { id: true },
    })
  ).id;
  order = (await prisma.order.create({ data: { projectId: harbor, orderKey: `OR-${tag}-1`, orderNumber: `OR-${tag}-1`, kamStatus: 'WIP' }, select: { id: true } })).id;
  await prisma.project.update({ where: { id: harbor }, data: { currentOrderId: order } });
  await prisma.projectHelper.create({ data: { projectId: harbor, userId: hasan.id, addedById: imran.id } });
});

afterAll(async () => {
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `OR-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  await prisma.leadBackup.deleteMany({ where: { teamId: crafters } });
  await prisma.project.updateMany({ where: { id: harbor }, data: { currentOrderId: null } });
  await prisma.projectHelper.deleteMany({ where: { projectId: harbor } });
  await prisma.order.deleteMany({ where: { projectId: harbor } });
  await prisma.project.deleteMany({ where: { id: harbor } });
  await prisma.profile.deleteMany({ where: { id: profileId } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

beforeEach(async () => {
  await prisma.leadBackup.deleteMany({ where: { teamId: crafters } });
  await setAssignee(null);
});

describe('Sales action, Ops side', () => {
  it('with an assignee and a helper: both loud, the Ops Lead silent; nobody else', async () => {
    await setAssignee(nusrat);
    const { delivery, quiet } = await salesAction();
    expect([...delivery.keys()].sort()).toEqual([nusrat.id, hasan.id, imran.id].sort());
    expect(delivery.get(nusrat.id)).toBe('normal');
    expect(delivery.get(hasan.id)).toBe('normal');
    expect(delivery.get(imran.id)).toBe('silent');
    noSalesSide([...delivery.keys(), ...quiet]);
    // Rafi is neither assignee nor helper: no notice and no live list update.
    expect([...delivery.keys(), ...quiet]).not.toContain(rafi.id);
    // The Deputy and the Manager see the list change but get no notice.
    expect(quiet).toEqual(expect.arrayContaining([dina.id, mona.id]));
  });

  it('with no assignee: the Ops Lead and the backup (the Deputy) only, both loud', async () => {
    const { delivery } = await salesAction();
    expect([...delivery.keys()].sort()).toEqual([imran.id, dina.id].sort());
    expect(delivery.get(imran.id)).toBe('normal');
    expect(delivery.get(dina.id)).toBe('normal');
  });

  it('during a backup period with no assignee: the backup stands in for the Lead', async () => {
    const day = dhakaDay();
    await prisma.leadBackup.create({ data: { teamId: crafters, leadId: imran.id, backupUserId: rafi.id, awayFrom: day, awayTo: day, createdById: imran.id } });
    const { delivery } = await salesAction();
    expect([...delivery.keys()]).toEqual([rafi.id]);
    expect(delivery.get(rafi.id)).toBe('normal');
  });

  it('after a reassign the old assignee gets nothing, neither notices nor project events', async () => {
    await setAssignee(nusrat);
    await setAssignee(rafi);
    const { delivery, quiet } = await salesAction();
    expect(delivery.get(rafi.id)).toBe('normal');
    expect([...delivery.keys(), ...quiet]).not.toContain(nusrat.id);
    const p = await prisma.project.findUniqueOrThrow({ where: { id: harbor }, select: noticeProjectSelect });
    const events = await projectEventPeople(prisma, await getOrgTree(), p);
    expect(events).toEqual(expect.arrayContaining([rafi.id, hasan.id, imran.id]));
    expect(events).not.toContain(nusrat.id);
  });

  it('a new order goes to the last assignee and the Lead, never the importer', async () => {
    await setAssignee(nusrat);
    const second = (await prisma.order.create({ data: { projectId: harbor, orderKey: `OR-${tag}-2`, orderNumber: `OR-${tag}-2`, kamStatus: 'WIP' }, select: { id: true } })).id;
    await prisma.project.update({ where: { id: harbor }, data: { currentOrderId: second } });
    try {
      const p = await prisma.project.findUniqueOrThrow({ where: { id: harbor }, select: noticeProjectSelect });
      const { delivery } = await noticeAudience(prisma, await getOrgTree(), p, ['OPERATION', 'SALES'], null, nadia.id, { type: 'ORDER_ADDED' });
      expect([...delivery.keys()]).toEqual(expect.arrayContaining([nusrat.id, imran.id]));
      expect([...delivery.keys()]).not.toContain(rafi.id);
      expect([...delivery.keys()]).not.toContain(nadia.id);
    } finally {
      await prisma.project.update({ where: { id: harbor }, data: { currentOrderId: order } });
      await prisma.order.delete({ where: { id: second } });
    }
  });

  it('a Client issue on a Delivered order goes to that order\'s assignee, even from its Delivered By team', async () => {
    // The current order belongs to Rafi; an older Delivered order was done by Sami of another team (its Delivered By team).
    await setAssignee(rafi);
    const sami = await mk('Sami');
    const opsLine = (await prisma.orgUnit.findUniqueOrThrow({ where: { id: crafters }, select: { parentId: true } })).parentId!;
    const harborside = await unit('OR harborside', 'TEAM', opsLine);
    await prisma.membership.create({ data: { userId: sami.id, unitId: harborside } });
    invalidateOrgTree();
    const old = (
      await prisma.order.create({
        data: { projectId: harbor, orderKey: `OR-${tag}-0`, orderNumber: `OR-${tag}-0`, kamStatus: 'DELIVERED', opsStage: 'DELIVERED', deliveredByTeamId: harborside, assigneeId: sami.id, assignedAt: new Date('2026-10-01') },
        select: { id: true },
      })
    ).id;
    try {
      const p = await prisma.project.findUniqueOrThrow({ where: { id: harbor }, select: noticeProjectSelect });
      const tree = await getOrgTree();
      const onOld = await noticeAudience(prisma, tree, p, ['OPERATION'], 'SALES', nadia.id, { type: 'WORK_ITEM_NEW', kind: 'CLIENT_ISSUE', orderId: old });
      expect(onOld.delivery.get(sami.id)).toBe('normal');
      expect(onOld.delivery.get(imran.id)).toBe('silent');
      expect(onOld.delivery.has(rafi.id)).toBe(false);
      // No order given: unchanged, the current order's assignee.
      const plain = await noticeAudience(prisma, tree, p, ['OPERATION'], 'SALES', nadia.id, { type: 'WORK_ITEM_NEW', kind: 'CLIENT_ISSUE' });
      expect(plain.delivery.get(rafi.id)).toBe('normal');
      expect(plain.delivery.has(sami.id)).toBe(false);
    } finally {
      await prisma.order.delete({ where: { id: old } });
    }
  });
});

describe('Managers hear new projects, tickets, issues and meetings (ADR 0077)', () => {
  const audience = async (type: string, kind?: string) => {
    const p = await prisma.project.findUniqueOrThrow({ where: { id: harbor }, select: noticeProjectSelect });
    return noticeAudience(prisma, await getOrgTree(), p, ['OPERATION'], 'SALES', nadia.id, { type, kind });
  };
  it('the Manager gets an issue, a meeting, a new order, a team change and a Client issue post', async () => {
    for (const [type, kind] of [['ISSUE_RAISED'], ['MEETING_SCHEDULED'], ['MEETING_CHANGED'], ['ORDER_ADDED'], ['PROJECT_TEAM_CHANGED'], ['WORK_ITEM_NEW', 'CLIENT_ISSUE'], ['WORK_ITEM_NEW', 'ASK_FEEDBACK']] as const) {
      const { delivery } = await audience(type, kind);
      expect(delivery.get(mona.id), `${type} ${kind ?? ''}`).toBe('normal');
    }
  });
  it('an ordinary message or update stays with the team', async () => {
    for (const kind of ['WORK_UPDATE', 'CLIENT_MESSAGE']) {
      const { delivery, quiet } = await audience('WORK_ITEM_NEW', kind);
      expect(delivery.has(mona.id)).toBe(false);
      expect(quiet).toContain(mona.id);
    }
  });
});
