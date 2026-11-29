import { ancestorsOf } from '../../authz/rules';
import { getOrgTree } from '../../authz/orgTree';
import { findHeaders } from '../../lib/google/headers';
import { prisma } from '../../lib/prisma';
import { broadcast } from '../../lib/realtime';
import { NOTIFICATION_TYPE } from '../Notification/notification.constant';
import { notify, notifyNow } from '../Notification/notification.service';
import { writeAudit } from '../../lib/audit';
import { syncProjectGroupSafely } from '../Conversation/projectGroup';
import { linkIssues } from '../Issue/issue.link';
import { normaliseAliasText } from '../TeamAlias/teamAlias.utils';
import { planSync, type ExistingProject, type Plan } from './kam.plan';
import type { Lookups } from './kam.row';

export type SyncOutcome =
  | { status: 'no-source' }
  | { status: 'failed'; message: string }
  | { status: 'done'; written: number; unchanged: number; issues: number; teamChanges: Plan['teamChanges'] };

export type SyncDeps = {
  readTab: (spreadsheetId: string, tabName: string) => Promise<string[][]>;
  now?: () => Date;
};

/** A new error is saved and told to Super Admin once; the same error on the next run stays quiet. */
const recordFailure = async (source: { id: string; lastError: string | null }, message: string): Promise<SyncOutcome> => {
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
  return { status: 'failed', message };
};

