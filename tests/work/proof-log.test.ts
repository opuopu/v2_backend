import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// ADR 0103: the Proof log lists each Sent to client with its proof, and each client issue with its files.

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
  enqueueWithData: async () => true,
}));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({
  Authorization: jwt.sign(
    { userId: id, sessionVersion: 0 },
    'test_access_secret',
  ),
});
const mk = (name: string, over: Record<string, unknown> = {}) =>
  prisma.user.create({
    data: {
      employeeId: `PL-${tag}-${name}`,
      fullName: `${name} ${tag}`,
      email: `pl-${tag}-${name.toLowerCase()}@example.test`,
      accountStatus: 'ACTIVE',
      ...over,
    },
    select: { id: true },
  });
const get = (as: { id: string }, query: string) =>
  request(app).get(`/api/v1/work/proof-log${query}`).set(auth(as.id));

let admin: { id: string },
  viewer: { id: string },
  sales: { id: string },
  ops: { id: string };
let projectId = '';
let serviceLineId = '';
const made: { units: string[] } = { units: [] };

beforeAll(async () => {
  admin = await mk('Admin', { systemRole: 'SUPER_ADMIN' });
  viewer = await mk('Viewer', { systemRole: 'VIEWER' });
  sales = await mk('Sales');
  ops = await mk('Ops');
  let dept = await prisma.orgUnit.findFirst({
    where: { departmentKind: 'OPERATION', type: 'DEPARTMENT' },
    select: { id: true },
  });
  if (!dept) {
    dept = await prisma.orgUnit.create({
      data: {
        name: `Ops ${tag}`,
        type: 'DEPARTMENT',
        departmentKind: 'OPERATION',
      },
      select: { id: true },
    });
    made.units.push(dept.id);
  }
  const line = await prisma.orgUnit.create({
    data: { name: `Line ${tag}`, type: 'SERVICE_LINE', parentId: dept.id },
    select: { id: true },
  });
  made.units.unshift(line.id);
  serviceLineId = line.id;
  invalidateOrgTree();
  const p = await prisma.project.create({
    data: {
      name: `proofclient ${tag} | prof_${tag} | $100`,
      clientUserId: `proofclient${tag}`,
      profileName: `prof_${tag}`,
      status: 'WIP',
      rowHash: tag,
      lastSyncedAt: new Date(),
    },
    select: { id: true },
  });
  projectId = p.id;
  const item = await prisma.workItem.create({
    data: {
      projectId,
      kind: 'WORK_UPDATE',
      fromSide: 'OPERATION',
      body: `Homepage ready ${tag}`,
      updateType: 'DELIVERY',
      status: 'NEW',
      createdById: ops.id,
      qcState: 'PASSED',
      qcById: admin.id,
      qcAt: new Date(),
    },
    select: { id: true },
  });
  await prisma.workItemAttachment.create({
    data: {
      itemId: item.id,
      key: `WORK_ATTACHMENT/${ops.id}/${randomUUID()}-home.png`,
      name: 'home.png',
      contentType: 'image/png',
      size: 10,
    },
  });
  const proof = {
    key: `SENT_PROOF/${sales.id}/${randomUUID()}-sent.png`,
    name: 'sent.png',
    contentType: 'image/png',
    size: 20,
  };
  await prisma.workEvent.create({
    data: {
      projectId,
      itemId: item.id,
      type: 'TURN_CLEARED',
      actorId: sales.id,
      meta: {
        side: 'SALES',
        how: 'SENT_TO_CLIENT',
        by: 'Sales',
        line: 'Sent',
        marked: true,
        proof,
      },
    },
  });
  // An older Sent to client written before proof was required is not listed.
  await prisma.workEvent.create({
    data: {
      projectId,
      itemId: item.id,
      type: 'TURN_CLEARED',
      actorId: sales.id,
      meta: {
        side: 'SALES',
        how: 'SENT_TO_CLIENT',
        by: 'Sales',
        line: 'Sent',
        marked: true,
      },
    },
  });
  const issue = await prisma.issueEntry.create({
    data: {
      orderNumber: `FO${tag}`,
      projectId,
      clientName: `proofclient${tag}`,
      summary: `Form broken ${tag}`,
      serviceLineId,
      createdById: sales.id,
      status: 'RESOLVED',
    },
    select: { id: true },
  });
  await prisma.issueAttachment.create({
    data: {
      issueId: issue.id,
      key: `ISSUE_ATTACHMENT/${sales.id}/${randomUUID()}-shot.png`,
      name: 'shot.png',
      contentType: 'image/png',
      size: 5,
      uploadedById: sales.id,
    },
  });
  const act = await prisma.issueActivity.create({
    data: {
      issueId: issue.id,
      type: 'STATUS_CHANGE',
      note: 'Fixed the form',
      meta: { from: 'WIP', to: 'RESOLVED' },
      actorId: ops.id,
    },
    select: { id: true },
  });
  await prisma.issueAttachment.create({
    data: {
      issueId: issue.id,
      activityId: act.id,
      key: `ISSUE_ATTACHMENT/${ops.id}/${randomUUID()}-fixed.png`,
      name: 'fixed.png',
      contentType: 'image/png',
      size: 5,
      uploadedById: ops.id,
    },
  });
});

afterAll(async () => {
  if (projectId) {
    await prisma.issueEntry.deleteMany({ where: { projectId } });
    await prisma.project.deleteMany({ where: { id: projectId } });
  }
  for (const id of made.units)
    await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({
    where: { employeeId: { startsWith: `PL-${tag}` } },
  });
  await prisma.$disconnect();
});

describe('Proof log', () => {
  it('is for the Super Admin and a Viewer only', async () => {
    expect((await get(admin, '?kind=sent')).status).toBe(200);
    expect((await get(viewer, '?kind=sent')).status).toBe(200);
    expect((await get(sales, '?kind=sent')).status).toBe(403);
    expect((await get(ops, '?kind=issues')).status).toBe(403);
    expect((await get(admin, '?kind=nothing')).status).toBe(400);
  });

  it('lists each Sent to client with its proof, the message, its files and who passed QC', async () => {
    const res = await get(admin, `?kind=sent&q=${tag}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.items).toHaveLength(1);
    const row = res.body.data.items[0];
    expect(row.proof.name).toBe('sent.png');
    expect(row.sentBy.id).toBe(sales.id);
    expect(row.message).toMatchObject({
      delivery: true,
      body: `Homepage ready ${tag}`,
    });
    expect(row.message.writtenBy.id).toBe(ops.id);
    expect(row.message.qcBy.id).toBe(admin.id);
    expect(row.message.files.map((f: { name: string }) => f.name)).toEqual([
      'home.png',
    ]);
    expect(res.body.meta.total).toBe(1);
  });

  it('lists each issue with the files it was raised with and the proof it was resolved with', async () => {
    const res = await get(admin, `?kind=issues&q=${tag}`);
    expect(res.status).toBe(200);
    const row = res.body.data.items[0];
    expect(row.raisedFiles.map((f: { name: string }) => f.name)).toEqual([
      'shot.png',
    ]);
    expect(row.resolved.by.id).toBe(ops.id);
    expect(row.resolved.note).toBe('Fixed the form');
    expect(row.resolved.proof.map((f: { name: string }) => f.name)).toEqual([
      'fixed.png',
    ]);
  });
});
