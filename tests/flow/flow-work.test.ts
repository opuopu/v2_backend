import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// ADR 0102 (T-382): the checklist (who confirms and edits, double confirm, dates, stage), required files (who adds,
// links, uploads, download, the Delivery refusal), restricted words on Draft and Delivery, project types and the
// restricted words setting.

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => ({ personalChannel: (id: string) => `personal:${id}`, broadcast: async () => undefined, broadcastStrict: async () => undefined, onlineUsers: async () => [], disconnect: async () => undefined }));
vi.mock('../../src/lib/storage', () => ({
  UPLOAD_URL_TTL_SECONDS: 300,
  DOWNLOAD_URL_TTL_SECONDS: 120,
  presignUpload: async (key: string) => `https://s3.test/put/${key}`,
  presignDownload: async (key: string) => `https://s3.test/get/${key}`,
  headObject: async () => ({ size: 1000, contentType: 'image/png' }),
  copyObject: async () => undefined,
  putObject: async () => undefined,
}));
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async (n: string, d: unknown) => (await import('../helpers/fanoutInline')).enqueueInline(n, d) }));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';
import { features } from '../../src/config/features';
import { buildKey } from '../../src/modules/File/file.service';
import { RESTRICTED_WORDS_KEY } from '../../src/modules/Flow/flow.words';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({
    data: { employeeId: `FW-${tag}-${name}`, fullName: name, email: `fw-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE', ...over },
    select: { id: true },
  });

let rakib: U, sumi: U, imran: U, manager: U, otherHead: U, lina: U, admin: U, viewer: U;
const units: string[] = [];
let sourceId = '';
let crafters = '';
let harbor = '';
let profile = '';
let order = '';
let typeId = '';
const typeName = `FW type ${tag}`;
const matchWord = `fw${tag}`;
let savedWords: { value: unknown; updatedById: string | null } | null = null;

const DAY = 24 * 3600_000;
const dhakaDay = (d: Date) => new Date(d.getTime() + 6 * 3600_000).toISOString().slice(0, 10);
const due = new Date(Date.now() + 10 * DAY);

const dept = async (kind: 'SALES' | 'OPERATION') => {
  const found = await prisma.orgUnit.findFirst({ where: { departmentKind: kind, type: 'DEPARTMENT' }, select: { id: true } });
  if (found) return found.id;
  const created = await prisma.orgUnit.create({ data: { name: `${kind} ${tag}`, type: 'DEPARTMENT', departmentKind: kind }, select: { id: true } });
  units.push(created.id);
  return created.id;
};
const unit = async (name: string, type: 'SERVICE_LINE' | 'TEAM', parentId: string) => {
  const id = (await prisma.orgUnit.create({ data: { name: `${name} ${tag}`, type, parentId }, select: { id: true } })).id;
  units.push(id);
  return id;
};

beforeAll(async () => {
  [rakib, sumi, imran, manager, otherHead, lina, admin, viewer] = await Promise.all([
    mk('Rakib'), mk('Sumi'), mk('Imran'), mk('Manager'), mk('Otherhead'), mk('Lina'),
    mk('Admin', { systemRole: 'SUPER_ADMIN' }), mk('Viewer', { systemRole: 'VIEWER' }),
  ]);
  const opsLine = await unit('Ops line', 'SERVICE_LINE', await dept('OPERATION'));
  crafters = await unit('Code Crafters', 'TEAM', opsLine);
  const otherLine = await unit('Other line', 'SERVICE_LINE', await dept('OPERATION'));
  const otherOps = await unit('Other ops', 'TEAM', otherLine);
  const teamA = await unit('Sales Team A', 'TEAM', await unit('Sales line', 'SERVICE_LINE', await dept('SALES')));
  await prisma.membership.createMany({
    data: [
      { userId: rakib.id, unitId: crafters },
      { userId: sumi.id, unitId: crafters },
      { userId: imran.id, unitId: crafters, position: 'HEAD' },
      { userId: manager.id, unitId: opsLine, position: 'HEAD' },
      { userId: otherHead.id, unitId: otherOps, position: 'HEAD' },
      { userId: lina.id, unitId: teamA, position: 'HEAD' },
    ],
  });
  invalidateOrgTree();
  typeId = (
    await prisma.projectType.create({
      data: { name: typeName, matchWords: [matchWord], tasks: [{ part: 'Plan', task: 'First task' }, { part: 'Build', task: 'Second task' }, { part: 'Final check', task: 'Third task' }], requiredFiles: ['Source code', 'Report'] },
      select: { id: true },
    })
  ).id;
  const profileName = `fw_${tag}_a`;
  profile = (await prisma.profile.create({ data: { name: profileName, salesTeamId: teamA }, select: { id: true } })).id;
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `fw ${tag}`, createdById: admin.id },
      select: { id: true },
    })
  ).id;
  harbor = (
    await prisma.project.create({
      data: {
        orderNumber: `FW-${tag}-harbor`, sourceId, rowHash: 'h', profileName, profileId: profile, clientUserId: `Harbor ${tag}`, name: `Harbor ${tag}`, category: `${matchWord} build`,
        deliveredBy: 'x', teamId: crafters, serviceLineId: opsLine, status: 'WIP', orderDate: new Date('2026-11-01'), lastSyncedAt: new Date(),
      },
      select: { id: true },
    })
  ).id;
  order = (await prisma.order.create({ data: { projectId: harbor, orderKey: `FW-${tag}-1`, orderNumber: `FW-${tag}-1`, kamStatus: 'WIP', deadlineAt: due }, select: { id: true } })).id;
  await prisma.project.update({ where: { id: harbor }, data: { currentOrderId: order } });
  // The saved word list is put aside for the run, so the tests read the default list, and put back after.
  savedWords = await prisma.appSetting.findUnique({ where: { key: RESTRICTED_WORDS_KEY }, select: { value: true, updatedById: true } });
  await prisma.appSetting.deleteMany({ where: { key: RESTRICTED_WORDS_KEY } });
});

afterAll(async () => {
  await prisma.appSetting.deleteMany({ where: { key: RESTRICTED_WORDS_KEY } });
  if (savedWords) await prisma.appSetting.create({ data: { key: RESTRICTED_WORDS_KEY, value: savedWords.value as never, updatedById: savedWords.updatedById } });
  const userIds = (await prisma.user.findMany({ where: { employeeId: { startsWith: `FW-${tag}-` } }, select: { id: true } })).map((u) => u.id);
  const ticketIds = (await prisma.ticket.findMany({ where: { projectId: harbor }, select: { id: true } })).map((t) => t.id);
  const typeIds = (await prisma.projectType.findMany({ where: { name: { contains: tag } }, select: { id: true } })).map((t) => t.id);
  await prisma.auditLog.deleteMany({ where: { OR: [{ entityId: { in: [...ticketIds, ...typeIds, order] } }, { actorId: { in: userIds } }] } });
  await prisma.ticket.deleteMany({ where: { projectId: harbor } });
  await prisma.notification.deleteMany({ where: { recipientId: { in: userIds } } });
  await prisma.project.updateMany({ where: { id: harbor }, data: { currentOrderId: null } });
  await prisma.threadTurn.deleteMany({ where: { projectId: harbor } });
  await prisma.workEvent.deleteMany({ where: { projectId: harbor } });
  await prisma.workItem.deleteMany({ where: { projectId: harbor } });
  await prisma.workProjectRead.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.order.deleteMany({ where: { projectId: harbor } });
  await prisma.project.deleteMany({ where: { id: harbor } });
  await prisma.projectType.deleteMany({ where: { id: { in: typeIds } } });
  await prisma.profile.deleteMany({ where: { id: profile } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  await prisma.membership.deleteMany({ where: { userId: { in: userIds } } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

beforeEach(async () => {
  await prisma.ticket.updateMany({ where: { projectId: harbor, status: 'OPEN' }, data: { status: 'CLOSED', closedAt: new Date() } });
  await prisma.orderTask.deleteMany({ where: { orderId: order } });
  await prisma.orderFile.deleteMany({ where: { orderId: order } });
  await prisma.order.update({ where: { id: order }, data: { opsStage: 'TODO', stageBeforeWaiting: null, kamStatus: 'WIP', assigneeId: rakib.id, checklistConfirmedAt: null, checklistConfirmedById: null, projectTypeId: null, deadlineAt: due } });
  await prisma.threadTurn.deleteMany({ where: { projectId: harbor } });
  await prisma.workEvent.deleteMany({ where: { projectId: harbor } });
  await prisma.workItem.deleteMany({ where: { projectId: harbor } });
  features.dailyLog = true;
});

const api = (path: string) => `/api/v1/flow${path}`;
const get = (as: U, path: string) => request(app).get(api(path)).set(auth(as.id));
const send = (method: 'post' | 'put' | 'patch' | 'delete', as: U, path: string, body: object = {}) => request(app)[method](api(path)).set(auth(as.id)).send(body);
const stage = async () => (await prisma.order.findUniqueOrThrow({ where: { id: order } })).opsStage;
const lines = async (type: string) => (await prisma.workEvent.findMany({ where: { projectId: harbor, type: type as never }, orderBy: { id: 'asc' } })).map((e) => (e.meta as { line?: string }).line);
const rows = [
  { part: 'Plan', task: 'Read the brief', dueDate: dhakaDay(new Date()) },
  { part: 'Build', task: 'Make the pages', dueDate: null },
];
const confirm = (as: U, tasks: object[] = rows) => send('post', as, `/orders/${order}/checklist/confirm`, { tasks });
const item = (as: U, body: string, updateType: 'UPDATE' | 'DRAFT' | 'DELIVERY') => request(app).post(`/api/v1/work/projects/${harbor}/items`).set(auth(as.id)).send({ kind: 'WORK_UPDATE', body, updateType, orderId: order });
const addBothFiles = async () => {
  for (const label of ['Source code', 'Report']) expect((await send('put', rakib, `/orders/${order}/files`, { label, url: 'https://example.com/file' })).status).toBe(200);
};

describe('checklist · read', () => {
  it('names the matched project type and suggests no tasks (ADR 0108)', async () => {
    const res = await get(rakib, `/orders/${order}/checklist`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const c = res.body.data;
    expect(c).toMatchObject({ confirmedAt: null, confirmedBy: null, projectType: { id: typeId, name: typeName }, tasks: [], canConfirm: true, canEdit: false });
    expect(c.suggested).toBeUndefined();
  });

  it('says who may confirm; anyone who may open the project reads it, nobody else', async () => {
    for (const [who, can] of [[rakib, true], [imran, true], [manager, true], [admin, true], [lina, false], [viewer, false]] as [U, boolean][]) {
      const res = await get(who, `/orders/${order}/checklist`);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.data.canConfirm).toBe(can);
    }
    expect((await get(otherHead, `/orders/${order}/checklist`)).status).toBe(404);
    expect((await get(rakib, `/orders/${randomUUID()}/checklist`)).status).toBe(404);
  });

  it('the chosen type wins over the match', async () => {
    const common = await prisma.projectType.findFirst({ where: { isCommon: true, isActive: true }, select: { id: true, name: true } });
    if (!common) return;
    await prisma.order.update({ where: { id: order }, data: { projectTypeId: common.id } });
    expect((await get(rakib, `/orders/${order}/checklist`)).body.data.projectType).toEqual(common);
  });
});

describe('checklist · confirm', () => {
  it('is refused for another member, Sales, a Viewer and another team', async () => {
    for (const who of [sumi, otherHead]) expect([403, 404]).toContain((await confirm(who)).status);
    expect((await confirm(lina)).status).toBe(403);
    expect((await confirm(viewer)).status).toBe(403);
    expect(await prisma.orderTask.count({ where: { orderId: order } })).toBe(0);
    expect(await stage()).toBe('TODO');
  });

  it('refuses an empty list, more than 50 rows and a date after the due date', async () => {
    expect((await confirm(rakib, [])).status).toBe(422);
    expect((await confirm(rakib, Array.from({ length: 51 }, (_, i) => ({ part: 'P', task: `Task ${i}`, dueDate: null })))).status).toBe(422);
    const late = await confirm(rakib, [{ part: 'P', task: 'Late task', dueDate: dhakaDay(new Date(due.getTime() + 2 * DAY)) }]);
    expect(late.status).toBe(422);
    expect(late.body.message).toContain(dhakaDay(due));
    expect(await prisma.orderTask.count({ where: { orderId: order } })).toBe(0);
  });

  it('an overdue order takes dates ahead of today, on the checklist and on a task added later', async () => {
    await prisma.order.update({ where: { id: order }, data: { deadlineAt: new Date(Date.now() - 3 * DAY) } });
    const ahead = dhakaDay(new Date(Date.now() + 2 * DAY));
    expect((await confirm(rakib, [{ part: 'P', task: 'Real date', dueDate: ahead }])).status).toBe(200);
    expect((await request(app).post(`/api/v1/flow/orders/${order}/tasks`).set(auth(rakib.id)).send({ part: 'P', task: 'Another', dueDate: ahead })).status).toBe(200);
    expect((await prisma.orderTask.findMany({ where: { orderId: order }, select: { dueDate: true } })).map((t) => t.dueDate?.toISOString().slice(0, 10))).toEqual([ahead, ahead]);
  });

  it('the assignee confirms: rows stored, work starts, the line is in the history; a second confirm is refused', async () => {
    const res = await confirm(rakib);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data).toMatchObject({ confirmedBy: 'Rakib', canConfirm: false, canEdit: true });
    expect(res.body.data.tasks.map((t: { part: string; task: string; dueDate: string | null; doneAt: null }) => [t.part, t.task, t.dueDate, t.doneAt])).toEqual(rows.map((r) => [r.part, r.task, r.dueDate, null]));
    expect(await stage()).toBe('IN_PROGRESS');
    expect(await lines('CHECKLIST_CONFIRMED')).toEqual(['Rakib confirmed the checklist']);
    expect(await lines('STAGE_CHANGED')).toHaveLength(1);
    const seen = await request(app).get(`/api/v1/work/projects/${harbor}/log`).set(auth(lina.id));
    expect(JSON.stringify(seen.body)).toContain('Rakib confirmed the checklist');
    const again = await confirm(rakib);
    expect(again.status).toBe(409);
    expect(await prisma.orderTask.count({ where: { orderId: order } })).toBe(rows.length);
  });

  it('two confirms at once: one wins, the rows are stored once', async () => {
    const [a, b] = await Promise.all([confirm(rakib), confirm(imran)]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(await prisma.orderTask.count({ where: { orderId: order } })).toBe(rows.length);
    expect(await lines('CHECKLIST_CONFIRMED')).toHaveLength(1);
  });

  it('the Lead, the Manager and a Super Admin may confirm', async () => {
    for (const who of [imran, manager, admin]) {
      await prisma.orderTask.deleteMany({ where: { orderId: order } });
      await prisma.order.update({ where: { id: order }, data: { opsStage: 'TODO', checklistConfirmedAt: null, checklistConfirmedById: null } });
      const res = await confirm(who);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    }
  });

  it('an order already past To do confirms later and keeps its stage', async () => {
    await prisma.order.update({ where: { id: order }, data: { opsStage: 'QC_FAILED' } });
    expect((await confirm(rakib)).status).toBe(200);
    expect(await stage()).toBe('QC_FAILED');
    expect(await lines('STAGE_CHANGED')).toHaveLength(0);
  });

  it('is refused with nobody assigned, and on a closed order', async () => {
    await prisma.order.update({ where: { id: order }, data: { assigneeId: null } });
    expect((await confirm(imran)).status).toBe(409);
    await prisma.order.update({ where: { id: order }, data: { assigneeId: rakib.id, opsStage: 'DELIVERED' } });
    expect((await confirm(imran)).status).toBe(409);
    expect(await prisma.orderTask.count({ where: { orderId: order } })).toBe(0);
  });
});

describe('checklist · tasks', () => {
  const tasks = async () => prisma.orderTask.findMany({ where: { orderId: order }, orderBy: { position: 'asc' } });

  it("ADR 0134: a project helper manages the task list like the assignee: confirm, add, finish and remove anyone's tasks", async () => {
    expect((await get(sumi, `/orders/${order}/checklist`)).body.data?.canConfirm ?? false).toBe(false);
    await prisma.projectHelper.create({ data: { projectId: harbor, userId: sumi.id, addedById: imran.id } });
    try {
      expect((await get(sumi, `/orders/${order}/checklist`)).body.data).toMatchObject({ canConfirm: true });
      const ok = await confirm(sumi);
      expect(ok.status, JSON.stringify(ok.body)).toBe(200);
      expect(ok.body.data.canEdit).toBe(true);
      const added = await send('post', sumi, `/orders/${order}/checklist/tasks`, { part: 'Extra', task: 'Helper task', dueDate: null });
      expect(added.status, JSON.stringify(added.body)).toBe(200);
      const theirs = added.body.data.tasks[0].id as string;
      expect((await send('post', sumi, `/orders/${order}/checklist/tasks/${theirs}/done`, { done: true })).status).toBe(200);
      expect((await send('delete', sumi, `/orders/${order}/checklist/tasks/${theirs}`)).status).toBe(200);
      // Only the task list: files stay with the assignee and the Lead.
      expect([403, 404]).toContain((await send('put', sumi, `/orders/${order}/files`, { label: 'Report', url: 'https://example.com/r' })).status);
    } finally {
      await prisma.projectHelper.deleteMany({ where: { projectId: harbor, userId: sumi.id } });
    }
    expect((await send('post', sumi, `/orders/${order}/checklist/tasks`, { part: 'P', task: 'After removal', dueDate: null })).status).not.toBe(200);
  });

  it('ADR 0135: a task can be long and keeps its line breaks; only past 10,000 characters is it refused', async () => {
    await confirm(rakib);
    const long = `Build the contact page.\n\nDetails: ${'a form with name, email, phone and message, '.repeat(20)}`;
    const ok = await send('post', rakib, `/orders/${order}/checklist/tasks`, { part: 'Pages', task: long, dueDate: null });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const saved = ok.body.data.tasks.at(-1).task as string;
    expect(saved.length).toBeGreaterThan(800);
    expect(saved.startsWith('Build the contact page.\n\nDetails:')).toBe(true);
    expect([400, 422]).toContain((await send('post', rakib, `/orders/${order}/checklist/tasks`, { part: 'Pages', task: 'x'.repeat(10_001), dueDate: null })).status);
  });

  it('nothing is added before the checklist is confirmed', async () => {
    expect((await send('post', rakib, `/orders/${order}/checklist/tasks`, { part: 'P', task: 'Early task', dueDate: null })).status).toBe(409);
  });

  it('the assignee and the Lead add, finish, reopen and remove, with history lines', async () => {
    await confirm(rakib);
    const added = await send('post', imran, `/orders/${order}/checklist/tasks`, { part: 'Extra', task: 'Check the footer', dueDate: dhakaDay(due) });
    expect(added.status, JSON.stringify(added.body)).toBe(200);
    expect(added.body.data.tasks).toHaveLength(3);
    const id = added.body.data.tasks[2].id as string;
    const done = await send('post', rakib, `/orders/${order}/checklist/tasks/${id}/done`, { done: true });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.data.tasks[2]).toMatchObject({ doneBy: 'Rakib' });
    expect(done.body.data.tasks[2].doneAt).toBeTruthy();
    // Asking again changes nothing and writes no second line.
    expect((await send('post', rakib, `/orders/${order}/tasks/${id}/done`, { done: true })).status).toBe(200);
    expect(await lines('TASK_DONE')).toEqual(['Rakib finished "Check the footer"']);
    const undone = await send('post', imran, `/orders/${order}/checklist/tasks/${id}/done`, { done: false });
    expect(undone.body.data.tasks[2]).toMatchObject({ doneAt: null, doneBy: null });
    expect(await lines('TASK_UNDONE')).toEqual(['Imran reopened "Check the footer"']);
    const removed = await send('delete', rakib, `/orders/${order}/checklist/tasks/${id}`);
    expect(removed.status).toBe(200);
    expect(removed.body.data.tasks).toHaveLength(2);
    expect((await send('delete', rakib, `/orders/${order}/checklist/tasks/${id}`)).status).toBe(404);
  });

  it('refuses another member, Sales and a Viewer, a date after the due date, and row 51', async () => {
    await confirm(rakib);
    const [first] = await tasks();
    for (const who of [sumi, lina, viewer]) {
      expect([403, 404]).toContain((await send('post', who, `/orders/${order}/checklist/tasks`, { part: 'P', task: 'Not mine', dueDate: null })).status);
      expect([403, 404]).toContain((await send('post', who, `/orders/${order}/checklist/tasks/${first.id}/done`, { done: true })).status);
      expect([403, 404]).toContain((await send('delete', who, `/orders/${order}/checklist/tasks/${first.id}`)).status);
    }
    expect((await send('post', lina, `/orders/${order}/checklist/tasks/${first.id}/done`, { done: true })).status).toBe(403);
    expect(await tasks()).toHaveLength(2);
    expect((await tasks())[0].doneAt).toBeNull();
    expect((await send('post', rakib, `/orders/${order}/checklist/tasks`, { part: 'P', task: 'Late', dueDate: dhakaDay(new Date(due.getTime() + 2 * DAY)) })).status).toBe(422);
    await prisma.orderTask.createMany({ data: Array.from({ length: 48 }, (_, i) => ({ orderId: order, part: 'Bulk', task: `Row ${i}`, position: 10 + i })) });
    expect((await send('post', rakib, `/orders/${order}/checklist/tasks`, { part: 'P', task: 'Row 51', dueDate: null })).status).toBe(422);
  });

  it('refuses every change on a closed order', async () => {
    await confirm(rakib);
    const [first] = await tasks();
    await prisma.order.update({ where: { id: order }, data: { opsStage: 'DELIVERED' } });
    expect((await send('post', imran, `/orders/${order}/checklist/tasks`, { part: 'P', task: 'After close', dueDate: null })).status).toBe(409);
    expect((await send('post', imran, `/orders/${order}/checklist/tasks/${first.id}/done`, { done: true })).status).toBe(409);
    expect((await send('delete', imran, `/orders/${order}/checklist/tasks/${first.id}`)).status).toBe(409);
    expect((await get(imran, `/orders/${order}/checklist`)).body.data).toMatchObject({ canConfirm: false, canEdit: false });
  });
});

describe('order files (ADR 0132: optional, titled by the member)', () => {
  const put = (as: U, body: object) => send('put', as, `/orders/${order}/files`, body);
  const download = (as: U, key: string) => request(app).get('/api/v1/files/download-url').query({ key }).set(auth(as.id));

  it('lists only the files added, nothing asked for by the project type', async () => {
    const res = await get(rakib, `/orders/${order}/files`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data).toEqual({ files: [], missing: 0, canAdd: true });
    expect((await get(lina, `/orders/${order}/files`)).body.data).toMatchObject({ missing: 0, canAdd: false });
    expect((await get(viewer, `/orders/${order}/files`)).body.data.canAdd).toBe(false);
    expect((await get(otherHead, `/orders/${order}/files`)).status).toBe(404);
  });

  it('the assignee adds a link under any title; only http and https; a title already there is refused', async () => {
    const ok = await put(rakib, { label: 'Source code', url: 'https://github.com/acme/site' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.data.missing).toBe(0);
    expect(ok.body.data.files[0].file).toMatchObject({ url: 'https://github.com/acme/site', key: null, addedBy: 'Rakib' });
    expect(await lines('ORDER_FILE_ADDED')).toEqual(['Rakib added the file "Source code"']);
    for (const url of ['javascript:alert(1)', 'ftp://example.com/a.zip', 'example.com/a', 'data:text/html,hi', 'file:///etc/passwd']) {
      expect((await put(rakib, { label: 'Report', url })).status, url).toBe(400);
    }
    const other = await put(rakib, { label: 'Design files', url: 'https://example.com/figma' });
    expect(other.status, JSON.stringify(other.body)).toBe(200);
    expect(other.body.data.files.map((f: { label: string }) => f.label)).toEqual(['Source code', 'Design files']);
    // The same title again (any case) is refused, and the first file stays.
    expect((await put(imran, { label: 'source code', url: 'http://example.com/v2' })).status).toBe(409);
    expect((await put(rakib, { label: '   ', url: 'https://example.com' })).status).toBe(400);
    expect(await prisma.orderFile.count({ where: { orderId: order } })).toBe(2);
  });

  it('is refused for another member, Sales, a Viewer, another team, and on a closed order', async () => {
    for (const who of [sumi, otherHead]) expect([403, 404]).toContain((await put(who, { label: 'Report', url: 'https://example.com/r' })).status);
    expect((await put(lina, { label: 'Report', url: 'https://example.com/r' })).status).toBe(403);
    expect((await put(viewer, { label: 'Report', url: 'https://example.com/r' })).status).toBe(403);
    await prisma.order.update({ where: { id: order }, data: { opsStage: 'DONE' } });
    expect((await put(imran, { label: 'Report', url: 'https://example.com/r' })).status).toBe(409);
    expect(await prisma.orderFile.count({ where: { orderId: order } })).toBe(0);
  });

  it("an upload must be the caller's own ORDER_FILE key; whoever may open the project downloads it", async () => {
    const file = { name: 'report.pdf', contentType: 'application/pdf', size: 2000 };
    expect((await put(rakib, { label: 'Report', key: buildKey('ORDER_FILE', imran.id, 'report.pdf'), ...file })).status).toBe(400);
    expect((await put(rakib, { label: 'Report', key: buildKey('WORK_ATTACHMENT', rakib.id, 'report.pdf'), ...file })).status).toBe(400);
    expect((await put(rakib, { label: 'Report', key: buildKey('ORDER_FILE', rakib.id, 'run.exe'), ...file, contentType: 'application/x-msdownload' })).status).toBe(400);
    const key = buildKey('ORDER_FILE', rakib.id, 'report.pdf');
    // Before it is saved on the order only the uploader opens it.
    expect((await download(imran, key)).status).toBe(403);
    const ok = await put(rakib, { label: 'Report', key, ...file });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.data.files[0].file).toMatchObject({ key, name: 'report.pdf', url: null });
    for (const who of [rakib, imran, manager, lina, admin]) expect((await download(who, key)).status, who.id).toBe(200);
    expect((await download(otherHead, key)).status).toBe(404);
    // The same upload cannot be given to another title.
    expect((await put(rakib, { label: 'Source code', key, ...file })).status).toBe(400);
  });

  it('the same people remove a file', async () => {
    const added = await put(rakib, { label: 'Report', url: 'https://example.com/r' });
    const id = added.body.data.files[0].file.id as string;
    expect([403, 404]).toContain((await send('delete', sumi, `/orders/${order}/files/${id}`)).status);
    expect((await send('delete', lina, `/orders/${order}/files/${id}`)).status).toBe(403);
    const gone = await send('delete', imran, `/orders/${order}/files/${id}`);
    expect(gone.status).toBe(200);
    expect(gone.body.data.files).toEqual([]);
    expect((await send('delete', imran, `/orders/${order}/files/${id}`)).status).toBe(404);
  });
});

describe('QC only for a Delivery, and required files', () => {
  beforeEach(async () => {
    await prisma.order.update({ where: { id: order }, data: { opsStage: 'IN_PROGRESS' } });
  });

  it("ADR 0132: files are optional, a member's Delivery goes without them", async () => {
    const res = await item(rakib, 'Final delivery is ready, files are in the message', 'DELIVERY');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.held).toBe(true);
    expect(await stage()).toBe('QC');
  });

  it('ADR 0132: Submit for QC goes without the files', async () => {
    const submit = await request(app).post(`/api/v1/work/orders/${order}/submit-qc`).set(auth(rakib.id)).send({});
    expect(submit.status, JSON.stringify(submit.body)).toBe(200);
  });

  it("with every file added a member's Delivery is held for QC", async () => {
    await addBothFiles();
    const res = await item(rakib, 'Final delivery is ready', 'DELIVERY');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.held).toBe(true);
    expect(await prisma.workItem.findUniqueOrThrow({ where: { id: res.body.data.itemId } })).toMatchObject({ qcState: 'PENDING', status: null });
    expect(await stage()).toBe('QC');
  });

  it("a member's Draft is not held and needs no files", async () => {
    const res = await item(rakib, 'First draft of the homepage', 'DRAFT');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.held).toBe(false);
    expect(await prisma.workItem.findUniqueOrThrow({ where: { id: res.body.data.itemId } })).toMatchObject({ qcState: null, status: 'NEW' });
    expect(await stage()).toBe('IN_PROGRESS');
  });

  it('a Lead posts a Delivery without QC', async () => {
    const res = await item(imran, 'Delivery from the lead', 'DELIVERY');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.held).toBe(false);
  });
});

describe('restricted words on a Draft or Delivery', () => {
  beforeEach(async () => {
    await prisma.order.update({ where: { id: order }, data: { opsStage: 'IN_PROGRESS' } });
  });

  it('blocks a listed word, an email address and a phone number, and names them', async () => {
    const word = await item(rakib, 'Please message me on WhatsApp for the files', 'DRAFT');
    expect(word.status).toBe(422);
    expect(word.body.message).toContain('whatsapp');
    const phone = await item(rakib, 'Draft is ready, ring 01711123456 anytime', 'DRAFT');
    expect(phone.status).toBe(422);
    expect(phone.body.message).toContain('a phone number');
    await addBothFiles();
    const mail = await item(rakib, 'Delivery done, write to rakib@example.com or use paypal', 'DELIVERY');
    expect(mail.status).toBe(422);
    expect(mail.body.message).toContain('an email address');
    expect(mail.body.message).toContain('paypal');
    const lead = await item(imran, 'Draft from the lead, find me on Telegram', 'DRAFT');
    expect(lead.status).toBe(422);
    expect(await prisma.workItem.count({ where: { projectId: harbor } })).toBe(0);
  });

  it('lets order numbers, dates, prices and links through, and never checks a plain message', async () => {
    const ok = await item(rakib, `Draft for order FW-${tag}-1 and #1234567890123, due 2026-12-25, price $1,200.00, see https://example.com/p/01711123456`, 'DRAFT');
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const plain = await item(rakib, 'Sales team, the client asked about whatsapp integration', 'UPDATE');
    expect(plain.status, JSON.stringify(plain.body)).toBe(200);
  });

  it('checks an edit of a Draft too', async () => {
    const posted = await item(rakib, 'Homepage draft is ready', 'DRAFT');
    expect(posted.status, JSON.stringify(posted.body)).toBe(200);
    const edit = (body: string) => request(app).post(`/api/v1/work/items/${posted.body.data.itemId}/edit`).set(auth(rakib.id)).send({ body });
    const bad = await edit('Homepage draft is ready, skype me');
    expect(bad.status).toBe(422);
    expect(bad.body.message).toContain('skype');
    const good = await edit('Homepage draft is ready now');
    expect(good.status, JSON.stringify(good.body)).toBe(200);
  });
});

