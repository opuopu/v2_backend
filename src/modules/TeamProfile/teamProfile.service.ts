import AppError from '../../errors/AppError';
import { canEditTeamProfiles, canManageAllProfiles, canMoveProfileFrom, canMoveTeamProfiles, isSalesTeam } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import { normaliseProfileName } from '../../lib/profileName';
import { relinkProjects, retryOnNameClash } from '../../lib/profileNames';
import { namesInSheet } from '../Profile/profile.sheet';
import { MAX_NAME_LENGTH } from './teamProfile.validation';

const FORBIDDEN = 'You are not allowed to do this';

export type TeamProfileView = { id: string; name: string; isActive: boolean; stationId: string | null };
export type AddResult = {
  added: { id: string; name: string }[];
  alreadyAssigned: { id: string; name: string; teamName: string }[];
  alreadyHere: { id: string; name: string }[];
  /** ADR 0048: unlinked projects that now point at an added profile. */
  linkedProjects: number;
};
export type MoveResult = { moved: { id: string; name: string }[]; alreadyHere: { id: string; name: string }[]; linkedProjects: number };

const view = { id: true, name: true, isActive: true, stationId: true } as const;

const requireSalesTeam = (tree: OrgTree, teamId: string): void => {
  if (!isSalesTeam(tree, teamId)) throw new AppError(404, 'Sales team not found');
};

/** ADR 0048: split only on commas and new lines, never on spaces; keep the first spelling of each name. */
export const parseProfileNames = (text: string): string[] => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of text.split(/[,\r\n]+/)) {
    const name = raw.trim();
    if (!name) continue;
    if (name.length > MAX_NAME_LENGTH) throw new AppError(400, `A profile name is longer than ${MAX_NAME_LENGTH} characters`);
    const key = normaliseProfileName(name);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out;
};

export const listTeamProfiles = async (actor: Actor, tree: OrgTree, teamId: string): Promise<TeamProfileView[]> => {
  requireSalesTeam(tree, teamId);
  if (!canEditTeamProfiles(actor, tree, teamId)) throw new AppError(403, FORBIDDEN);
  return prisma.profile.findMany({ where: { salesTeamId: teamId }, select: view, orderBy: { name: 'asc' } });
};

export const addTeamProfiles = async (actor: Actor, tree: OrgTree, teamId: string, names: string): Promise<AddResult> => {
  requireSalesTeam(tree, teamId);
  if (!canEditTeamProfiles(actor, tree, teamId)) throw new AppError(403, FORBIDDEN);
  const typed = parseProfileNames(names);
  if (typed.length === 0) throw new AppError(400, 'Enter at least one profile name');

  // ADR 0102 §17: a name the portal does not know yet must be in the KAM sheet.
  const keys = typed.map(normaliseProfileName);
  const have = new Set((await prisma.profileName.findMany({ where: { key: { in: keys } }, select: { key: true } })).map((r) => r.key));
  // T-410: the Super Admin and BDT with profile access may add names the sheet does not have; Sales leads may not.
  const spelling = await namesInSheet(
    typed.filter((n) => !have.has(normaliseProfileName(n))),
    { allowMissing: canManageAllProfiles(actor, tree) },
  );

  // A concurrent add of the same name fails on the unique key; the retry then sees it as already there.
  return retryOnNameClash(() => prisma.$transaction(async (tx) => {
    // Every current name and alias (ADR 0048), so an old name finds its profile.
    const existing = await tx.profileName.findMany({
      select: { key: true, profile: { select: { id: true, name: true, salesTeamId: true, salesTeam: { select: { name: true } } } } },
    });
    const byKey = new Map(existing.map((r) => [r.key, r.profile]));
    const result: AddResult = { added: [], alreadyAssigned: [], alreadyHere: [], linkedProjects: 0 };

    for (const name of typed) {
      const found = byKey.get(normaliseProfileName(name));
      if (!found) {
        const created = await tx.profile.create({ data: { name: spelling.get(normaliseProfileName(name)) ?? name, salesTeamId: teamId }, select: { id: true, name: true } });
        result.added.push(created);
        byKey.set(normaliseProfileName(name), { ...created, salesTeamId: teamId, salesTeam: null });
        result.linkedProjects += await relinkProjects(tx, created.id);
        await writeAudit(tx, {
          entity: 'PROFILE',
          entityId: created.id,
          action: 'PROFILE_ADD',
          actorId: actor.id,
          changes: { before: { salesTeamId: null }, after: { salesTeamId: teamId } },
          meta: { name: created.name, teamId, created: true },
        });
      } else if (found.salesTeamId === teamId) {
        result.alreadyHere.push({ id: found.id, name: found.name });
      } else if (found.salesTeamId !== null) {
        result.alreadyAssigned.push({ id: found.id, name: found.name, teamName: found.salesTeam?.name ?? '' });
      } else {
        await tx.profile.update({ where: { id: found.id }, data: { salesTeamId: teamId, stationId: null } });
        result.added.push({ id: found.id, name: found.name });
        result.linkedProjects += await relinkProjects(tx, found.id);
        await writeAudit(tx, {
          entity: 'PROFILE',
          entityId: found.id,
          action: 'PROFILE_ADD',
          actorId: actor.id,
          changes: { before: { salesTeamId: null }, after: { salesTeamId: teamId } },
          meta: { name: found.name, teamId, created: false },
        });
      }
    }
    return result;
  }));
};

