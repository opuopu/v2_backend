import { randomUUID } from 'crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestPrisma, rejection } from '../helpers/db';

// T-274 / ADR 0060 §5.1: the partial unique indexes on open holds and open shift sessions.
const prisma = createTestPrisma();
const tag = randomUUID().slice(0, 8);
let userA = '';
let userB = '';
let shiftId = '';
let sessionA = '';
let sessionB = '';
let profile1 = '';
let profile2 = '';

const hour = 60 * 60 * 1000;

beforeAll(async () => {
  const mkUser = async (n: string) =>
    (
      await prisma.user.create({
        data: { employeeId: `HI-${n}-${tag}`, fullName: `Hold index ${n}`, email: `hi-${n}-${tag}@example.test` },
        select: { id: true },
      })
    ).id;
  userA = await mkUser('a');
  userB = await mkUser('b');
  shiftId = (await prisma.shift.create({ data: { name: `Test shift ${tag}`, startTime: '09:00', endTime: '17:00' } })).id;
  const mkSession = async (userId: string) =>
    (
      await prisma.shiftSession.create({
        data: { userId, shiftId, startedAt: new Date(), plannedEndAt: new Date(Date.now() + 8 * hour) },
      })
    ).id;
  sessionA = await mkSession(userA);
  sessionB = await mkSession(userB);
  profile1 = (await prisma.profile.create({ data: { name: `hi_p1_${tag}` } })).id;
  profile2 = (await prisma.profile.create({ data: { name: `hi_p2_${tag}` } })).id;
});

afterAll(async () => {
  await prisma.profileHold.deleteMany({ where: { userId: { in: [userA, userB] } } });
  await prisma.shiftSession.deleteMany({ where: { userId: { in: [userA, userB] } } });
  await prisma.profile.deleteMany({ where: { id: { in: [profile1, profile2] } } });
  await prisma.shift.deleteMany({ where: { id: shiftId } });
  await prisma.user.deleteMany({ where: { id: { in: [userA, userB] } } });
  await prisma.$disconnect();
});

const hold = (profileId: string, userId: string, shiftSessionId: string) =>
  prisma.profileHold.create({ data: { profileId, userId, shiftId, shiftSessionId, startedAt: new Date() } });

describe('profile hold and shift session indexes', () => {
  it('refuses a second open hold on the same profile', async () => {
    const first = await hold(profile1, userA, sessionA);
    expect(await rejection(hold(profile1, userB, sessionB))).toMatch(/profile_holds_one_open_per_profile|Unique constraint|P2002/);
    // Once the first hold has ended, a new open hold is accepted.
    await prisma.profileHold.update({ where: { id: first.id }, data: { endedAt: new Date(), endedReason: 'TAKEN_OVER', endedById: userB } });
    const second = await hold(profile1, userB, sessionB);
    expect(second.endedAt).toBeNull();
  });

  it('accepts two open holds on two profiles by one user', async () => {
    await prisma.profileHold.updateMany({ where: { profileId: profile1, endedAt: null }, data: { endedAt: new Date(), endedReason: 'LEAD_RELEASE' } });
    await hold(profile1, userA, sessionA);
    const other = await hold(profile2, userA, sessionA);
    expect(other.profileId).toBe(profile2);
    expect(await prisma.profileHold.count({ where: { userId: userA, endedAt: null } })).toBe(2);
  });

  it('refuses a second open shift session for the same user', async () => {
    expect(
      await rejection(
        prisma.shiftSession.create({ data: { userId: userA, shiftId, startedAt: new Date(), plannedEndAt: new Date(Date.now() + hour) } }),
      ),
    ).toMatch(/shift_sessions_one_open_per_user|Unique constraint|P2002/);
  });
});
