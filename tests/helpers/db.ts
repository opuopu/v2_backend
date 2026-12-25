import { PrismaPg } from '@prisma/adapter-pg';
import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import { PrismaClient } from '../../generated/prisma/client';
import { PG_SESSION_OPTIONS } from '../../src/lib/pgSession';

// tests/setup-env.ts sets a placeholder DATABASE_URL, so database tests read the real one from .env.
export const createTestPrisma = () => {
  const envPath = path.join(process.cwd(), '.env');
  const connectionString = dotenv.parse(fs.readFileSync(envPath)).DATABASE_URL;
  if (!connectionString) {
    throw new Error('DATABASE_URL is missing from .env');
  }
  // The same transaction limits as src/lib/prisma.ts. With Prisma's defaults (2 s to get a connection, 5 s to run),
  // transactions that queue on a row lock (pin-chat "at the same moment") could time out under load and fail with 500.
  return new PrismaClient({ adapter: new PrismaPg({ connectionString, ...PG_SESSION_OPTIONS }), transactionOptions: { maxWait: 10_000, timeout: 10_000 } });
};

// Resolves to the text of the database error, or fails if the write was accepted.
export const rejection = async (write: Promise<unknown>): Promise<string> => {
  try {
    await write;
  } catch (err) {
    const e = err as { message?: string; meta?: unknown; cause?: unknown };
    return [e.message, JSON.stringify(e.meta), JSON.stringify(e.cause)].join(' ');
  }
  throw new Error('Expected the database to reject the write, but it was accepted');
};
