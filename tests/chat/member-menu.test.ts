import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const sent = vi.hoisted(() => [] as { userIds: string[]; event: Record<string, unknown> }[]);
vi.mock('../../src/lib/prisma', async () => {
  const { createTestPrisma } = await import('../helpers/db');
  return { prisma: createTestPrisma() };
});
vi.mock('../../src/lib/realtime', () => {
  const push = async (userIds: string[], event: Record<string, unknown>) => {
    sent.push({ userIds, event });
  };
  return { personalChannel: (id: string) => `personal:${id}`, broadcast: push, broadcastStrict: push, onlineUsers: async () => [], disconnect: async () => undefined };
});
vi.mock('../../src/lib/jobQueue', () => ({ enqueueJob: async () => true, enqueueWithData: async () => undefined }));

import app from '../../src/app';
import { prisma } from '../../src/lib/prisma';

// T-149: make admin, dismiss as admin, remove (WhatsApp way, client decision 2026-11-28).
const tag = randomUUID().slice(0, 8);
const auth = (id: string) => ({ Authorization: jwt.sign({ userId: id, sessionVersion: 0 }, 'test_access_secret') });
type U = { id: string };
const mk = (name: string, over: Record<string, unknown> = {}): Promise<U> =>
  prisma.user.create({ data: { employeeId: `MM-${tag}-${name}`, fullName: `Mm ${name}`, email: `mm-${tag}-${name}@example.test`, accountStatus: 'ACTIVE', ...over }, select: { id: true } });

let owner: U, admin: U, admin2: U, member: U;
// Org units this file created, children first, removed in afterAll.
const unitIds: string[] = [];
const departmentId = async (): Promise<string> => {
  const found = await prisma.orgUnit.findFirst({ where: { type: 'DEPARTMENT' }, select: { id: true } });
  if (found) return found.id;
  const used = (await prisma.orgUnit.findMany({ where: { departmentKind: { not: null } }, select: { departmentKind: true } })).map((u) => u.departmentKind);
  const kind = (['OPERATION', 'SALES', 'BDT'] as const).find((k) => !used.includes(k)) ?? 'BDT';
  const dept = await prisma.orgUnit.create({ data: { name: `MM-${tag}-Dept`, type: 'DEPARTMENT', departmentKind: kind }, select: { id: true } });
  unitIds.push(dept.id);
  return dept.id;
};
let groupId: string;
const base = () => `/api/v1/conversations/${groupId}`;
const demote = (as: U, who: U) => request(app).post(`${base()}/members/${who.id}/demote`).set(auth(as.id));
const remove = (as: U, who: U) => request(app).delete(`${base()}/members/${who.id}`).set(auth(as.id));
const promote = (as: U, who: U) => request(app).patch(`${base()}/members/${who.id}`).set(auth(as.id)).send({ role: 'ADMIN' });
const roleOf = async (who: U) =>
  (await prisma.conversationMember.findUnique({ where: { conversationId_userId: { conversationId: groupId, userId: who.id } }, select: { role: true, leftAt: true } }));

beforeEach(async () => {
  [owner, admin, admin2, member] = await Promise.all([mk(`owner-${randomUUID().slice(0, 4)}`), mk(`admin-${randomUUID().slice(0, 4)}`), mk(`admin2-${randomUUID().slice(0, 4)}`), mk(`member-${randomUUID().slice(0, 4)}`)]);
  groupId = (
    await prisma.conversation.create({
      data: {
        type: 'GROUP',
        name: 'Menu',
        createdById: owner.id,
        members: { create: [{ userId: owner.id, role: 'OWNER' }, { userId: admin.id, role: 'ADMIN' }, { userId: admin2.id, role: 'ADMIN' }, { userId: member.id }] },
      },
    })
  ).id;
  sent.length = 0;
});

