import AppError from '../../errors/AppError';
import { getOrgTree } from '../../authz/orgTree';
import { canEditShifts } from '../../authz/rules';
import type { Actor } from '../../authz/types';
import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import type { CreateShiftInput, UpdateShiftInput } from './shift.validation';

export const FORBIDDEN = 'You cannot do this. Ask your Lead.';
export const NAME_TAKEN = 'A shift with this name already exists. Use another name.';
export const SAME_TIMES = 'Start and End cannot be the same time.';
export const NOT_FOUND = 'Shift not found. Reload and try again.';

const select = { id: true, name: true, startTime: true, endTime: true, isActive: true } as const;
const order = [{ startTime: 'asc' }, { name: 'asc' }] as const;

type ShiftRow = { id: string; name: string; startTime: string; endTime: string; isActive: boolean };
export type ShiftView = ShiftRow & { isCurrent: boolean };

const minutes = (hhmm: string): number => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/** Minutes after midnight in Asia/Dhaka (UTC+6, no daylight saving). */
export const dhakaMinutes = (now: Date): number => {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Dhaka',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return get('hour') * 60 + get('minute');
};

/** How long ago the shift started, in minutes, or null when it is not running. End before start means next day. */
export const runningFor = (shift: Pick<ShiftRow, 'startTime' | 'endTime'>, nowMin: number): number | null => {
  const start = minutes(shift.startTime);
  const end = minutes(shift.endTime);
  const length = (end - start + 1440) % 1440;
  const since = (nowMin - start + 1440) % 1440;
  return since < length ? since : null;
};

/** The active shift running now. When two overlap, the one that started last. */
export const currentShiftId = (shifts: ShiftRow[], now: Date): string | null => {
  const nowMin = dhakaMinutes(now);
  let best: { id: string; since: number } | null = null;
  for (const s of shifts) {
    if (!s.isActive) continue;
    const since = runningFor(s, nowMin);
    if (since !== null && (best === null || since < best.since)) best = { id: s.id, since };
  }
  return best?.id ?? null;
};

/** Refuses everyone but the Super Admin and the Sales department Managers. Runs before the body is read. */
export const requireEditor = async (actor: Actor): Promise<void> => {
  if (!canEditShifts(actor, await getOrgTree())) throw new AppError(403, FORBIDDEN);
};

const nameTaken = async (name: string, exceptId?: string): Promise<boolean> => {
  const found = await prisma.shift.findFirst({
    where: { name: { equals: name, mode: 'insensitive' }, ...(exceptId ? { NOT: { id: exceptId } } : {}) },
    select: { id: true },
  });
  return found !== null;
};

// Two people saving the same name at once: the unique index refuses the second.
const friendlyDuplicate = (err: unknown): never => {
  if ((err as { code?: string } | null)?.code === 'P2002') throw new AppError(409, NAME_TAKEN);
  throw err;
};

/** Active shifts for everyone signed in. Switched-off shifts only for the people who edit the list, when asked. */
export const listShifts = async (actor: Actor, includeInactive: boolean): Promise<ShiftView[]> => {
  const all = includeInactive && canEditShifts(actor, await getOrgTree());
  const rows = await prisma.shift.findMany({ where: all ? {} : { isActive: true }, select, orderBy: [...order] });
  const current = currentShiftId(rows, new Date());
  return rows.map((r) => ({ ...r, isCurrent: r.id === current }));
};

export const createShift = async (actor: Actor, input: CreateShiftInput): Promise<ShiftRow> => {
  await requireEditor(actor);
  if (input.startTime === input.endTime) throw new AppError(400, SAME_TIMES);
  if (await nameTaken(input.name)) throw new AppError(409, NAME_TAKEN);
  return prisma
    .$transaction(async (tx) => {
      const created = await tx.shift.create({
        data: { name: input.name, startTime: input.startTime, endTime: input.endTime },
        select,
      });
      await writeAudit(tx, {
        entity: 'SHIFT',
        entityId: created.id,
        action: 'CREATE',
        actorId: actor.id,
        changes: { before: null, after: { ...created } },
      });
      return created;
    })
    .catch(friendlyDuplicate);
};

/** Rename, change the times, switch off or back on. Open sessions of a switched-off shift run to their planned end. */
export const updateShift = async (actor: Actor, id: string, input: UpdateShiftInput): Promise<ShiftRow> => {
  await requireEditor(actor);
  const before = await prisma.shift.findUnique({ where: { id }, select });
  if (!before) throw new AppError(404, NOT_FOUND);

  const data: Partial<Omit<ShiftRow, 'id'>> = {};
  if (input.name !== undefined && input.name !== before.name) data.name = input.name;
  if (input.startTime !== undefined && input.startTime !== before.startTime) data.startTime = input.startTime;
  if (input.endTime !== undefined && input.endTime !== before.endTime) data.endTime = input.endTime;
  if (input.isActive !== undefined && input.isActive !== before.isActive) data.isActive = input.isActive;
  if (Object.keys(data).length === 0) return before;

  if ((data.startTime ?? before.startTime) === (data.endTime ?? before.endTime)) throw new AppError(400, SAME_TIMES);
  if (data.name !== undefined && (await nameTaken(data.name, id))) throw new AppError(409, NAME_TAKEN);

  return prisma
    .$transaction(async (tx) => {
      const updated = await tx.shift.update({ where: { id }, data, select });
      const changed = Object.keys(data) as (keyof typeof data)[];
      await writeAudit(tx, {
        entity: 'SHIFT',
        entityId: id,
        action: 'UPDATE',
        actorId: actor.id,
        changes: {
          before: Object.fromEntries(changed.map((k) => [k, before[k]])),
          after: Object.fromEntries(changed.map((k) => [k, updated[k]])),
        },
      });
      return updated;
    })
    .catch(friendlyDuplicate);
};
