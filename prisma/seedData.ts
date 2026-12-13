import bcrypt from 'bcryptjs';
import type { PrismaClient } from '../generated/prisma/client';

export type SeedEnv = Record<string, string | undefined>;

const required = (env: SeedEnv, key: string): string => {
  const value = env[key]?.trim();
  if (!value) {
    throw new Error(`Seed: environment variable ${key} is required`);
  }
  return value;
};

const DEPARTMENTS = [
  { kind: 'SALES', name: 'Sales' },
  { kind: 'OPERATION', name: 'Operation' },
  { kind: 'BDT', name: 'BDT' },
] as const;

// T-274 / ADR 0060: placeholder starting times (HH:mm, Asia/Dhaka). Real times are set in Settings (T-275).
export const DEFAULT_SHIFTS = [
  { name: 'Morning', startTime: '06:00', endTime: '14:00' },
  { name: 'Evening', startTime: '14:00', endTime: '22:00' },
  { name: 'Night', startTime: '22:00', endTime: '06:00' },
] as const;

// T-288 / ADR 0060 §6 and C5: starting ticket hours. Super Admin edits them; the seed never overwrites a key.
export const DEFAULT_SLA_SETTINGS: Record<string, number> = {
  'sla.requestInfo.reminderHours': 3,
  'sla.requestInfo.escalation1Hours': 12,
  'sla.clientIssue.reminderHours': 4,
  'sla.clientIssue.escalation1Hours': 8,
  'sla.clientIssue.escalation2Hours': 24,
  'sla.requestDelivery.reminderHours': 1,
  'sla.requestDelivery.escalation1Hours': 4,
  'sla.clientWantsUpdate.reminderHours': 4,
  'sla.clientWantsUpdate.escalation1Hours': 8,
  'sla.clientWantsUpdate.escalation2Hours': 24,
  'sla.newOrderUnassigned.escalation1Hours': 3,
  'sla.qcWaiting.escalation1Hours': 8,
  'sla.noDailyLog.reminderHours': 24,
  'sla.noDailyLog.escalation1Hours': 48,
  'sla.clientUpdateDue.reminderHours': 48,
  'sla.clientUpdateDue.escalation1Hours': 72,
};

// Inserts the sla.* keys that are missing; an existing key keeps its value. Returns how many were added.
export const seedSlaSettings = async (prisma: PrismaClient): Promise<number> => {
  const result = await prisma.appSetting.createMany({
    data: Object.entries(DEFAULT_SLA_SETTINGS).map(([key, value]) => ({ key, value })),
    skipDuplicates: true,
  });
  return result.count;
};

// Safe to run more than once: existing departments and an existing admin are left as they are.
export const runSeed = async (prisma: PrismaClient, env: SeedEnv) => {
  const employeeId = required(env, 'SEED_ADMIN_EMPLOYEE_ID');
  const fullName = required(env, 'SEED_ADMIN_NAME');
  const email = required(env, 'SEED_ADMIN_EMAIL').toLowerCase();
  const password = env.SEED_ADMIN_PASSWORD;
  if (!password) {
    throw new Error('Seed: environment variable SEED_ADMIN_PASSWORD is required');
  }

  const saltRounds = Number(env.BCRYPT_SALT_ROUND ?? 12);
  if (!Number.isInteger(saltRounds) || saltRounds < 4) {
    throw new Error('Seed: BCRYPT_SALT_ROUND must be an integer of 4 or more');
  }

  for (const department of DEPARTMENTS) {
    await prisma.orgUnit.upsert({
      where: { departmentKind: department.kind },
      update: {},
      create: {
        name: department.name,
        type: 'DEPARTMENT',
        departmentKind: department.kind,
      },
    });
  }

  // T-274: a shift whose name already exists is left as it is (Settings may have changed its times).
  for (const shift of DEFAULT_SHIFTS) {
    await prisma.shift.upsert({ where: { name: shift.name }, update: {}, create: shift });
  }

  const slaSettingsAdded = await seedSlaSettings(prisma);

  const existing = await prisma.user.findUnique({ where: { employeeId } });
  if (existing) {
    return { adminCreated: false, slaSettingsAdded };
  }

  const passwordHash = await bcrypt.hash(password, saltRounds);
  await prisma.user.create({
    data: {
      employeeId,
      fullName,
      email,
      passwordHash,
      emailVerifiedAt: new Date(),
      systemRole: 'SUPER_ADMIN',
      accountStatus: 'ACTIVE',
    },
  });
  return { adminCreated: true, slaSettingsAdded };
};
