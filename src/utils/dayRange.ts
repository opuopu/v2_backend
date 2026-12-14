import { z } from 'zod';

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const HOUR = 60 * 60 * 1000;
/** Dhaka is UTC+6 all year. */
const DHAKA_OFFSET = 6 * HOUR;

/** A YYYY-MM-DD query value; anything else (or an impossible date) is ignored. */
export const dayParam = z
  .string()
  .optional()
  .transform((v) => {
    if (!v || !DAY.test(v)) return undefined;
    return Number.isNaN(Date.parse(`${v}T00:00:00Z`)) ? undefined : v;
  });

/** Start of the given Dhaka day, as a UTC instant. */
const startOf = (day: string): Date => new Date(Date.parse(`${day}T00:00:00Z`) - DHAKA_OFFSET);

/** `from` and `to` are inclusive Dhaka days. Returns a Prisma date filter, or undefined with neither. */
export const dhakaDayRange = (from?: string, to?: string): { gte?: Date; lt?: Date } | undefined => {
  if (!from && !to) return undefined;
  const range: { gte?: Date; lt?: Date } = {};
  if (from) range.gte = startOf(from);
  if (to) range.lt = new Date(startOf(to).getTime() + 24 * HOUR);
  return range;
};
