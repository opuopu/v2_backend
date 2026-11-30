import type { Prisma } from '../../../generated/prisma/client';
import { ancestorsOf } from '../../authz/rules';
import { getOrgTree } from '../../authz/orgTree';
import { findHeaders } from '../../lib/google/headers';
import { prisma } from '../../lib/prisma';
import { queueFanout } from '../Notification/notification.fanout';
import { NOTIFICATION_TYPE } from '../Notification/notification.constant';
import { notifyNow } from '../Notification/notification.service';
import { syncProjectGroupSafely } from '../Conversation/projectGroup';
import { linkIssues } from '../Issue/issue.link';
import { BULK_NOTICE_OVER, projectNotice, teamSummaryNotice, type WorkNoticeInput } from '../Work/work.notify';
import { normaliseAliasText } from '../TeamAlias/teamAlias.utils';
import { planSync, type ExistingProject } from './kam.plan';
import { hashOfRow, type Lookups } from './kam.row';
import { formatAmount, projectKeyOf, projectName } from './project.name';
import { normaliseProfileName } from '../../lib/profileName';
import { isUniqueViolation, relinkProjects } from '../../lib/profileNames';

/** ADR 0043: a project placed with a team (new row or team filled in) notifies that Operation side; no actor. */
const newProjectNotice = (teamId: string, name: string): WorkNoticeInput => ({
  type: NOTIFICATION_TYPE.PROJECT_TEAM_CHANGED,
  to: ['OPERATION'],
  fromSide: null,
  actorId: null,
  popup: true,
  extra: { toTeamId: teamId, message: `New project assigned: ${name}` },
});

export type SyncTrigger = 'SCHEDULE' | 'MANUAL' | 'PROJECT';

/** What one run did. T-170 returns this to the refresh endpoints. */
export type SyncResult = {
  ok: boolean;
  created: number;
  filled: number;
  rowsRead: number;
  errors: number;
  /** ADR 0048: profiles created with no sales team because the sheet named them. */
  newProfiles?: number;
  message: string | null;
};

export type SyncOutcome =
  | { status: 'no-source' }
  | ({ status: 'failed' } & SyncResult & { message: string })
  | ({ status: 'done' } & SyncResult);

export type SyncDeps = {
  readTab: (spreadsheetId: string, tabName: string) => Promise<string[][]>;
  now?: () => Date;
};

export type RunOptions = { trigger?: SyncTrigger; userId?: string | null };

/** One run at a time, across the cron job and manual refreshes (ADR 0035). */
/** Also taken by the portal's manual maintenance create (ADR 0040), so the two never make the same project. */
export const SYNC_LOCK_KEY = 7351000169;

const empty: SyncResult = { ok: false, created: 0, filled: 0, rowsRead: 0, errors: 0, message: null };

const logRun = async (startedAt: Date, finishedAt: Date, opts: RunOptions, result: SyncResult): Promise<void> => {
  try {
    await prisma.syncRun.create({
      data: {
        startedAt,
        finishedAt,
        trigger: opts.trigger ?? 'SCHEDULE',
        userId: opts.userId ?? null,
        ok: result.ok,
        rowsRead: result.rowsRead,
        created: result.created,
        filled: result.filled,
        errors: result.errors,
        message: result.message,
      },
    });
  } catch (err) {
    console.error('Writing the sync log failed', (err as Error).message);
  }
};

/** A new error is saved and told to Super Admin once; the same error on the next run stays quiet. */
const recordFailure = async (
  source: { id: string; lastError: string | null },
  message: string,
  startedAt: Date,
  now: Date,
  opts: RunOptions,
  partial: Partial<SyncResult> = {},
): Promise<SyncOutcome> => {
  if (source.lastError !== message) {
    await prisma.sheetSource.update({ where: { id: source.id }, data: { lastError: message } });
    const admins = await prisma.user.findMany({
      where: { systemRole: 'SUPER_ADMIN', accountStatus: 'ACTIVE', deletedAt: null },
      select: { id: true },
    });
    await notifyNow(
      admins.map((a) => a.id),
      NOTIFICATION_TYPE.SYNC_ERROR,
      { sourceId: source.id, message },
    );
  }
  const result: SyncResult = { ...empty, ...partial, ok: false, message };
  await logRun(startedAt, now, opts, result);
  return { status: 'failed', ...result, message };
};

