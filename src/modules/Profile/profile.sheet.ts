import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { normaliseProfileName } from '../../lib/profileName';
import { refreshMirrorSafely } from '../Sync/kam.mirror';
import { kamSheet, readCurrentTab } from '../Work/work.kamImport';

// ADR 0102 §17: a new profile is added only when the current KAM sheet has its name, and it keeps the sheet's spelling.

type Found = { name: string; orders: number };

const mirrorNames = async (sourceId: string): Promise<Map<string, Found>> => {
  const rows = await prisma.kamRow.groupBy({ by: ['profileName'], where: { sourceId }, _count: { _all: true }, orderBy: { profileName: 'asc' } });
  const out = new Map<string, Found>();
  for (const r of rows) {
    const key = normaliseProfileName(r.profileName);
    if (!key) continue;
    const seen = out.get(key);
    if (!seen) out.set(key, { name: r.profileName.trim().replace(/\s+/g, ' '), orders: r._count._all });
    else seen.orders += r._count._all;
  }
  return out;
};

/** Tests replace these. `saved` is the copy of the current tab in the database; `live` reads the sheet itself first. */
export const profileSheet = {
  saved: async (): Promise<Map<string, Found>> => {
    const source = await kamSheet.currentSource();
    return source ? mirrorNames(source.id) : new Map();
  },
  live: async (): Promise<Map<string, Found>> => {
    const tab = await readCurrentTab();
    await refreshMirrorSafely(tab.source.id, tab.rows, tab.headers.columns);
    return mirrorNames(tab.source.id);
  },
};

export const notInSheet = (names: string[]): string =>
  `${names.join(', ')} ${names.length === 1 ? 'is' : 'are'} not in the KAM sheet. Check the spelling, or add the order to the sheet first.`;

/**
 * The sheet's spelling of each name, by name key. The saved copy answers first; a name it does not have is looked up
 * in the sheet itself, so a row typed a minute ago counts. 400 when the sheet does not have it.
 * ADR 0117: when the sheet cannot be read (no tab for this month, not shared, Google down) the typed name is used.
 */
export const namesInSheet = async (names: string[], opts: { allowMissing?: boolean } = {}): Promise<Map<string, string>> => {
  if (names.length === 0) return new Map();
  let known = await profileSheet.saved();
  const missing = () => names.filter((n) => !known.has(normaliseProfileName(n)));
  if (missing().length > 0) {
    try {
      known = await profileSheet.live();
    } catch (err) {
      console.warn('KAM sheet not readable, profile names kept as typed:', (err as Error).message);
      return new Map(names.map((n) => [normaliseProfileName(n), known.get(normaliseProfileName(n))?.name ?? n]));
    }
  }
  // T-410: the Super Admin and BDT with profile access may add a name the sheet does not have; it keeps the typed spelling.
  if (missing().length > 0 && !opts.allowMissing) throw new AppError(400, notInSheet(missing()));
  if (opts.allowMissing) return new Map(names.map((n) => [normaliseProfileName(n), known.get(normaliseProfileName(n))?.name ?? n.trim().replace(/\s+/g, ' ')]));
  return new Map(names.map((n) => [normaliseProfileName(n), known.get(normaliseProfileName(n))!.name]));
};

/** T-410: is this name in the current KAM tab (saved copy)? For the Add profile hint; never throws on a sheet problem. */
export const sheetHas = async (name: string): Promise<{ found: boolean; name: string | null; inPortal: string | null }> => {
  const key = normaliseProfileName(name);
  if (!key) return { found: false, name: null, inPortal: null };
  // Any current name or old name already in the portal, so the popup can say it before Add.
  const known = await prisma.profileName.findFirst({ where: { key }, select: { profile: { select: { name: true } } } });
  const inPortal = known?.profile.name ?? null;
  try {
    const hit = (await profileSheet.saved()).get(key);
    return { found: !!hit, name: hit?.name ?? null, inPortal };
  } catch {
    return { found: false, name: null, inPortal };
  }
};

// ADR 0122: a rename or delete follows the KAM sheet. The sheet changes first, then the portal.

export const KAM_RENAME_FIRST = 'Change the name in the KAM sheet first, then edit it here.';
export const KAM_REMOVE_FIRST = 'Remove this profile from the KAM sheet first, then delete it here.';
export const KAM_UNREADABLE = "Couldn't read the KAM sheet. Try again.";

const readLive = async (): Promise<Map<string, Found>> => {
  try {
    return await profileSheet.live();
  } catch (err) {
    console.warn('KAM sheet not readable for a profile check:', (err as Error).message);
    throw new AppError(503, KAM_UNREADABLE);
  }
};

export const kamCheck = {
  /** The sheet's spelling of the new name. 409 unless the new name is in the current tab and the old one is gone. */
  rename: async (oldName: string, newName: string): Promise<string> => {
    const sheet = await readLive();
    const found = sheet.get(normaliseProfileName(newName));
    // T-408: say which half is missing.
    if (!found) throw new AppError(409, `${newName.trim()} is not in the KAM sheet. ${KAM_RENAME_FIRST}`);
    if (sheet.has(normaliseProfileName(oldName))) throw new AppError(409, `The KAM sheet still uses ${oldName}. ${KAM_RENAME_FIRST}`);
    return found.name;
  },
  /** 409 while the current tab still has the name or any of its other KAM names. */
  remove: async (names: string[]): Promise<void> => {
    if (await kamCheck.inSheet(names)) throw new AppError(409, KAM_REMOVE_FIRST);
  },
  /** T-408: the current tab still has the name or one of its other KAM names (503 when the sheet cannot be read). */
  inSheet: async (names: string[]): Promise<boolean> => {
    const sheet = await readLive();
    return names.some((n) => sheet.has(normaliseProfileName(n)));
  },
};
