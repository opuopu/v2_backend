import { z } from 'zod';
import { canManageAllProfiles, isSalesTeam } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import { normaliseProfileName } from '../../lib/profileName';
import {
  isUniqueViolation,
  NAME_TAKEN,
  relinkProjects,
} from '../../lib/profileNames';
import { profileSheet } from './profile.sheet';

// ADR 0122: add profiles from a CSV (profile_name, sales_team, kam_names). The browser reads the file and sends the
// rows; a dry run answers what would happen, the second call does it. An existing name only gets its Sales team.

export const MAX_IMPORT_ROWS = 500;
const FORBIDDEN = 'You are not allowed to do this';

const text = (max: number) => z.string().max(max).default('');
export const importBodySchema = z.object({
  rows: z
    .array(
      z.object({
        profileName: text(200),
        salesTeam: text(200),
        kamNames: z.array(z.string().max(200)).max(20).default([]),
      }),
    )
    .min(1)
    .max(MAX_IMPORT_ROWS, `Up to ${MAX_IMPORT_ROWS} rows at a time.`),
  dryRun: z.boolean().default(true),
});
export type ImportBody = z.infer<typeof importBodySchema>;

export type ImportSkip = { row: number; name: string; reason: string };
export type ImportResult = {
  dryRun: boolean;
  /** New profiles. */
  add: { row: number; name: string; team: string | null; kamNames: string[] }[];
  /** Existing profiles whose Sales team changes. */
  teamChanges: {
    row: number;
    name: string;
    fromTeam: string | null;
    toTeam: string;
  }[];
  skipped: ImportSkip[];
};

const tidy = (s: string) => s.trim().replace(/\s+/g, ' ');

type Planned = {
  add: (ImportResult['add'][number] & { teamId: string | null })[];
  change: (ImportResult['teamChanges'][number] & {
    id: string;
    teamId: string;
  })[];
  skipped: ImportSkip[];
};

/** The sheet's spelling of each name key; the saved copy first, then the sheet itself (a failure keeps the saved copy). */
const sheetNames = async (keys: string[]) => {
  let known = await profileSheet.saved();
  if (keys.some((k) => !known.has(k))) {
    try {
      known = await profileSheet.live();
    } catch (err) {
      console.warn(
        'KAM sheet not readable for the profile import:',
        (err as Error).message,
      );
      return null;
    }
  }
  return known;
};

const plan = async (
  tree: OrgTree,
  rows: ImportBody['rows'],
): Promise<Planned> => {
  const teams = new Map<string, { id: string; name: string }>();
  const units = await prisma.orgUnit.findMany({
    where: { type: 'TEAM', isActive: true },
    select: { id: true, name: true },
  });
  for (const u of units)
    if (isSalesTeam(tree, u.id)) teams.set(u.name.trim().toLowerCase(), u);

  const allKeys = rows
    .flatMap((r) => [r.profileName, ...r.kamNames].map(normaliseProfileName))
    .filter(Boolean);
  const owners = new Map(
    (
      await prisma.profileName.findMany({
        where: { key: { in: allKeys } },
        select: { key: true, profileId: true },
      })
    ).map((r) => [r.key, r.profileId]),
  );
  const existing = new Map(
    (
      await prisma.profile.findMany({
        where: { id: { in: [...new Set(owners.values())] } },
        select: {
          id: true,
          name: true,
          isActive: true,
          salesTeamId: true,
          salesTeam: { select: { name: true } },
        },
      })
    ).map((p) => [p.id, p]),
  );

  const out: Planned = { add: [], change: [], skipped: [] };
  const seen = new Set<string>();
  const fresh: { i: number; key: string }[] = [];
  rows.forEach((r, i) => {
    const row = i + 2; // row 1 is the header
    const name = tidy(r.profileName);
    const key = normaliseProfileName(name);
    const skip = (reason: string) => out.skipped.push({ row, name, reason });
    if (!key) return skip('Empty name');
    const kamNames = [...new Set(r.kamNames.map(tidy).filter(Boolean))].filter(
      (n) => normaliseProfileName(n) !== key,
    );
    const keys = [key, ...kamNames.map(normaliseProfileName)];
    if (keys.some((k) => seen.has(k))) return skip('Duplicate in file');
    keys.forEach((k) => seen.add(k));
    const teamText = tidy(r.salesTeam);
    const team = teamText ? teams.get(teamText.toLowerCase()) : undefined;
    if (teamText && !team) return skip(`Unknown Sales team "${teamText}"`);
    const ownerId = owners.get(key);
    const other = kamNames.find((n) => {
      const o = owners.get(normaliseProfileName(n));
      return o !== undefined && o !== ownerId;
    });
    if (other) return skip(`"${other}" belongs to another profile`);
    const found = ownerId ? existing.get(ownerId) : undefined;
    if (found) {
      // An existing name: only its Sales team changes (a hidden one comes back).
      if (team && (team.id !== found.salesTeamId || !found.isActive))
        out.change.push({
          row,
          id: found.id,
          name: found.name,
          fromTeam: found.salesTeam?.name ?? null,
          toTeam: team.name,
          teamId: team.id,
        });
      return;
    }
    out.add.push({
      row,
      name,
      team: team?.name ?? null,
      teamId: team?.id ?? null,
      kamNames,
    });
    fresh.push({ i: out.add.length - 1, key });
  });

  // ADR 0102 §17: a new profile only when the KAM sheet has its name, in the sheet's spelling.
  if (fresh.length) {
    const sheet = await sheetNames(fresh.map((f) => f.key));
    if (sheet) {
      const drop = new Set<number>();
      for (const f of fresh) {
        const s = sheet.get(f.key);
        if (s) out.add[f.i].name = s.name;
        else drop.add(f.i);
      }
      for (const i of drop)
        out.skipped.push({
          row: out.add[i].row,
          name: out.add[i].name,
          reason: 'Not in the KAM sheet',
        });
      out.add = out.add.filter((_, i) => !drop.has(i));
    }
  }
  out.skipped.sort((a, b) => a.row - b.row);
  return out;
};

