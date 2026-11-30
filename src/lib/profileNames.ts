import { Prisma } from '../../generated/prisma/client';
import { projectName } from '../modules/Sync/project.name';
import { normaliseProfileName } from './profileName';

/**
 * ADR 0048: profile names and aliases share one unique key space (`profile_names.key`). The database trigger on
 * `profiles` writes `nameKey` and the `profile_names` row on every insert and rename, so this module only reads
 * the keys, maps the unique violation, re-links projects and refreshes the project names that show a profile.
 */

type Db = Prisma.TransactionClient;

export const NAME_TAKEN = 'A profile with this name already exists';

/** A unique violation from Prisma or from the profiles trigger (SQLSTATE 23505). */
export const isUniqueViolation = (err: unknown): boolean => {
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return true;
  const text = err instanceof Error ? `${err.message} ${String((err as { cause?: unknown }).cause ?? '')}` : '';
  return /23505|unique constraint|already exists/i.test(text);
};

/** Runs `fn` again when a concurrent writer took a name between our read and our write. */
export const retryOnNameClash = async <T>(fn: () => Promise<T>, attempts = 3): Promise<T> => {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (i >= attempts || !isUniqueViolation(err)) throw err;
    }
  }
};

/** The profile that holds this name, as its current name or an alias. */
export const profileIdForName = async (db: Db, name: string): Promise<string | null> =>
  (await db.profileName.findUnique({ where: { key: normaliseProfileName(name) }, select: { profileId: true } }))?.profileId ?? null;

/** Taken when the key belongs to another profile. A profile may take back one of its own old names. */
export const isNameTaken = async (db: Db, name: string, exceptProfileId?: string): Promise<boolean> => {
  const owner = await profileIdForName(db, name);
  return owner !== null && owner !== exceptProfileId;
};

/** Old names, oldest first, without the current one. */
export const aliasesOf = async (db: Db, profileId: string): Promise<string[]> => {
  const rows = await db.profileName.findMany({
    where: { profileId },
    select: { name: true, key: true },
    orderBy: { createdAt: 'asc' },
  });
  const current = await db.profile.findUnique({ where: { id: profileId }, select: { nameKey: true } });
  return rows.filter((r) => r.key !== current?.nameKey).map((r) => r.name);
};

/**
 * Rebuilds the name of every project linked to the profile (`<client> | <profile> | $<total>`) and the copies of
 * it: the project chat's name and `projectName` / `name` / `text` in stored notifications. Returns the number of
 * projects whose name changed.
 */
export const refreshProjectNames = async (db: Db, profileId: string): Promise<number> => {
  const profile = await db.profile.findUnique({ where: { id: profileId }, select: { name: true } });
  if (!profile) return 0;
  const projects = await db.project.findMany({
    where: { profileId },
    select: { id: true, name: true, clientUserId: true, totalValueCents: true },
  });
  const changed = projects
    .map((p) => ({ id: p.id, from: p.name, to: projectName(p.clientUserId, profile.name, p.totalValueCents) }))
    .filter((p) => p.from !== p.to);
  if (changed.length === 0) return 0;

  const ids = changed.map((c) => c.id);
  const froms = changed.map((c) => c.from);
  const tos = changed.map((c) => c.to);
  await db.$executeRaw`
    UPDATE "projects" p SET "name" = v.to_name
    FROM unnest(${ids}::uuid[], ${tos}::text[]) AS v(pid, to_name)
    WHERE p."id" = v.pid`;
  await db.$executeRaw`
    UPDATE "conversations" c SET "name" = v.to_name
    FROM unnest(${ids}::uuid[], ${froms}::text[], ${tos}::text[]) AS v(pid, from_name, to_name)
    WHERE c."projectId" = v.pid AND c."name" = v.from_name`;
  await db.$executeRaw`
    UPDATE "notifications" n SET "payload" = n."payload"
      || jsonb_build_object('projectName', v.to_name)
      || CASE WHEN n."payload" ? 'name' THEN jsonb_build_object('name', v.to_name) ELSE '{}'::jsonb END
      || CASE WHEN n."payload" ? 'text' THEN jsonb_build_object('text', replace(n."payload"->>'text', v.from_name, v.to_name)) ELSE '{}'::jsonb END
    FROM unnest(${ids.map(String)}::text[], ${froms}::text[], ${tos}::text[]) AS v(pid, from_name, to_name)
    WHERE n."payload"->>'projectId' = v.pid AND n."payload"->>'projectName' = v.from_name`;
  return changed.length;
};

/**
 * Links every unlinked project whose sheet profile name matches any of the profile's names or aliases, then
 * refreshes the linked projects' names. Returns how many projects were linked.
 */
export const relinkProjects = async (db: Db, profileId: string): Promise<number> => {
  const linked = await db.$executeRaw`
    UPDATE "projects" p SET "profileId" = ${profileId}::uuid
    WHERE p."profileId" IS NULL
      AND profile_name_key(p."profileName") IN (SELECT "key" FROM "profile_names" WHERE "profileId" = ${profileId}::uuid)`;
  await refreshProjectNames(db, profileId);
  return linked;
};