export const moveTeamProfiles = async (actor: Actor, tree: OrgTree, teamId: string, profileIds: string[]): Promise<MoveResult> => {
  requireSalesTeam(tree, teamId);
  if (!canMoveTeamProfiles(actor, tree, teamId)) throw new AppError(403, FORBIDDEN);
  const ids = [...new Set(profileIds)];

  return prisma.$transaction(async (tx) => {
    const found = await tx.profile.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, salesTeamId: true } });
    if (found.length !== ids.length) throw new AppError(404, 'Profile not found');
    const result: MoveResult = { moved: [], alreadyHere: [], linkedProjects: 0 };
    for (const p of found) {
      if (p.salesTeamId === teamId) {
        result.alreadyHere.push({ id: p.id, name: p.name });
        continue;
      }
      // ADR 0048: a Manager moves only out of a team under them as well as into one.
      if (p.salesTeamId !== null && !canMoveProfileFrom(actor, tree, p.salesTeamId)) throw new AppError(403, FORBIDDEN);
      await tx.profile.update({ where: { id: p.id }, data: { salesTeamId: teamId, stationId: null } });
      result.moved.push({ id: p.id, name: p.name });
      result.linkedProjects += await relinkProjects(tx, p.id);
      await writeAudit(tx, {
        entity: 'PROFILE',
        entityId: p.id,
        action: 'PROFILE_MOVE',
        actorId: actor.id,
        changes: { before: { salesTeamId: p.salesTeamId }, after: { salesTeamId: teamId } },
        meta: { name: p.name, fromTeamId: p.salesTeamId, toTeamId: teamId, teamId },
      });
    }
    return result;
  });
};

/** Unassigns only. The profile, its projects, issues and updates stay. */
export const removeTeamProfile = async (
  actor: Actor,
  tree: OrgTree,
  teamId: string,
  profileId: string,
): Promise<{ id: string; name: string }> => {
  requireSalesTeam(tree, teamId);
  if (!canEditTeamProfiles(actor, tree, teamId)) throw new AppError(403, FORBIDDEN);
  return prisma.$transaction(async (tx) => {
    const p = await tx.profile.findUnique({ where: { id: profileId }, select: { id: true, name: true, salesTeamId: true } });
    if (!p || p.salesTeamId !== teamId) throw new AppError(404, 'Profile not found in this team');
    await tx.profile.update({ where: { id: p.id }, data: { salesTeamId: null, stationId: null } });
    await writeAudit(tx, {
      entity: 'PROFILE',
      entityId: p.id,
      action: 'PROFILE_REMOVE',
      actorId: actor.id,
      changes: { before: { salesTeamId: teamId }, after: { salesTeamId: null } },
      meta: { name: p.name, teamId },
    });
    return { id: p.id, name: p.name };
  });
};
