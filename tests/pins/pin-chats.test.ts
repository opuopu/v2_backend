import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// ADR 0156: pinned chats on the Messages page. Up to 5, per person, and archiving a chat unpins it.

vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => ({ personalChannel: (id: string) => `personal:${id}`, broadcast: async () => undefined, broadcastStrict: async () => undefined, onlineUsers: async () => [], disconnect: async () => undefined }));
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async () => undefined }));

import app from '../../src/app';
import { invalidateOrgTree } from '../../src/authz/orgTree';
import { prisma } from '../../src/lib/prisma';
import { TOO_MANY_PINS, unpinChat } from '../../src/modules/Pin/pin.service';

const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string): Promise<U> =>
  prisma.user.create({ data: { employeeId: `PC-${tag}-${name}`, fullName: name, email: `pc-${tag}-${name.toLowerCase()}@example.test`, accountStatus: 'ACTIVE' }, select: { id: true } });

let farhana: U, lina: U, outsider: U;
const chats: string[] = [];
const units: string[] = [];
let profileId = '';
let sourceId = '';

const pins = async (as: U) => {
  const res = await request(app).get('/api/v1/pins').set(auth(as.id));
  expect(res.status).toBe(200);
  return (res.body.data as { projectId: string; unread: number; last: { text: string } | null }[]).map((r) => r.projectId);
};
const pin = (as: U, id: string) => request(app).put(`/api/v1/pins/${id}`).set(auth(as.id));
const unpin = (as: U, id: string) => request(app).delete(`/api/v1/pins/${id}`).set(auth(as.id));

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
  [farhana, lina, outsider] = await Promise.all([mk('Farhana'), mk('Lina'), mk('Outsider')]);
  const line = await unit('Line', 'SERVICE_LINE', await dept('OPERATION'));
  const team = await unit('Team', 'TEAM', line);
  const otherTeam = await unit('Other team', 'TEAM', line);
  const sales = await unit('Sales', 'TEAM', await unit('Sales line', 'SERVICE_LINE', await dept('SALES')));
  await prisma.membership.createMany({
    data: [
      { userId: farhana.id, unitId: team, position: 'HEAD' },
      { userId: outsider.id, unitId: otherTeam, position: 'HEAD' },
      { userId: lina.id, unitId: sales, position: 'HEAD' },
    ],
  });
  invalidateOrgTree();
  const profileName = `pc_${tag}`;
  profileId = (await prisma.profile.create({ data: { name: profileName, salesTeamId: sales }, select: { id: true } })).id;
  sourceId = (
    await prisma.sheetSource.create({
      data: { month: new Date(Date.UTC(2300 + Math.floor(Math.random() * 600), Math.floor(Math.random() * 12), 1)), spreadsheetId: 'x', tabName: `pc ${tag}`, createdById: lina.id },
      select: { id: true },
    })
  ).id;
  for (let i = 1; i <= 7; i++) {
    const { id } = await prisma.project.create({
      data: { orderNumber: `PC-${tag}-${i}`, sourceId, rowHash: 'h', profileName, profileId, clientUserId: `client${i} ${tag}`, name: `client${i}`, deliveredBy: 'x', teamId: team, serviceLineId: line, status: 'WIP', orderDate: new Date('2026-11-01'), lastSyncedAt: new Date() },
      select: { id: true },
    });
    chats.push(id);
    // Each chat has a message; the later the chat, the newer its message.
    await prisma.workItem.create({ data: { projectId: id, kind: 'WORK_UPDATE', status: 'NEW', fromSide: 'SALES', body: `Brief ${i}`, createdById: lina.id, createdAt: new Date(Date.now() - (10 - i) * 60_000) } });
  }
});

