import type { Prisma } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import { canCreateStation, canJoinStation, canManageStations, departmentKindOf, isLive } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import { prisma } from '../../lib/prisma';
import { safeUserSelect, toSafeUser } from '../../lib/safeUser';
import { stripTags } from '../../lib/sanitize';
import type { StationBody } from './station.validation';

const FORBIDDEN = 'You are not allowed to do this';
const NOT_FOUND = 'Station not found';
const MAX_NAMES = 200;

const select = {
  id: true,
  shift: true,
  title: true,
  createdAt: true,
  assignments: {
    orderBy: { createdAt: 'asc' },
    select: {
      id: true,
      user: { select: safeUserSelect },
      profiles: { select: { profile: { select: { id: true, name: true } } } },
    },
  },
} satisfies Prisma.StationUpdateSelect;

type Row = Prisma.StationUpdateGetPayload<{ select: typeof select }>;

const view = (r: Row) => ({
  id: r.id,
  shift: r.shift,
  title: r.title,
  createdAt: r.createdAt,
  assignments: r.assignments.map((a) => ({
    id: a.id,
    user: toSafeUser(a.user),
    profiles: a.profiles.map((p) => p.profile),
  })),
});

/** One name per line or comma, trimmed, duplicates (ignoring case) dropped. */
export const parseProfileNames = (value: string): string[] => {
  const seen = new Set<string>();
  return value
    .split(/[\r\n,]+/)
    .map((n) => stripTags(n))
    .filter((name) => {
      const key = name.toLowerCase();
      if (!name || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
};

const findProfiles = (names: string[]) =>
  prisma.profile.findMany({
    where: { isActive: true, OR: names.map((name) => ({ name: { equals: name, mode: 'insensitive' as const } })) },
    select: { id: true, name: true },
  });

/** Turns each assignment's pasted names into profile ids, or refuses naming the unknown ones. */
const resolveProfiles = async (assignments: { userId: string; profiles: string }[]) => {
  const perPerson = assignments.map((a) => parseProfileNames(a.profiles));
  if (perPerson.some((names) => names.length === 0)) {
    throw new AppError(400, 'Each assigned person needs at least one profile name.');
  }
  if (perPerson.some((names) => names.length > MAX_NAMES)) throw new AppError(400, 'Too many profile names.');
  const all = [...new Set(perPerson.flat().map((n) => n.toLowerCase()))];
  const found = all.length > 0 ? await findProfiles(all) : [];
  const byName = new Map(found.map((p) => [p.name.toLowerCase(), p.id]));
  const missing = [...new Set(perPerson.flat().filter((n) => !byName.has(n.toLowerCase())))];
  if (missing.length > 0) throw new AppError(400, `These profile names were not found: ${missing.join(', ')}`);
  return assignments.map((a, i) => ({
    userId: a.userId,
    profileIds: perPerson[i].map((n) => byName.get(n.toLowerCase())!),
  }));
};

/** Everyone assigned must be an active Sales person. */
const requireSalesPeople = async (tree: OrgTree, userIds: string[]): Promise<void> => {
  if (userIds.length === 0) return;
  if (new Set(userIds).size !== userIds.length) throw new AppError(400, 'A person can be assigned to a station once.');
  const users = await prisma.user.findMany({
    where: { id: { in: userIds } },
    select: { id: true, accountStatus: true, deletedAt: true, memberships: { select: { unitId: true } } },
  });
  const ok = users.filter(
    (u) =>
      u.accountStatus === 'ACTIVE' &&
      u.deletedAt === null &&
      u.memberships.some((m) => departmentKindOf(tree, m.unitId) === 'SALES'),
  );
  if (ok.length !== userIds.length) throw new AppError(400, 'Only active Sales people can be assigned to a station.');
};

const writeAssignments = async (
  tx: Prisma.TransactionClient,
  stationId: string,
  assignments: { userId: string; profileIds: string[] }[],
) => {
  for (const a of assignments) {
    await tx.stationAssignment.create({
      data: { stationId, userId: a.userId, profiles: { create: a.profileIds.map((profileId) => ({ profileId })) } },
    });
  }
};

export const listStations = async (actor: Actor) => {
  if (!isLive(actor)) throw new AppError(403, FORBIDDEN);
  const rows = await prisma.stationUpdate.findMany({ select, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
  return rows.map(view);
};

export const createStation = async (actor: Actor, tree: OrgTree, body: StationBody) => {
  if (!canCreateStation(actor, tree)) throw new AppError(403, FORBIDDEN);
  // A Sales person sets up only their own assignment.
  if (!canManageStations(actor, tree)) {
    if (body.assignments.length !== 1 || body.assignments[0].userId !== actor.id) {
      throw new AppError(403, 'You can only add your own assignment.');
    }
  }
  await requireSalesPeople(tree, body.assignments.map((a) => a.userId));
  const resolved = await resolveProfiles(body.assignments);
  const station = await prisma.$transaction(async (tx) => {
    const created = await tx.stationUpdate.create({
      data: { shift: body.shift, title: stripTags(body.title) },
      select: { id: true },
    });
    await writeAssignments(tx, created.id, resolved);
    return tx.stationUpdate.findUniqueOrThrow({ where: { id: created.id }, select });
  });
  return view(station);
};

export const updateStation = async (actor: Actor, tree: OrgTree, id: string, body: StationBody) => {
  const manager = canManageStations(actor, tree);
  if (!manager && !canJoinStation(actor, tree)) throw new AppError(403, FORBIDDEN);
  if (!manager && (body.assignments.length !== 1 || body.assignments[0].userId !== actor.id)) {
    throw new AppError(403, 'You can only edit your own assignment.');
  }
  const exists = await prisma.stationUpdate.findUnique({ where: { id }, select: { id: true } });
  if (!exists) throw new AppError(404, NOT_FOUND);
  await requireSalesPeople(tree, body.assignments.map((a) => a.userId));
  const resolved = await resolveProfiles(body.assignments);

  const station = await prisma.$transaction(async (tx) => {
    if (!manager) {
      // Only the caller's own profile links change. Station details and other people stay as they are.
      const own = await tx.stationAssignment.findUnique({
        where: { stationId_userId: { stationId: id, userId: actor.id } },
        select: { id: true },
      });
      if (!own) throw new AppError(403, 'You are not assigned to this station.');
      await tx.stationAssignmentProfile.deleteMany({ where: { assignmentId: own.id } });
      await tx.stationAssignmentProfile.createMany({
        data: resolved[0].profileIds.map((profileId) => ({ assignmentId: own.id, profileId })),
      });
    } else {
      await tx.stationUpdate.update({ where: { id }, data: { shift: body.shift, title: stripTags(body.title) } });
      await tx.stationAssignmentProfile.deleteMany({ where: { assignment: { stationId: id } } });
      await tx.stationAssignment.deleteMany({ where: { stationId: id } });
      await writeAssignments(tx, id, resolved);
    }
    return tx.stationUpdate.findUniqueOrThrow({ where: { id }, select });
  });
  return view(station);
};

export const deleteStation = async (actor: Actor, tree: OrgTree, id: string): Promise<void> => {
  if (!canManageStations(actor, tree)) throw new AppError(403, FORBIDDEN);
  const exists = await prisma.stationUpdate.findUnique({ where: { id }, select: { id: true } });
  if (!exists) throw new AppError(404, NOT_FOUND);
  await prisma.$transaction(async (tx) => {
    await tx.stationAssignmentProfile.deleteMany({ where: { assignment: { stationId: id } } });
    await tx.stationAssignment.deleteMany({ where: { stationId: id } });
    await tx.stationUpdate.delete({ where: { id } });
  });
};

/** Clears every station, assignment and profile link together. The shift job calls this too. */
export const clearAllStations = async (): Promise<void> => {
  await prisma.$transaction(async (tx) => {
    await tx.stationAssignmentProfile.deleteMany();
    await tx.stationAssignment.deleteMany();
    await tx.stationUpdate.deleteMany();
  });
};

export const deleteAllStations = async (actor: Actor, tree: OrgTree): Promise<void> => {
  if (!canManageStations(actor, tree)) throw new AppError(403, FORBIDDEN);
  await clearAllStations();
};

export const joinStation = async (actor: Actor, tree: OrgTree, id: string, profiles: string) => {
  if (!canJoinStation(actor, tree)) throw new AppError(403, 'Only Sales people can join a station.');
  const resolved = await resolveProfiles([{ userId: actor.id, profiles }]);
  const station = await prisma.$transaction(async (tx) => {
    const found = await tx.stationUpdate.findUnique({ where: { id }, select: { id: true } });
    if (!found) throw new AppError(404, 'Station no longer exists.');
    const existing = await tx.stationAssignment.findUnique({
      where: { stationId_userId: { stationId: id, userId: actor.id } },
      select: { id: true },
    });
    if (existing) throw new AppError(409, 'You already joined this station. Use Edit My Assignment.');
    // The unique station and user pair also blocks two joins arriving together.
    await writeAssignments(tx, id, resolved);
    return tx.stationUpdate.findUniqueOrThrow({ where: { id }, select });
  });
  return view(station);
};

/** Repeating the request is harmless, including after the shift reset. */
export const leaveStation = async (actor: Actor, tree: OrgTree, id: string): Promise<void> => {
  if (!canJoinStation(actor, tree)) throw new AppError(403, 'Only Sales people can leave a station.');
  await prisma.$transaction(async (tx) => {
    const own = await tx.stationAssignment.findUnique({
      where: { stationId_userId: { stationId: id, userId: actor.id } },
      select: { id: true },
    });
    if (!own) return;
    await tx.stationAssignmentProfile.deleteMany({ where: { assignmentId: own.id } });
    await tx.stationAssignment.delete({ where: { id: own.id } });
  });
};

/** Tells the form which pasted names do not match a profile. */
export const validateProfileNames = async (actor: Actor, tree: OrgTree, value: string): Promise<string[]> => {
  if (!canCreateStation(actor, tree)) throw new AppError(403, FORBIDDEN);
  const names = parseProfileNames(value).slice(0, MAX_NAMES);
  if (names.length === 0) return [];
  const found = await findProfiles(names);
  const known = new Set(found.map((p) => p.name.toLowerCase()));
  return names.filter((n) => !known.has(n.toLowerCase()));
};