const loadLookups = async (): Promise<Lookups> => {
  const tree = await getOrgTree();
  const [users, aliases, profiles, units] = await Promise.all([
    prisma.user.findMany({
      where: { deletedAt: null, accountStatus: 'ACTIVE' },
      select: { id: true, employeeId: true },
    }),
    prisma.teamAlias.findMany({ select: { text: true, teamId: true } }),
    prisma.profile.findMany({ where: { isActive: true }, select: { id: true, name: true } }),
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
    profiles: new Map(profiles.map((p) => [p.name, p.id])),
  };
};

/** One event per changed team, to its members and to the members of its service line. */
const publishChangedTeams = async (plan: Plan): Promise<void> => {
  const teams = new Map<string, string>();
  for (const w of plan.writes) teams.set(w.project.teamId, w.project.serviceLineId);
  if (teams.size === 0) return;
  const unitIds = [...new Set([...teams.keys(), ...teams.values()])];
  const members = await prisma.membership.findMany({ where: { unitId: { in: unitIds } }, select: { userId: true, unitId: true } });
  for (const [teamId, serviceLineId] of teams) {
    const users = members.filter((m) => m.unitId === teamId || m.unitId === serviceLineId).map((m) => m.userId);
    await broadcast(users, { type: 'projects_changed', teamId });
  }
};

export const runKamSync = async (deps: SyncDeps): Promise<SyncOutcome> => {
  const source = await prisma.sheetSource.findFirst({ where: { isCurrent: true } });
  if (!source) return { status: 'no-source' };
  return syncSource(source, deps, false);
};

/**
 * Syncs one registered older tab once (ADR 0027). It never touches isCurrent. An order already known from another
 * tab is left as that tab has it, and only orders that came from this tab can be marked "not in sheet".
 */
export const runOlderSync = async (sourceId: string, deps: SyncDeps): Promise<SyncOutcome> => {
  const source = await prisma.sheetSource.findUnique({ where: { id: sourceId } });
  if (!source || source.isCurrent) return { status: 'no-source' };
  return syncSource(source, deps, true);
};

type Source = { id: string; spreadsheetId: string; tabName: string; lastError: string | null };

const syncSource = async (source: Source, deps: SyncDeps, older: boolean): Promise<SyncOutcome> => {
  const now = (deps.now ?? (() => new Date()))();

  let rows: string[][];
  try {
    rows = await deps.readTab(source.spreadsheetId, source.tabName);
  } catch (err) {
    return recordFailure(source, (err as Error).message);
  }

  const headers = findHeaders(rows[0] ?? []);
  if (!headers.ok) {
    return recordFailure(source, `Missing required column(s): ${headers.missing.join(', ')}`);
  }

  const lookups = await loadLookups();
  const numbers = rows
    .slice(1)
    .map((r) => (r[headers.columns.required.orderNumber] ?? '').trim())
    .filter(Boolean);
  const found = await prisma.project.findMany({
    where: { orderNumber: { in: numbers } },
    select: { id: true, orderNumber: true, rowHash: true, teamId: true, sourceId: true, sheetRow: true, notInSheetAt: true },
  });
  const existing = new Map<string, ExistingProject>(found.map((p) => [p.orderNumber, p]));

  const plan = planSync(rows, headers, lookups, existing, source.id);
  if (older) {
    // An order that came from another tab stays as that tab has it: no rewrite, no team change.
    const foreign = new Set(found.filter((p) => p.sourceId !== source.id).map((p) => p.orderNumber));
    plan.writes = plan.writes.filter((w) => !foreign.has(w.project.orderNumber));
    plan.teamChanges = plan.teamChanges.filter((c) => !foreign.has(c.orderNumber));
  }

  // The new team's Leader and Co-leader hear about a project that moved to them (KAM-22).
  const newTeamIds = [...new Set(plan.teamChanges.map((c) => c.toTeamId))];
  const leaders =
    newTeamIds.length === 0
      ? []
      : await prisma.membership.findMany({
          where: { unitId: { in: newTeamIds }, position: { in: ['HEAD', 'DEPUTY'] } },
          select: { userId: true, unitId: true },
        });
  const publishers: (() => Promise<void>)[] = [];

  await prisma.$transaction(
    async (tx) => {
      for (const { project, sheetRow, existingId } of plan.writes) {
        const data = { ...project, sourceId: source.id, sheetRow, lastSyncedAt: now, notInSheetAt: null };
        if (existingId) await tx.project.update({ where: { id: existingId }, data });
        else await tx.project.create({ data });
      }
      if (plan.unchangedOrderNumbers.length > 0) {
        await tx.project.updateMany({
          where: { orderNumber: { in: plan.unchangedOrderNumbers } },
          data: { lastSyncedAt: now },
        });
      }
      // Gone from the tab: marked, never deleted.
      await tx.project.updateMany({
        where: { sourceId: source.id, notInSheetAt: null, orderNumber: { notIn: [...plan.seenOrderNumbers] } },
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

      // A project that moved team loses its old assignees; the new Leader is told.
      for (const change of plan.teamChanges) {
        const ended = await tx.projectAssignee.findMany({
          where: { projectId: change.projectId },
          select: { id: true, userId: true },
        });
        if (ended.length > 0) {
          await tx.projectAssignee.deleteMany({ where: { projectId: change.projectId } });
          for (const a of ended) {
            await writeAudit(tx, {
              entity: 'PROJECT_ASSIGNEE',
              entityId: a.id,
              action: 'DELETE',
              actorId: null,
              changes: { projectId: change.projectId, userId: a.userId },
              meta: { reason: 'team changed in the sheet', fromTeamId: change.fromTeamId, toTeamId: change.toTeamId },
            });
          }
        }
        const recipients = leaders.filter((l) => l.unitId === change.toTeamId).map((l) => l.userId);
        const { publish } = await notify(tx, recipients, NOTIFICATION_TYPE.PROJECT_TEAM_CHANGED, {
          projectId: change.projectId,
          orderNumber: change.orderNumber,
          fromTeamId: change.fromTeamId,
          toTeamId: change.toTeamId,
        });
        publishers.push(publish);
      }

      await tx.sheetSource.update({ where: { id: source.id }, data: { lastSyncAt: now, lastError: null } });
    },
    { timeout: 60_000 },
  );

  await Promise.all(publishers.map((publish) => publish()));
  await publishChangedTeams(plan);
  // New projects get their group; a project that moved team gets the new team's Leaders.
  try {
    const created = plan.writes.filter((w) => w.existingId === null).map((w) => w.project.orderNumber);
    const fresh = created.length > 0 ? await prisma.project.findMany({ where: { orderNumber: { in: created } }, select: { id: true } }) : [];
    for (const id of new Set([...fresh.map((p) => p.id), ...plan.teamChanges.map((c) => c.projectId)])) {
      await syncProjectGroupSafely(id);
    }
  } catch (err) {
    console.error('Creating project groups after a sync failed', err);
  }
  // Issues raised before their project arrived attach themselves now. A failure here never fails the sync.
  try {
    await linkIssues();
  } catch (err) {
    console.error('Linking issues after a sync failed', err);
  }
  return {
    status: 'done',
    written: plan.writes.length,
    unchanged: plan.unchangedOrderNumbers.length,
    issues: plan.issues.length,
    teamChanges: plan.teamChanges,
  };
};