afterAll(async () => {
  const projects = { in: chats };
  const userIds = { in: [farhana, lina, outsider].map((u) => u.id) };
  await prisma.chatPin.deleteMany({ where: { userId: userIds } });
  await prisma.threadArchive.deleteMany({ where: { userId: userIds } });
  await prisma.workProjectRead.deleteMany({ where: { userId: userIds } });
  await prisma.workItem.deleteMany({ where: { projectId: projects } });
  await prisma.project.deleteMany({ where: { id: projects } });
  await prisma.profile.deleteMany({ where: { id: profileId } });
  await prisma.sheetSource.deleteMany({ where: { id: sourceId } });
  await prisma.membership.deleteMany({ where: { userId: userIds } });
  for (const id of [...units].reverse()) await prisma.orgUnit.deleteMany({ where: { id } });
  await prisma.user.deleteMany({ where: { id: userIds } });
  invalidateOrgTree();
  await prisma.$disconnect();
});

describe('pinned chats', () => {
  it('needs a login', async () => {
    expect((await request(app).get('/api/v1/pins')).status).toBe(401);
    expect((await request(app).put(`/api/v1/pins/${chats[0]}`)).status).toBe(401);
  });

  it('pins and unpins a chat, the newest message first', async () => {
    expect((await pin(farhana, chats[0])).status).toBe(200);
    expect((await pin(farhana, chats[2])).status).toBe(200);
    // Pinning again changes nothing.
    expect((await pin(farhana, chats[0])).status).toBe(200);
    expect(await pins(farhana)).toEqual([chats[2], chats[0]]);
    expect((await unpin(farhana, chats[0])).status).toBe(200);
    expect(await pins(farhana)).toEqual([chats[2]]);
    expect((await unpin(farhana, chats[0])).status).toBe(200);
  });

  it('refuses a 6th pin', async () => {
    for (const id of chats.slice(0, 5)) expect((await pin(farhana, id)).status).toBe(200);
    const res = await pin(farhana, chats[5]);
    expect(res.status).toBe(409);
    expect(res.body.message).toBe(TOO_MANY_PINS);
    expect(TOO_MANY_PINS).toBe('You can pin up to 5 chats. Unpin one first.');
    expect(await pins(farhana)).toHaveLength(5);
  });

  it("one person's pins never show for another", async () => {
    expect(await pins(lina)).toEqual([]);
    expect((await pin(lina, chats[6])).status).toBe(200);
    expect(await pins(lina)).toEqual([chats[6]]);
    expect(await pins(farhana)).not.toContain(chats[6]);
    // Lina unpinning her chat leaves Farhana's pins as they are.
    expect((await unpin(lina, chats[0])).status).toBe(200);
    expect(await pins(farhana)).toContain(chats[0]);
  });

  it('refuses a chat the caller cannot open', async () => {
    expect((await pin(outsider, chats[0])).status).toBe(404);
    expect((await request(app).put('/api/v1/pins/not-an-id').set(auth(farhana.id))).status).toBe(404);
    expect(await pins(outsider)).toEqual([]);
  });

  it('archiving a pinned chat unpins it and frees its place', async () => {
    expect(await pins(farhana)).toContain(chats[1]);
    expect((await request(app).put(`/api/v1/work/projects/${chats[1]}/archive`).set(auth(farhana.id))).status).toBe(200);
    expect(await pins(farhana)).not.toContain(chats[1]);
    expect(await prisma.chatPin.count({ where: { userId: farhana.id, projectId: chats[1] } })).toBe(0);
    // An archived chat cannot be pinned; the 5th place is free for another one.
    expect((await pin(farhana, chats[1])).status).toBe(409);
    expect((await pin(farhana, chats[5])).status).toBe(200);
    expect(await pins(farhana)).toHaveLength(5);
  });

  it('unpinChat removes only that person’s pin on that chat', async () => {
    await unpinChat(prisma, farhana.id, chats[5]);
    expect(await prisma.chatPin.count({ where: { userId: farhana.id, projectId: chats[5] } })).toBe(0);
    expect(await prisma.chatPin.count({ where: { userId: lina.id, projectId: chats[6] } })).toBe(1);
  });
});
