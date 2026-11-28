import { Prisma } from '../../generated/prisma/client';

export const OVERLOAD_MESSAGE = 'The server is busy. Please try again.';
export const RETRY_AFTER_SECONDS = 2;

// Pool wait timeout, interactive transaction timeout or expiry, and lost or slow database connections.
const OVERLOAD_CODES = new Set(['P2024', 'P2028', 'P1001', 'P1002', 'P1008', 'P1017']);
const OVERLOAD_TEXT = /timeout exceeded when trying to connect|connection terminated|too many clients|connection pool|ECONNRESET|ETIMEDOUT/i;

/** True for errors that mean the database is overloaded or briefly unreachable, so a retry is sensible. */
export const isOverloadError = (err: unknown): boolean => {
  if (err instanceof Prisma.PrismaClientKnownRequestError) return OVERLOAD_CODES.has(err.code);
  if (err instanceof Prisma.PrismaClientInitializationError) return true;
  const code = (err as { errorCode?: unknown; code?: unknown } | null)?.errorCode ?? (err as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && OVERLOAD_CODES.has(code)) return true;
  return err instanceof Error && OVERLOAD_TEXT.test(err.message) && err.constructor.name !== 'AppError';
};
