import type { Prisma } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import {
  canManageSalesTeamProfiles,
  canPlaceProfile,
  canSeeSalesTeam,
  canSeeUnassignedProfiles,
  isSalesTeam,
  salesTeamScope,
} from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import type { CreateStationInput, PlaceProfileInput, UpdateStationInput } from './profileStation.validation';

// ADR 0025, T-133: a sales team's stations group its profiles by category. Leader and members are labels only:
// nothing here or anywhere else reads them for access.

const FORBIDDEN = 'You are not allowed to do this';
const NAME_TAKEN = 'This team already has a station with this name';
const UNASSIGNED_LIMIT = 200;

type Person = { id: string; fullName: string };
export type StationView = {
  id: string;
  name: string;
  category: string;
  leader: Person | null;
  members: Person[];
  profiles: { id: string; name: string }[];
};

const stationSelect = {
  id: true,
  name: true,
  category: true,
  leader: { select: { id: true, fullName: true } },
  members: { select: { user: { select: { id: true, fullName: true } } } },
  profiles: { where: { isActive: true }, select: { id: true, name: true }, orderBy: { name: 'asc' } },
} as const;

type StationRow = {
  id: string;
  name: string;
  category: string;
  leader: Person | null;
  members: { user: Person }[];
  profiles: { id: string; name: string }[];
};

const toView = (s: StationRow): StationView => ({
  id: s.id,
  name: s.name,
  category: s.category,
  leader: s.leader,
  members: s.members.map((m) => m.user).sort((a, b) => a.fullName.localeCompare(b.fullName)),
  profiles: s.profiles,
});

/** Live members of the team, for the leader and member pickers. */
const teamMembers = async (teamId: string): Promise<Person[]> => {
  const rows = await prisma.membership.findMany({
    where: { unitId: teamId },
    select: { user: { select: { id: true, fullName: true, accountStatus: true, deletedAt: true } } },
  });
  return rows
    .map((r) => r.user)
    .filter((u) => u.accountStatus === 'ACTIVE' && u.deletedAt === null)
    .map((u) => ({ id: u.id, fullName: u.fullName }))
    .sort((a, b) => a.fullName.localeCompare(b.fullName));
};

/** The leader and every member must be live members of the station's team. */
const checkPeople = async (teamId: string, leaderId: string | null | undefined, memberIds: string[] | undefined) => {
  const ids = [...(memberIds ?? []), ...(leaderId ? [leaderId] : [])];
  if (ids.length === 0) return;
  const inTeam = new Set((await teamMembers(teamId)).map((p) => p.id));
  if (leaderId && !inTeam.has(leaderId)) throw new AppError(400, 'The leader must be a member of the team');
  if (ids.some((id) => !inTeam.has(id))) throw new AppError(400, 'Every member must be a member of the team');
};

const nameTaken = async (teamId: string, name: string, exceptId?: string): Promise<boolean> => {
  const found = await prisma.profileStation.findFirst({
    where: {
      salesTeamId: teamId,
      name: { equals: name, mode: 'insensitive' },
      ...(exceptId ? { NOT: { id: exceptId } } : {}),
    },
    select: { id: true },
  });
  return found !== null;
};

const loadStation = async (id: string) => {
  const s = await prisma.profileStation.findUnique({ where: { id }, select: { id: true, salesTeamId: true } });
  if (!s) throw new AppError(404, 'Station not found');
  return s;
};

const stationView = async (id: string): Promise<StationView> => {
  const s = await prisma.profileStation.findUnique({ where: { id }, select: stationSelect });
  if (!s) throw new AppError(404, 'Station not found');
  return toView(s as StationRow);
};

/** The sales teams the person can open here, and every active sales team as a target for a hand-over. */
export const listTeams = async (actor: Actor, tree: OrgTree) => {
  const ids = [...tree.values()].filter((n) => isSalesTeam(tree, n.id)).map((n) => n.id);
  const rows = ids.length
    ? await prisma.orgUnit.findMany({ where: { id: { in: ids } }, select: { id: true, name: true }, orderBy: { name: 'asc' } })
    : [];
  const scope = salesTeamScope(actor, tree);
  const teams = rows
    .filter((t) => scope.all || scope.teamIds.includes(t.id))
    .map((t) => ({ ...t, canManage: canManageSalesTeamProfiles(actor, tree, t.id) }));
  return { teams, allTeams: rows, canSeeUnassigned: canSeeUnassignedProfiles(actor, tree) };
};

/** One team's stations, its profiles, and (for a Lead and above) unassigned profiles to claim. */
export const getBoard = async (actor: Actor, tree: OrgTree, teamId: string, q?: string) => {
  if (!canSeeSalesTeam(actor, tree, teamId)) throw new AppError(403, FORBIDDEN);
  const canManage = canManageSalesTeamProfiles(actor, tree, teamId);
  const nameFilter: Prisma.ProfileWhereInput = q ? { name: { contains: q, mode: 'insensitive' } } : {};

  const [stations, profiles, unassigned, members] = await Promise.all([
    prisma.profileStation.findMany({
      where: { salesTeamId: teamId },
      select: stationSelect,
      orderBy: [{ category: 'asc' }, { name: 'asc' }],
    }),
    prisma.profile.findMany({
      where: { salesTeamId: teamId, isActive: true, ...nameFilter },
      select: { id: true, name: true, stationId: true },
      orderBy: { name: 'asc' },
    }),
    canSeeUnassignedProfiles(actor, tree)
      ? prisma.profile.findMany({
          where: { salesTeamId: null, isActive: true, ...nameFilter },
          select: { id: true, name: true },
          orderBy: { name: 'asc' },
          take: UNASSIGNED_LIMIT,
        })
      : Promise.resolve([]),
    canManage ? teamMembers(teamId) : Promise.resolve([]),
  ]);

  return {
    teamId,
    canManage,
    stations: (stations as StationRow[]).map(toView),
    profiles,
    unassigned,
    teamMembers: members,
  };
};

