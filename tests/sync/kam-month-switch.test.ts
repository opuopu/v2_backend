import { randomUUID } from 'crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// The month switch: the new tab is a copy of the last one without Delivered and Cancelled rows. A project whose order
// the sync finds in the current tab moves to it and keeps showing; last month's Delivered project stays, unshown.

vi.mock('../../src/lib/prisma', async () => ({
  prisma: (await import('../helpers/db')).createTestPrisma(),
}));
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
vi.mock('../../src/modules/Notification/notification.fanout', async (orig) => ({ ...(await orig<object>()), queueFanout: async () => undefined }));
vi.mock('../../src/modules/Conversation/projectGroup', () => ({ syncProjectGroupSafely: async () => undefined }));
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async () => undefined }));

import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';
import { listBaseWhere } from '../../src/modules/Project/project.service';
import { runStatusSync } from '../../src/modules/Sync/kam.status';
import { autoImportNew } from '../../src/modules/Work/work.kamImport';

const tag = randomUUID().slice(0, 8);
const TAG = tag.toUpperCase();
const profile = `ms_${tag}_alpha`;
const TEAM = `MS Team ${tag}`;
const LINE = `Website Development ${tag}`;
const WIP_CLIENT = `MS${tag}-open`;
const DONE_CLIENT = `MS${tag}-done`;
const WIP_ORDER = `FO${TAG}1`;
const DONE_ORDER = `FO${TAG}2`;
const units: string[] = [];
const sources: string[] = [];
let wasCurrent: string[] = [];
let userId = '';

const HEADER = ['Order Number', 'Delivered By', 'Order status', 'Incoming Date', 'Profile Name', 'Client User ID', 'Total Project Value', 'Delivered Amount', 'Deli_Last_Time', 'Instruction Sheet', 'Category'];
const row = (order: string, client: string, status: string, deadline: string) => [order, TEAM, status, '20/12/2026', profile, client, '$500', '$100', deadline, `https://docs.example/${order}`, LINE];

/** One run of the KAM sync as runKamSync does it (status step, then new orders from the same read), without the log row. */
const runSync = async (tab: string[][]) => {
  const out = await runStatusSync({ readTab: async () => tab }, { trigger: 'SCHEDULE', defer: true });
  if (out.status !== 'done' || !out.pending) throw new Error(`sync ${out.status}`);
  return autoImportNew(new Date(), out.pending.tab);
};

/** As the Super Admin's "register month" does: only the new tab is current. */
const makeCurrent = async (month: Date, tabName: string) => {
  await prisma.sheetSource.updateMany({ where: { isCurrent: true }, data: { isCurrent: false } });
  const id = (await prisma.sheetSource.create({ data: { month, spreadsheetId: 'x', tabName, isCurrent: true, createdById: userId }, select: { id: true } })).id;
  sources.push(id);
  return id;
};

const projectOf = (client: string) =>
  prisma.project.findFirst({ where: { clientUserId: client }, select: { id: true, sourceId: true, sheetRow: true, status: true, notInSheetAt: true } });
const listed = async (ids: string[]) =>
  (await prisma.project.findMany({ where: { AND: [listBaseWhere(), { id: { in: ids } }] }, select: { id: true } })).map((p) => p.id);

beforeAll(async () => {
  wasCurrent = (await prisma.sheetSource.findMany({ where: { isCurrent: true }, select: { id: true } })).map((s) => s.id);
  userId = (await prisma.user.create({ data: { employeeId: `MS-${tag}`, fullName: 'Farhana Akter', email: `ms-${tag}@example.test`, accountStatus: 'ACTIVE' }, select: { id: true } })).id;
  let ops = (await prisma.orgUnit.findFirst({ where: { departmentKind: 'OPERATION', type: 'DEPARTMENT' }, select: { id: true } }))?.id;
  if (!ops) {
    ops = (await prisma.orgUnit.create({ data: { name: `OPERATION ${tag}`, type: 'DEPARTMENT', departmentKind: 'OPERATION' }, select: { id: true } })).id;
    units.push(ops);
  }
  const line = (await prisma.orgUnit.create({ data: { name: LINE, type: 'SERVICE_LINE', parentId: ops }, select: { id: true } })).id;
  const team = (await prisma.orgUnit.create({ data: { name: TEAM, type: 'TEAM', parentId: line }, select: { id: true } })).id;
  units.push(line, team);
  await prisma.profile.create({ data: { name: profile } });
  invalidateOrgTree();
});