describe('restricted words setting', () => {
  it('anyone signed in reads it; only a Super Admin saves it', async () => {
    const first = await get(rakib, '/restricted-words');
    expect(first.status).toBe(200);
    expect(first.body.data.words).toContain('whatsapp');
    expect(first.body.data.words).toContain('pay directly');
    for (const who of [rakib, imran, manager, lina, viewer]) expect((await send('put', who, '/restricted-words', { words: ['x'] })).status).toBe(403);
    const saved = await send('put', admin, '/restricted-words', { words: [' Signal ', 'signal', 'Direct   Deal'] });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body.data.words).toEqual(['signal', 'direct deal']);
    expect((await get(lina, '/restricted-words')).body.data.words).toEqual(['signal', 'direct deal']);
    expect(await prisma.auditLog.count({ where: { entity: 'APP_SETTING', entityId: RESTRICTED_WORDS_KEY, actorId: admin.id } })).toBe(1);
    await prisma.order.update({ where: { id: order }, data: { opsStage: 'IN_PROGRESS' } });
    expect((await item(rakib, 'Draft ready, ping me on Signal', 'DRAFT')).status).toBe(422);
    expect((await item(rakib, 'Draft ready, whatsapp is in the footer', 'DRAFT')).status).toBe(200);
    await prisma.appSetting.deleteMany({ where: { key: RESTRICTED_WORDS_KEY } });
  });
});