const loadLookups = async (): Promise<Lookups> => {
  const tree = await getOrgTree();
  const [users, aliases, units] = await Promise.all([
    prisma.user.findMany({
      where: { deletedAt: null, accountStatus: 'ACTIVE' },
      select: { id: true, employeeId: true },
    }),
    prisma.teamAlias.findMany({ select: { text: true, teamId: true } }),
    prisma.orgUnit.findMany({ where: { type: 'TEAM', isActive: true }, select: { id: true, name: true } }),
  ]);
  const teamNames = new Map<string, { teamId: string; serviceLineId: string | null } | 'AMBIGUOUS'>();
  for (const u of units) {
    const node = tree.get(u.id);
    if (!node || node.type !== 'TEAM' || !node.isActive || !u.name) continue;
    const key = normaliseAliasText(u.name);
    teamNames.set(
      key,
      teamNames.has(key) ? 'AMBIGUOUS' : { teamId: u.id, serviceLineId: ancestorsOf(tree, u.id).find((n) => n.type === 'SERVICE_LINE')?.id ?? null },
    );
  }
  return {
    employees: new Map(users.map((u) => [u.employeeId.trim().toLowerCase(), u.id])),
    aliases: new Map(
      aliases.map((a) => [
        a.text,
        {
          teamId: a.teamId,
          serviceLineId: ancestorsOf(tree, a.teamId).find((n) => n.type === 'SERVICE_LINE')?.id ?? null,
        },
      ]),
    ),
    teamNames,
    profiles: new Map(),
  };
};

/**
 * ADR 0048: every name and alias of an active profile, the current name per profile for project names, and the
 * keys held by inactive profiles (never linked, never created again).
 */
type ProfileLookups = { byKey: Map<string, string>; nameById: Map<string, string>; inactiveKeys: Set<string> };

const loadProfiles = async (db: Prisma.TransactionClient): Promise<ProfileLookups> => {
  const rows = await db.profileName.findMany({ select: { key: true, profileId: true, profile: { select: { name: true, isActive: true } } } });
  const out: ProfileLookups = { byKey: new Map(), nameById: new Map(), inactiveKeys: new Set() };
  for (const r of rows) {
    if (!r.profile.isActive) {
      out.inactiveKeys.add(r.key);
      continue;
    }
    out.byKey.set(r.key, r.profileId);
    out.nameById.set(r.profileId, r.profile.name);
  }
  return out;
};

/**
 * ADR 0048: a sheet profile name the portal does not know becomes a profile with no sales team (Unassigned),
 * once per run, and every project that already uses that name is linked. A name another writer takes at the
 * same moment is read back instead (savepoint, so the sync transaction survives). Returns how many were made.
 */
const createUnknownProfiles = async (db: Prisma.TransactionClient, names: string[], lk: ProfileLookups): Promise<number> => {
  let made = 0;
  for (const name of names) {
    const key = normaliseProfileName(name);
    if (lk.byKey.has(key) || lk.inactiveKeys.has(key)) continue;
    await db.$executeRawUnsafe('SAVEPOINT kam_profile');
    try {
      const created = await db.profile.create({ data: { name }, select: { id: true, name: true } });
      await db.$executeRawUnsafe('RELEASE SAVEPOINT kam_profile');
      lk.byKey.set(key, created.id);
      lk.nameById.set(created.id, created.name);
      await relinkProjects(db, created.id);
      made++;
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      await db.$executeRawUnsafe('ROLLBACK TO SAVEPOINT kam_profile');
      const owner = await db.profileName.findUnique({ where: { key }, select: { profileId: true, profile: { select: { name: true, isActive: true } } } });
      if (owner?.profile.isActive) {
        lk.byKey.set(key, owner.profileId);
        lk.nameById.set(owner.profileId, owner.profile.name);
      } else lk.inactiveKeys.add(key);
    }
  }
  return made;
};