/** POST /profiles/import. Super Admin or a BDT member with profile access. */
export const importProfiles = async (
  actor: Actor,
  tree: OrgTree,
  body: ImportBody,
): Promise<ImportResult> => {
  if (!canManageAllProfiles(actor, tree)) throw new AppError(403, FORBIDDEN);
  const p = await plan(tree, body.rows);
  const result: ImportResult = {
    dryRun: body.dryRun,
    add: p.add.map(({ row, name, team, kamNames }) => ({
      row,
      name,
      team,
      kamNames,
    })),
    teamChanges: p.change.map(({ row, name, fromTeam, toTeam }) => ({
      row,
      name,
      fromTeam,
      toTeam,
    })),
    skipped: p.skipped,
  };
  if (body.dryRun || (p.add.length === 0 && p.change.length === 0))
    return result;

  await prisma
    .$transaction(
      async (tx) => {
        for (const a of p.add) {
          const created = await tx.profile.create({
            data: { name: a.name, salesTeamId: a.teamId },
            select: { id: true, name: true },
          });
          if (a.kamNames.length)
            await tx.profileName.createMany({
              data: a.kamNames.map((n) => ({
                profileId: created.id,
                name: n,
                key: normaliseProfileName(n),
              })),
            });
          const linkedProjects = await relinkProjects(tx, created.id);
          await writeAudit(tx, {
            entity: 'PROFILE',
            entityId: created.id,
            action: 'CREATE',
            actorId: actor.id,
            changes: {
              before: null,
              after: {
                name: created.name,
                salesTeamId: a.teamId,
                kamNames: a.kamNames,
              },
            },
            meta: {
              name: created.name,
              teamId: a.teamId,
              linkedProjects,
              source: 'csv',
            },
          });
        }
        for (const c of p.change) {
          const before = await tx.profile.findUniqueOrThrow({
            where: { id: c.id },
            select: { salesTeamId: true },
          });
          await tx.profile.update({
            where: { id: c.id },
            data: {
              salesTeamId: c.teamId,
              isActive: true,
              ...(before.salesTeamId !== c.teamId ? { stationId: null } : {}),
            },
          });
          await relinkProjects(tx, c.id);
          await writeAudit(tx, {
            entity: 'PROFILE',
            entityId: c.id,
            action: 'PROFILE_MOVE',
            actorId: actor.id,
            changes: {
              before: { salesTeamId: before.salesTeamId },
              after: { salesTeamId: c.teamId },
            },
            meta: {
              name: c.name,
              fromTeamId: before.salesTeamId,
              toTeamId: c.teamId,
              teamId: c.teamId,
              source: 'csv',
            },
          });
        }
      },
      { timeout: 60_000 },
    )
    .catch((err) => {
      if (isUniqueViolation(err)) throw new AppError(409, NAME_TAKEN);
      throw err;
    });
  return result;
};
