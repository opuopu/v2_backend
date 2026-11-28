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

  const existing = await prisma.user.findUnique({ where: { employeeId } });
  if (existing) {
    return { adminCreated: false };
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
  return { adminCreated: true };
};