export const runKamSync = async (deps: SyncDeps, opts: RunOptions = {}): Promise<SyncOutcome> => {
  const source = await prisma.sheetSource.findFirst({ where: { isCurrent: true } });
  if (!source) return { status: 'no-source' };
  return syncSource(source, deps, opts, true);
};

/**
 * Syncs one registered older tab once (ADR 0027). It never touches isCurrent and never changes a status:
 * status follows the current tab only. A key already known stays as it is apart from fill-blanks.
 */
export const runOlderSync = async (sourceId: string, deps: SyncDeps, opts: RunOptions = {}): Promise<SyncOutcome> => {
  const source = await prisma.sheetSource.findUnique({ where: { id: sourceId } });
  if (!source || source.isCurrent) return { status: 'no-source' };
  return syncSource(source, deps, { trigger: 'MANUAL', ...opts }, false);
};

type Source = { id: string; spreadsheetId: string; tabName: string; lastError: string | null };

export const syncSource = async (source: Source, deps: SyncDeps, opts: RunOptions, statusFollows: boolean): Promise<SyncOutcome> => {
  const clock = deps.now ?? (() => new Date());
  const startedAt = clock();
  const now = startedAt;

  let rows: string[][];
  try {
    rows = await deps.readTab(source.spreadsheetId, source.tabName);
  } catch (err) {
    return recordFailure(source, (err as Error).message, startedAt, clock(), opts);
  }

  const headers = findHeaders(rows[0] ?? []);
  if (!headers.ok) {
    return recordFailure(source, `Missing required column(s): ${headers.missing.join(', ')}`, startedAt, clock(), opts);
  }

  const lookups = await loadLookups();
  const tree = await getOrgTree();
  const { clientUserId: clientAt, profileName: profileAt } = headers.columns.required;
  const usable = rows
    .slice(1)
    .map((r) => ({ c: (r[clientAt] ?? '').trim(), p: (r[profileAt] ?? '').trim() }))
    .filter((x) => x.c && x.p);
  const keys = [...new Set(usable.map((x) => projectKeyOf(x.c, x.p)))];
  const sheetProfileNames = [...new Set(usable.map((x) => x.p))];

  const publishers: (() => Promise<void>)[] = [];
  const groupIds = new Set<string>();
  const changedTeams = new Set<string>();
  // New projects (and projects whose team was just filled in) per Operation team, for the notices.
  const newByTeam = new Map<string, { id: string; name: string }[]>();
  const placed = (teamId: string, id: string, name: string) => newByTeam.set(teamId, [...(newByTeam.get(teamId) ?? []), { id, name }]);
  let result: SyncResult = { ...empty };

  try {
    result = await prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`select pg_advisory_xact_lock(${SYNC_LOCK_KEY})`;

        const profiles = await loadProfiles(tx);
        const newProfiles = await createUnknownProfiles(tx, sheetProfileNames, profiles);
        const lookupsNow: Lookups = { ...lookups, profiles: profiles.byKey };
        // ADR 0048: a linked project shows the portal profile name; an unlinked one the sheet text.
        const shown = (profileId: string | null | undefined, sheetName: string) => (profileId && profiles.nameById.get(profileId)) || sheetName;

        const found = await tx.project.findMany({
          where: { projectKey: { in: keys } },
          orderBy: { createdAt: 'asc' },
        });
        const existing = new Map<string, ExistingProject>();
        for (const p of found) if (!existing.has(p.projectKey)) existing.set(p.projectKey, p);

        const plan = planSync(rows, headers, lookupsNow, existing, { statusFollows });

        // Order Number is unique; a number another project already holds is left empty on the new one.
        const wanted = plan.creates.map((c) => c.row.orderNumber).filter((n): n is string => n !== null);
        const taken = new Set(
          (await tx.project.findMany({ where: { orderNumber: { in: wanted } }, select: { orderNumber: true } })).map((p) => p.orderNumber),
        );

        for (const c of plan.creates) {
          const r = c.row;
          const orderNumber = r.orderNumber && !taken.has(r.orderNumber) ? r.orderNumber : null;
          if (orderNumber) taken.add(orderNumber);
          const created = await tx.project.create({
            data: {
              orderNumber,
              projectKey: r.projectKey,
              name: projectName(r.clientUserId, shown(r.profileId, r.profileName), r.totalValueCents),
              totalValueCents: r.totalValueCents,
              sourceId: source.id,
              sheetRow: c.sheetRow,
              rowHash: hashOfRow(r),
              salesPersonId: r.salesPersonId,
              salesEmployeeId: r.salesEmployeeId,
              salesTeamText: r.salesTeamText,
              orderDate: r.orderDate,
              profileName: r.profileName,
              profileId: r.profileId,
              clientUserId: r.clientUserId,
              orderLink: r.orderLink,
              instructionUrl: r.instructionUrl,
              category: r.category,
              deliveredBy: r.deliveredBy,
              teamId: r.team?.teamId ?? null,
              serviceLineId: r.team?.serviceLineId ?? null,
              status: c.status,
              valueCents: r.valueCents,
              deadlineAt: r.deadlineAt,
              lastSyncedAt: now,
              workActivityAt: now,
            },
            select: { id: true },
          });
          groupIds.add(created.id);
          if (r.team) {
            changedTeams.add(r.team.teamId);
            // ADR 0043: a new project with a team tells that team's whole side (sent below, ADR 0046).
            placed(r.team.teamId, created.id, projectName(r.clientUserId, shown(r.profileId, r.profileName), r.totalValueCents));
          }
        }

        let filled = 0;
        for (const u of plan.updates) {
          const p = u.existing;
          const data: Prisma.ProjectUncheckedUpdateInput = { ...u.fill, lastSyncedAt: now };
          if (u.fill.orderNumber) {
            const clash = await tx.project.findFirst({ where: { orderNumber: u.fill.orderNumber }, select: { id: true } });
            if (clash) delete data.orderNumber;
          }
          let active = false;
          const linkedProfile = (u.fill.profileId as string | undefined) ?? p.profileId;
          if (u.fill.profileId) data.name = projectName(p.clientUserId, shown(linkedProfile, p.profileName), p.totalValueCents);
          if (u.status) {
            data.status = u.status;
            await tx.workEvent.create({ data: { projectId: p.id, type: 'KAM_STATUS', meta: { from: p.status, to: u.status }, createdAt: now } });
            active = true;
          }
          if (u.totalValueCents !== null) {
            const amount = formatAmount(u.totalValueCents);
            data.totalValueCents = u.totalValueCents;
            data.name = projectName(p.clientUserId, shown(linkedProfile, p.profileName), u.totalValueCents);
            await tx.workEvent.create({ data: { projectId: p.id, type: 'AMOUNT_ADDED', meta: { amount }, createdAt: now } });
            active = true;
          }
          let name = data.name as string | undefined;
          let teamFilled: string | null = null;
          if (u.team) {
            const unit = await tx.orgUnit.findUnique({ where: { id: u.team.teamId }, select: { name: true } });
            data.teamId = u.team.teamId;
            data.serviceLineId = u.team.serviceLineId;
            data.deliveredBy = p.deliveredBy ?? u.team.deliveredBy;
            await tx.workEvent.create({
              data: { projectId: p.id, type: 'TEAM_ASSIGNED', meta: { teamId: u.team.teamId, teamName: unit?.name ?? '' }, createdAt: now },
            });
            name ??= p.name;
            teamFilled = u.team.teamId;
            groupIds.add(p.id);
            changedTeams.add(u.team.teamId);
            active = true;
          }
          if (active) data.workActivityAt = now;
          await tx.project.update({ where: { id: p.id }, data });
          if (teamFilled) placed(teamFilled, p.id, name ?? p.name);
          filled++;
        }

        // ADR 0046: more than 5 new projects for one team in this run send that team one summary; otherwise one each.
        for (const [teamId, projects] of newByTeam) {
          if (projects.length > BULK_NOTICE_OVER) {
            const unit = await tx.orgUnit.findUnique({ where: { id: teamId }, select: { name: true } });
            publishers.push((await teamSummaryNotice(tx, tree, { id: teamId, name: unit?.name ?? 'your team' }, projects.length, now)).publish);
            continue;
          }
          for (const np of projects) publishers.push((await projectNotice(tx, tree, np.id, newProjectNotice(teamId, np.name), now)).publish);
        }

        // Seen again: stamp the sync time. Gone from the tab: marked only, never deleted or hidden.
        await tx.project.updateMany({ where: { projectKey: { in: keys }, notInSheetAt: { not: null } }, data: { notInSheetAt: null } });
        await tx.project.updateMany({
          where: { sourceId: source.id, notInSheetAt: null, projectKey: { notIn: keys } },
          data: { notInSheetAt: now },
        });

        for (const i of plan.issues) {
          const where = { sourceId_sheetRow_reason: { sourceId: source.id, sheetRow: i.sheetRow, reason: i.reason } };
          const fields = { orderNumber: i.orderNumber, detail: i.detail, rawRow: { cells: i.rawRow, employeeId: i.employeeId }, resolvedAt: null };
          await tx.syncIssue.upsert({
            where,
            create: { sourceId: source.id, sheetRow: i.sheetRow, reason: i.reason, ...fields },
            update: fields,
          });
        }
        // Rows that no longer fail are resolved.
        const open = await tx.syncIssue.findMany({
          where: { sourceId: source.id, resolvedAt: null },
          select: { id: true, sheetRow: true, reason: true },
        });
        const stillFailing = new Set(plan.issues.map((i) => `${i.sheetRow}:${i.reason}`));
        const resolvedIds = open.filter((o) => !stillFailing.has(`${o.sheetRow}:${o.reason}`)).map((o) => o.id);
        if (resolvedIds.length > 0) {
          await tx.syncIssue.updateMany({ where: { id: { in: resolvedIds } }, data: { resolvedAt: now } });
        }

        await tx.sheetSource.update({ where: { id: source.id }, data: { lastSyncAt: now, lastError: null } });
        return {
          ok: true,
          created: plan.creates.length,
          filled,
          rowsRead: plan.rowsRead,
          errors: plan.issues.length,
          newProfiles,
          // ADR 0048: the sync log counts profiles the sheet named that the portal did not know.
          message: newProfiles > 0 ? `${newProfiles} new unassigned profile${newProfiles === 1 ? '' : 's'}` : null,
        };
      },
      { timeout: 60_000, maxWait: 60_000 },
    );
  } catch (err) {
    return recordFailure(source, (err as Error).message, startedAt, clock(), opts);
  }

  await logRun(startedAt, clock(), opts, result);
  await Promise.all(publishers.map((publish) => publish()));
  if (changedTeams.size > 0) {
    const unitIds = [...changedTeams];
    const members = await prisma.membership.findMany({ where: { unitId: { in: unitIds } }, select: { userId: true, unitId: true } });
    for (const teamId of changedTeams) {
      await queueFanout({ userIds: members.filter((m) => m.unitId === teamId).map((m) => m.userId), event: { type: 'projects_changed', teamId } });
    }
  }
  // New projects get their group, and a project that just got its team gets the team's people.
  try {
    for (const id of groupIds) await syncProjectGroupSafely(id);
  } catch (err) {
    console.error('Creating project groups after a sync failed', err);
  }
  // Issues raised before their project arrived attach themselves now. A failure here never fails the sync.
  try {
    await linkIssues();
  } catch (err) {
    console.error('Linking issues after a sync failed', err);
  }
  return { status: 'done', ...result };
};