export const createStation = async (actor: Actor, tree: OrgTree, input: CreateStationInput): Promise<StationView> => {
  if (!canManageSalesTeamProfiles(actor, tree, input.teamId)) throw new AppError(403, FORBIDDEN);
  await checkPeople(input.teamId, input.leaderId, input.memberIds);
  if (await nameTaken(input.teamId, input.name)) throw new AppError(409, NAME_TAKEN);
  const memberIds = [...new Set(input.memberIds ?? [])];
  const created = await prisma.profileStation.create({
    data: {
      salesTeamId: input.teamId,
      name: input.name,
      category: input.category,
      leaderId: input.leaderId ?? null,
      members: { create: memberIds.map((userId) => ({ userId })) },
    },
    select: { id: true },
  });
  return stationView(created.id);
};

export const updateStation = async (
  actor: Actor,
  tree: OrgTree,
  id: string,
  input: UpdateStationInput,
): Promise<StationView> => {
  const station = await loadStation(id);
  if (!canManageSalesTeamProfiles(actor, tree, station.salesTeamId)) throw new AppError(403, FORBIDDEN);
  await checkPeople(station.salesTeamId, input.leaderId, input.memberIds);
  if (input.name !== undefined && (await nameTaken(station.salesTeamId, input.name, id))) {
    throw new AppError(409, NAME_TAKEN);
  }
  const data: Prisma.ProfileStationUncheckedUpdateInput = {};
  if (input.name !== undefined) data.name = input.name;
  if (input.category !== undefined) data.category = input.category;
  if (input.leaderId !== undefined) data.leaderId = input.leaderId;

  await prisma.$transaction(async (tx) => {
    if (Object.keys(data).length > 0) await tx.profileStation.update({ where: { id }, data, select: { id: true } });
    if (input.memberIds !== undefined) {
      await tx.profileStationMember.deleteMany({ where: { stationId: id } });
      const ids = [...new Set(input.memberIds)];
      if (ids.length) await tx.profileStationMember.createMany({ data: ids.map((userId) => ({ stationId: id, userId })) });
    }
  });
  return stationView(id);
};

/** Deleting a station keeps its profiles in the team, with no station. */
export const deleteStation = async (actor: Actor, tree: OrgTree, id: string): Promise<void> => {
  const station = await loadStation(id);
  if (!canManageSalesTeamProfiles(actor, tree, station.salesTeamId)) throw new AppError(403, FORBIDDEN);
  await prisma.$transaction(async (tx) => {
    await tx.profile.updateMany({ where: { stationId: id }, data: { stationId: null } });
    await tx.profileStation.delete({ where: { id } });
  });
};

/**
 * Claim, add to or remove from a station, move to another station, or hand to another team. A station is
 * always in the profile's team. Changing the team is logged with who and when; the profile's projects,
 * issues and updates follow it because visibility reads the profile's current team.
 */
export const placeProfile = async (actor: Actor, tree: OrgTree, profileId: string, input: PlaceProfileInput) => {
  const profile = await prisma.profile.findUnique({
    where: { id: profileId },
    select: { id: true, name: true, salesTeamId: true, stationId: true },
  });
  if (!profile) throw new AppError(404, 'Profile not found');
  if (!canPlaceProfile(actor, tree, profile.salesTeamId, input.salesTeamId)) throw new AppError(403, FORBIDDEN);

  if (input.stationId !== null) {
    // Only someone who runs the receiving team picks one of its stations.
    if (!canManageSalesTeamProfiles(actor, tree, input.salesTeamId)) throw new AppError(403, FORBIDDEN);
    const station = await prisma.profileStation.findUnique({
      where: { id: input.stationId },
      select: { salesTeamId: true },
    });
    if (!station) throw new AppError(404, 'Station not found');
    if (station.salesTeamId !== input.salesTeamId) throw new AppError(400, 'The station belongs to another team');
  }

  const before = { salesTeamId: profile.salesTeamId, stationId: profile.stationId };
  const after = { salesTeamId: input.salesTeamId, stationId: input.stationId };
  if (before.salesTeamId === after.salesTeamId && before.stationId === after.stationId) {
    return { id: profile.id, name: profile.name, ...after };
  }
  const kind =
    before.salesTeamId === null ? 'CLAIM' : before.salesTeamId !== after.salesTeamId ? 'TEAM_MOVE' : 'STATION_MOVE';

  return prisma.$transaction(async (tx) => {
    const updated = await tx.profile.update({
      where: { id: profileId },
      data: after,
      select: { id: true, name: true, salesTeamId: true, stationId: true },
    });
    await writeAudit(tx, {
      entity: 'PROFILE',
      entityId: profileId,
      action: 'UPDATE',
      actorId: actor.id,
      changes: { before, after },
      meta: { kind },
    });
    return updated;
  });
};
