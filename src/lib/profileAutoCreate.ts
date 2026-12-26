import type { Prisma } from '../../generated/prisma/client';
import { writeAudit } from './audit';
import { normaliseProfileName } from './profileName';
import { isUniqueViolation, relinkProjects } from './profileNames';

/**
 * ADR 0127: a project added for a profile name the portal does not know first makes that profile, then the project
 * is linked to it. One helper for the manual add (Import from KAM), the automatic import of every KAM sync and
 * "Sync from KAM" (ADR 0048).
 *
 * - The name is matched by its key against every current and old name (`profile_names`), so another spelling or an
 *   old name reuses the profile that has it.
 * - A name held by a hidden (inactive) profile is never made again: the caller refuses or skips it.
 * - A writer that takes the same name at the same moment wins; its profile is read back (savepoint, so the caller's
 *   transaction survives the unique violation).
 * - A new profile links every project that already uses the name and writes a PROFILE CREATE audit row.
 */

type Db = Prisma.TransactionClient;

export type AutoProfileOptions = {
  /** The Sales team of the person adding it; null (Unassigned) for a sync, the Super Admin and anyone else. */
  salesTeamId: string | null;
  actorId: string | null;
  source: 'sync' | 'manual';
};

export type EnsuredProfile = { status: 'existing' | 'created'; profileId: string; name: string } | { status: 'hidden' };

const ownerOf = async (db: Db, key: string): Promise<EnsuredProfile | null> => {
  const owner = await db.profileName.findUnique({ where: { key }, select: { profileId: true, profile: { select: { name: true, isActive: true } } } });
  if (!owner) return null;
  return owner.profile.isActive ? { status: 'existing', profileId: owner.profileId, name: owner.profile.name } : { status: 'hidden' };
};

export const ensureProfile = async (db: Db, typed: string, opts: AutoProfileOptions): Promise<EnsuredProfile> => {
  const name = typed.trim().replace(/\s+/g, ' ');
  const key = normaliseProfileName(name);
  const known = await ownerOf(db, key);
  if (known) return known;
  await db.$executeRawUnsafe('SAVEPOINT auto_profile');
  let created: { id: string; name: string; salesTeamId: string | null };
  try {
    created = await db.profile.create({ data: { name, salesTeamId: opts.salesTeamId }, select: { id: true, name: true, salesTeamId: true } });
    await db.$executeRawUnsafe('RELEASE SAVEPOINT auto_profile');
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    await db.$executeRawUnsafe('ROLLBACK TO SAVEPOINT auto_profile');
    const winner = await ownerOf(db, key);
    if (!winner) throw err;
    return winner;
  }
  const linkedProjects = await relinkProjects(db, created.id);
  await writeAudit(db, {
    entity: 'PROFILE',
    entityId: created.id,
    action: 'CREATE',
    actorId: opts.actorId,
    changes: { before: null, after: { ...created } },
    meta: { name: created.name, linkedProjects, auto: true, source: opts.source },
  });
  return { status: 'created', profileId: created.id, name: created.name };
};