describe('project types', () => {
  it('anyone signed in reads the list; only a Super Admin changes it, and it is audited', async () => {
    const list = await get(rakib, '/project-types');
    expect(list.status).toBe(200);
    expect(list.body.data.find((t: { id: string }) => t.id === typeId)).toEqual({
      id: typeId, name: typeName, matchWords: [matchWord], tasks: [{ part: 'Plan', task: 'First task' }, { part: 'Build', task: 'Second task' }, { part: 'Final check', task: 'Third task' }], requiredFiles: ['Source code', 'Report'], isCommon: false,
    });
    const body = { name: `FW new ${tag}`, matchWords: ['Landing Page'], tasks: [{ part: 'Build', task: 'One page' }], requiredFiles: ['Design file'] };
    for (const who of [rakib, imran, manager, lina, viewer]) {
      expect((await send('post', who, '/project-types', body)).status).toBe(403);
      expect((await send('patch', who, `/project-types/${typeId}`, { name: 'Hacked' })).status).toBe(403);
      expect((await send('delete', who, `/project-types/${typeId}`)).status).toBe(403);
    }
    const made = await send('post', admin, '/project-types', body);
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(made.body.data).toMatchObject({ name: body.name, matchWords: ['landing page'], requiredFiles: ['Design file'], isCommon: false });
    const id = made.body.data.id as string;
    expect((await send('post', admin, '/project-types', body)).status).toBe(409);
    const changed = await send('patch', admin, `/project-types/${id}`, { requiredFiles: ['Design file', 'Report'] });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    expect(changed.body.data.requiredFiles).toEqual(['Design file', 'Report']);
    expect((await send('patch', admin, `/project-types/${id}`, { name: typeName })).status).toBe(409);
    const off = await send('delete', admin, `/project-types/${id}`);
    expect(off.status).toBe(200);
    expect((await get(rakib, '/project-types')).body.data.some((t: { id: string }) => t.id === id)).toBe(false);
    expect((await send('delete', admin, `/project-types/${id}`)).status).toBe(404);
    expect((await prisma.auditLog.findMany({ where: { entityId: id }, orderBy: { id: 'asc' } })).map((a) => a.action)).toEqual(['CREATE', 'UPDATE', 'DELETE']);
  });

  it('the common list cannot be switched off', async () => {
    const common = await prisma.projectType.findFirst({ where: { isCommon: true, isActive: true }, select: { id: true } });
    if (!common) return;
    expect((await send('delete', admin, `/project-types/${common.id}`)).status).toBe(409);
  });
});