afterAll(async () => {
  try {
    const ids = (await prisma.project.findMany({ where: { clientUserId: { startsWith: `MS${tag}-` } }, select: { id: true } })).map((p) => p.id);
    const orderIds = (await prisma.order.findMany({ where: { projectId: { in: ids } }, select: { id: true } })).map((o) => o.id);
    await prisma.notification.deleteMany({ where: { projectId: { in: ids } } });
    await prisma.auditLog.deleteMany({ where: { entityId: { in: [...ids, ...orderIds] } } });
    await prisma.projectFollower.deleteMany({ where: { projectId: { in: ids } } });
    await prisma.workItem.deleteMany({ where: { projectId: { in: ids } } });
    await prisma.workEvent.deleteMany({ where: { projectId: { in: ids } } });
    await prisma.project.updateMany({ where: { id: { in: ids } }, data: { currentOrderId: null } });
    await prisma.order.deleteMany({ where: { projectId: { in: ids } } });
    await prisma.project.deleteMany({ where: { id: { in: ids } } });
    await prisma.sheetSource.deleteMany({ where: { id: { in: sources } } });
    await prisma.profile.deleteMany({ where: { name: profile } });
    for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
    await prisma.user.deleteMany({ where: { id: userId } });
  } finally {
    // The dev database's own current tab is current again.
    await prisma.sheetSource.updateMany({ where: { isCurrent: true, id: { notIn: wasCurrent } }, data: { isCurrent: false } });
    if (wasCurrent.length) await prisma.sheetSource.updateMany({ where: { id: { in: wasCurrent } }, data: { isCurrent: true } });
    invalidateOrgTree();
    await prisma.$disconnect();
  }
});

describe('the month switch', () => {
  it('moves open projects to the new tab and leaves last month’s Delivered project where it was', async () => {
    const year = 2300 + Math.floor(Math.random() * 600);
    const december = await makeCurrent(new Date(Date.UTC(year, 11, 1)), `December ${tag}`);
    const first = await runSync([HEADER, row(WIP_ORDER, WIP_CLIENT, 'WIP', '30/12/2026 18:00'), row(DONE_ORDER, DONE_CLIENT, 'Delivered', '28/12/2026 18:00')]);
    expect(first).toMatchObject({ status: 'done', created: 2 });
    const open = await projectOf(WIP_CLIENT);
    const done = await projectOf(DONE_CLIENT);
    if (!open || !done) throw new Error('projects not made');
    expect([open.sourceId, done.sourceId]).toEqual([december, december]);
    expect(await listed([open.id, done.id])).toEqual(expect.arrayContaining([open.id, done.id]));
    const ordersBefore = await prisma.order.findMany({ where: { projectId: { in: [open.id, done.id] } }, select: { id: true } });

    // January: a copy without the Delivered row; the open order sits lower and its status moved on.
    const january = await makeCurrent(new Date(Date.UTC(year + 1, 0, 1)), `January ${tag}`);
    const janTab = [HEADER, Array(HEADER.length).fill(''), row(WIP_ORDER, WIP_CLIENT, 'Revision', '25/01/2027 18:00')];
    expect(await runSync(janTab)).toMatchObject({ status: 'done', created: 0, joined: 0 });

    const moved = await projectOf(WIP_CLIENT);
    expect(moved).toMatchObject({ id: open.id, sourceId: january, sheetRow: 3, status: 'REVISION', notInSheetAt: null });
    const order = await prisma.order.findFirstOrThrow({ where: { projectId: open.id }, select: { orderKey: true, orderNumber: true, kamStatus: true, sourceId: true, sheetRow: true, deadlineAt: true } });
    expect(order).toMatchObject({ orderKey: WIP_ORDER, orderNumber: WIP_ORDER, kamStatus: 'REVISION', sourceId: january, sheetRow: 3 });
    expect(order.deadlineAt?.toISOString()).toBe('2027-01-25T12:00:00.000Z');

    // Last month's Delivered project is kept as it was and is not listed.
    expect(await projectOf(DONE_CLIENT)).toMatchObject({ id: done.id, sourceId: december, status: 'DELIVERED' });
    expect(await listed([open.id, done.id])).toEqual([open.id]);

    // Nothing was made twice or renamed, and a second run changes nothing.
    expect(await runSync(janTab)).toMatchObject({ status: 'done', created: 0, joined: 0 });
    const ordersAfter = await prisma.order.findMany({ where: { project: { clientUserId: { startsWith: `MS${tag}-` } } }, select: { id: true } });
    expect(ordersAfter.map((o) => o.id).sort()).toEqual(ordersBefore.map((o) => o.id).sort());
    expect(await prisma.project.count({ where: { clientUserId: { startsWith: `MS${tag}-` } } })).toBe(2);
    expect(await prisma.syncIssue.count({ where: { sourceId: { in: [december, january] }, resolvedAt: null, reason: 'DUPLICATE_ORDER_NUMBER' } })).toBe(0);
  });
});