afterAll(async () => {
  const users = await prisma.user.findMany({ where: { employeeId: { startsWith: `MM-${tag}-` } }, select: { id: true } });
  const ids = users.map((u) => u.id);
  await prisma.conversation.updateMany({ where: { createdById: { in: ids } }, data: { lastMessageId: null } });
  await prisma.message.deleteMany({ where: { senderId: { in: ids } } });
  await prisma.conversation.deleteMany({ where: { createdById: { in: ids } } });
  await prisma.membership.deleteMany({ where: { userId: { in: ids } } });
  for (const id of unitIds) await prisma.orgUnit.delete({ where: { id } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  await prisma.designation.deleteMany({ where: { name: { startsWith: `MM-${tag}-` } } });
  await prisma.$disconnect();
});

describe('member menu', () => {
  it('lets an Admin dismiss another Admin, with a history line and a live update', async () => {
    const res = await demote(admin, admin2);
    expect(res.status).toBe(200);
    expect((await roleOf(admin2))?.role).toBe('MEMBER');
    expect(sent.some((s) => s.event.action === 'members' && s.userIds.includes(owner.id))).toBe(true);
    const line = await prisma.message.findFirst({ where: { conversationId: groupId, type: 'SYSTEM' }, orderBy: { id: 'desc' }, select: { body: true } });
    expect(line?.body).toMatch(/^Mm admin-\w+ dismissed Mm admin2-\w+ as admin$/);
  });

  it('lets the Owner dismiss an Admin and an Admin remove another Admin, who loses access at once', async () => {
    expect((await demote(owner, admin)).status).toBe(200);
    expect((await promote(owner, admin)).status).toBe(200);
    expect((await remove(admin, admin2)).status).toBe(200);
    expect((await roleOf(admin2))?.leftAt).not.toBeNull();
    expect(sent.some((s) => s.event.action === 'removed' && s.userIds.length === 1 && s.userIds[0] === admin2.id)).toBe(true);
    expect((await request(app).get(base()).set(auth(admin2.id))).status).toBe(404);
    expect((await request(app).get(`${base()}/messages`).set(auth(admin2.id))).status).toBe(404);
  });

  it('lets nobody dismiss or remove the Owner', async () => {
    expect((await demote(admin, owner)).status).toBe(403);
    expect((await remove(admin, owner)).status).toBe(403);
    expect((await roleOf(owner))?.role).toBe('OWNER');
  });

  it('gives a Member none of the three', async () => {
    expect((await promote(member, admin2)).status).toBe(403);
    expect((await demote(member, admin)).status).toBe(403);
    expect((await remove(member, admin)).status).toBe(403);
  });

  it('lets nobody act on themselves, and refuses to dismiss a Member', async () => {
    expect((await demote(admin, admin)).status).toBe(403);
    expect((await remove(admin, admin)).status).toBe(403);
    expect((await demote(owner, owner)).status).toBe(403);
    expect((await demote(owner, member)).status).toBe(403);
  });
});

describe('addable people', () => {
  it('returns the designation and whether the person shares a team with the caller', async () => {
    const designation = await prisma.designation.create({ data: { name: `MM-${tag}-Engineer` } });
    // The test makes its own team (under an existing department, or one it creates) and removes both after.
    const team = await prisma.orgUnit.create({ data: { name: `MM-${tag}-Team`, type: 'TEAM', parentId: await departmentId() }, select: { id: true } });
    unitIds.unshift(team.id);
    const mate = await mk(`mate-${randomUUID().slice(0, 4)}`, { designationId: designation.id });
    const stranger = await mk(`stranger-${randomUUID().slice(0, 4)}`);
    await prisma.membership.createMany({ data: [{ userId: owner.id, unitId: team.id }, { userId: mate.id, unitId: team.id }] });
    const res = await request(app).get(`${base()}/addable`).query({ q: `MM-${tag}` }).set(auth(owner.id));
    expect(res.status).toBe(200);
    const byId = new Map(res.body.data.map((p: { id: string }) => [p.id, p]));
    expect(byId.get(mate.id)).toEqual(expect.objectContaining({ designation: `MM-${tag}-Engineer`, sharesTeam: true }));
    expect(byId.get(stranger.id)).toEqual(expect.objectContaining({ designation: null, sharesTeam: false }));
    // Members already in the group are not offered.
    expect(byId.has(member.id)).toBe(false);
  });

  it('adds the designation to the members in the conversation read', async () => {
    const d = await prisma.designation.create({ data: { name: `MM-${tag}-Lead-${randomUUID().slice(0, 4)}` } });
    await prisma.user.update({ where: { id: member.id }, data: { designationId: d.id } });
    const res = await request(app).get(base()).set(auth(owner.id));
    expect(res.body.data.members.find((m: { userId: string }) => m.userId === member.id).designation).toBe(d.name);
  });
});
