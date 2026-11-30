import { z } from 'zod';
import AppError from '../errors/AppError';

// ADR 0041: opaque cursors for keyset pagination. A cursor holds the sort key of the last row sent plus its id,
// and the "phase" when a list is several ordered groups one after another (for example New items, then
// Acknowledged ones, or projects with activity, then projects without).

export const cursorSchema = z.object({
  p: z.number().int().min(0).max(9).default(0),
  t: z.string().datetime().nullable().optional(),
  id: z.string().min(1).max(64),
});
export type Cursor = z.infer<typeof cursorSchema>;

export const encodeCursor = (c: Cursor): string => Buffer.from(JSON.stringify(c), 'utf8').toString('base64url');

export const decodeCursor = (s: string | undefined | null): Cursor | null => {
  if (!s) return null;
  try {
    return cursorSchema.parse(JSON.parse(Buffer.from(s, 'base64url').toString('utf8')));
  } catch {
    throw new AppError(400, 'Invalid cursor');
  }
};

/**
 * Keyset "after" clause for an order by (`field` dir, id dir). Without `t` it pages on id alone (the null group).
 * Works for any Prisma where input that has the field and `id`.
 */
export const afterKey = (field: string, dir: 'asc' | 'desc', c: Cursor | null): Record<string, unknown> => {
  if (!c) return {};
  const op = dir === 'asc' ? 'gt' : 'lt';
  if (!c.t) return { id: { [op]: c.id } };
  const t = new Date(c.t);
  return { OR: [{ [field]: { [op]: t } }, { [field]: t, id: { [op]: c.id } }] };
};

/**
 * One page across ordered phases. `fetch(phase, cursorInThatPhase, take)` returns rows of that phase in order.
 * Asks for one extra row to know whether more remain.
 */
export const phasedPage = async <R>(
  phases: number,
  cursor: Cursor | null,
  limit: number,
  fetch: (phase: number, c: Cursor | null, take: number) => Promise<R[]>,
  keyOf: (row: R, phase: number) => { t: Date | null; id: string },
): Promise<{ rows: R[]; nextCursor: string | null }> => {
  const out: { row: R; phase: number }[] = [];
  let more = false;
  for (let p = cursor?.p ?? 0; p < phases; p++) {
    const need = limit - out.length + 1;
    const got = await fetch(p, cursor && cursor.p === p ? cursor : null, need);
    for (const row of got) out.push({ row, phase: p });
    if (out.length > limit) {
      more = true;
      break;
    }
  }
  const page = out.slice(0, limit);
  const last = page[page.length - 1];
  if (!more || !last) return { rows: page.map((x) => x.row), nextCursor: null };
  const k = keyOf(last.row, last.phase);
  return { rows: page.map((x) => x.row), nextCursor: encodeCursor({ p: last.phase, t: k.t ? k.t.toISOString() : null, id: k.id }) };
};
