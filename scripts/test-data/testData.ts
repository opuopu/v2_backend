import bcrypt from 'bcryptjs';
import type { Position, Prisma, PrismaClient } from '../../generated/prisma/client';
import { normaliseProfileName } from '../../src/lib/profileName';

// ADR 0049 (T-227): client test data. Everything made here carries isTest (users, org units, profiles)
// or a row in test_profile_links / test_project_links that records what remove puts back.
// It never writes to the Google sheet.

type Db = PrismaClient;
type Tx = Prisma.TransactionClient;

export const PRODUCTION_FLAG = '--i-confirm-production';

/** Null when the script may run, else the reason it must stop. */
export const environmentProblem = (env: NodeJS.ProcessEnv, argv: readonly string[]): string | null => {
  if (env.NODE_ENV === 'production' && !argv.includes(PRODUCTION_FLAG)) {
    return `NODE_ENV is production. Refusing to touch test data. Pass ${PRODUCTION_FLAG} only if the owner has confirmed it.`;
  }
  return null;
};

export const TEST_UNIT_NAMES = {
  salesTeam: 'Test Sales Team',
  opsDept: 'Test Operation Dept',
  opsTeam: 'Test Ops Team',
} as const;

type UnitKey = keyof typeof TEST_UNIT_NAMES;

type AccountSpec = { employeeId: string; fullName: string; local: string; unit: UnitKey; position: Position; role: string };

export const TEST_ACCOUNTS: readonly AccountSpec[] = [
  { employeeId: '19001', fullName: 'Ariful Islam', local: 'ariful.test', unit: 'salesTeam', position: 'HEAD', role: 'Team Lead' },
  { employeeId: '19002', fullName: 'Sales Member 1', local: 'sales.member1.test', unit: 'salesTeam', position: 'MEMBER', role: 'Member' },
  // ADR 0036: an Operation sub-department's Manager is the HEAD of that service line.
  { employeeId: '29000', fullName: 'Ops Manager Test', local: 'ops.manager.test', unit: 'opsDept', position: 'HEAD', role: 'Sub-department Manager' },
  { employeeId: '29001', fullName: 'Ops Lead 1', local: 'ops.lead1.test', unit: 'opsTeam', position: 'HEAD', role: 'Team Lead' },
  { employeeId: '29002', fullName: 'Ops Member 1', local: 'ops.member1.test', unit: 'opsTeam', position: 'MEMBER', role: 'Member' },
];

export type CreateOptions = {
  password: string;
  rounds: number;
  /** The KAM tab whose projects count; defaults to the current one. */
  sourceId?: string;
  minProfiles?: number;
  maxProfiles?: number;
};

export type CreateReport = {
  domain: string;
  accounts: { name: string; role: string; team: string; employeeId: string; email: string }[];
  profiles: { name: string; projects: number; createdByTest: boolean }[];
  taken: { name: string; team: string; projects: number }[];
  opsProjects: { name: string; status: string }[];
};

/** Most common email domain among active, non-test users. Only the domain leaves this function. */
export const commonEmailDomain = async (db: Db | Tx): Promise<string> => {
  const rows = await db.$queryRaw<{ d: string }[]>`
    SELECT lower(split_part(email, '@', 2)) AS d FROM users
    WHERE "isTest" = false AND "deletedAt" IS NULL AND "accountStatus" = 'ACTIVE' AND position('@' in email) > 0
    GROUP BY 1 ORDER BY count(*) DESC, 1 LIMIT 1`;
  if (!rows[0]?.d) throw new Error('No active users to take an email domain from');
  return rows[0].d;
};

const assertPassword = (password: string) => {
  if (password.length < 8 || Buffer.byteLength(password, 'utf8') > 72) {
    throw new Error('TEST_ACCOUNT_PASSWORD must be 8 to 72 bytes long');
  }
};

const upsertUnit = async (
  tx: Tx,
  name: string,
  type: 'TEAM' | 'SERVICE_LINE',
  parentId: string,
): Promise<string> => {
  const found = await tx.orgUnit.findUnique({ where: { parentId_name: { parentId, name } }, select: { id: true, isTest: true, type: true } });
  if (found && (!found.isTest || found.type !== type)) throw new Error(`"${name}" already exists and is not test data; nothing was changed`);
  if (found) {
    await tx.orgUnit.update({ where: { id: found.id }, data: { isActive: true } });
    return found.id;
  }
  const row = await tx.orgUnit.create({ data: { name, type, parentId, isTest: true }, select: { id: true } });
  return row.id;
};

const departmentId = async (tx: Tx, kind: 'SALES' | 'OPERATION'): Promise<string> => {
  const d = await tx.orgUnit.findUnique({ where: { departmentKind: kind }, select: { id: true } });
  if (!d) throw new Error(`The ${kind} department does not exist`);
  return d.id;
};

/** Creates or refreshes all test data. Safe to run again. */
export const createTestData = async (db: Db, opts: CreateOptions): Promise<CreateReport> => {
  assertPassword(opts.password);
  const minProfiles = opts.minProfiles ?? 3;
  const maxProfiles = opts.maxProfiles ?? 4;
  const domain = await commonEmailDomain(db);
  const passwordHash = await bcrypt.hash(opts.password, opts.rounds);

  return db.$transaction(
    async (tx) => {
      const salesDept = await departmentId(tx, 'SALES');
      const opsDept = await departmentId(tx, 'OPERATION');
      const units: Record<UnitKey, string> = {
        salesTeam: await upsertUnit(tx, TEST_UNIT_NAMES.salesTeam, 'TEAM', salesDept),
        opsDept: '',
        opsTeam: '',
      };
      units.opsDept = await upsertUnit(tx, TEST_UNIT_NAMES.opsDept, 'SERVICE_LINE', opsDept);
      units.opsTeam = await upsertUnit(tx, TEST_UNIT_NAMES.opsTeam, 'TEAM', units.opsDept);

      // ── Accounts ──
      const accounts: CreateReport['accounts'] = [];
      for (const a of TEST_ACCOUNTS) {
        const email = `${a.local}@${domain}`;
        const clash = await tx.user.findFirst({
          where: { OR: [{ employeeId: a.employeeId }, { email }], isTest: false },
          select: { id: true },
        });
        if (clash) throw new Error(`Employee ID ${a.employeeId} or its email belongs to a real account; nothing was changed`);
        const data = {
          fullName: a.fullName,
          email,
          passwordHash,
          emailVerifiedAt: new Date(),
          systemRole: 'USER' as const,
          accountStatus: 'ACTIVE' as const,
          // ADR 0049: the flag stays set, so outside an allowed environment the account cannot log in;
          // mustChangePasswordNow() lets isTest accounts past it.
          mustChangePassword: true,
          tempPasswordExpiresAt: null,
          deletedAt: null,
          isTest: true,
        };
        const user = await tx.user.upsert({
          where: { employeeId: a.employeeId },
          create: { employeeId: a.employeeId, ...data },
          update: { ...data, sessionVersion: { increment: 1 } },
          select: { id: true },
        });
        // One unit per person: drop any other membership of this test account.
        await tx.membership.deleteMany({ where: { userId: user.id, unitId: { not: units[a.unit] } } });
        await tx.membership.upsert({
          where: { userId_unitId: { userId: user.id, unitId: units[a.unit] } },
          create: { userId: user.id, unitId: units[a.unit], position: a.position },
          update: { position: a.position },
        });
        accounts.push({ name: a.fullName, role: a.role, team: TEST_UNIT_NAMES[a.unit], employeeId: a.employeeId, email });
      }

      // ── Profiles ──
      const source = opts.sourceId
        ? { id: opts.sourceId }
        : await tx.sheetSource.findFirst({ where: { isCurrent: true }, select: { id: true } });
      if (!source) throw new Error('There is no current KAM month');

      const monthProjects = await tx.project.findMany({
        where: { sourceId: source.id },
        select: { id: true, profileId: true, profileName: true },
      });
      const countByProfile = new Map<string, number>();
      for (const p of monthProjects) if (p.profileId) countByProfile.set(p.profileId, (countByProfile.get(p.profileId) ?? 0) + 1);
      const withProjects = await tx.profile.findMany({
        where: { id: { in: [...countByProfile.keys()] } },
        select: { id: true, name: true, salesTeamId: true, isActive: true, isTest: true, testLink: { select: { profileId: true } }, salesTeam: { select: { name: true } } },
      });
      const taken = withProjects
        .filter((p) => p.salesTeamId && !p.testLink)
        .map((p) => ({ name: p.name, team: p.salesTeam?.name ?? '', projects: countByProfile.get(p.id) ?? 0 }))
        .sort((a, b) => b.projects - a.projects || a.name.localeCompare(b.name));

      const linked = await tx.testProfileLink.findMany({ select: { profileId: true } });
      if (linked.length === 0) {
        // Never a profile of a real team: only profiles with no sales team at all.
        const free = withProjects
          .filter((p) => p.salesTeamId === null && p.isActive && !p.isTest)
          .sort((a, b) => (countByProfile.get(b.id) ?? 0) - (countByProfile.get(a.id) ?? 0) || a.name.localeCompare(b.name))
          .slice(0, maxProfiles);
        for (const p of free) {
          const res = await tx.profile.updateMany({ where: { id: p.id, salesTeamId: null }, data: { salesTeamId: units.salesTeam } });
          if (res.count === 1) await tx.testProfileLink.create({ data: { profileId: p.id, originalSalesTeamId: null } });
        }
        // Too few: make test profiles for this month's profile names that no portal profile has yet.
        if (free.length < minProfiles) {
          const known = new Set((await tx.profile.findMany({ select: { name: true } })).map((p) => normaliseProfileName(p.name)));
          const byName = new Map<string, Map<string, number>>();
          for (const p of monthProjects) {
            if (p.profileId || !p.profileName.trim()) continue;
            const key = normaliseProfileName(p.profileName);
            if (known.has(key)) continue;
            const spellings = byName.get(key) ?? new Map<string, number>();
            spellings.set(p.profileName.trim(), (spellings.get(p.profileName.trim()) ?? 0) + 1);
            byName.set(key, spellings);
          }
          const total = (m: Map<string, number>) => [...m.values()].reduce((s, n) => s + n, 0);
          const picks = [...byName.entries()]
            .sort((a, b) => total(b[1]) - total(a[1]) || a[0].localeCompare(b[0]))
            .slice(0, maxProfiles - free.length);
          for (const [, spellings] of picks) {
            const name = [...spellings.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0];
            const created = await tx.profile.create({ data: { name, isTest: true, salesTeamId: units.salesTeam }, select: { id: true } });
            await tx.testProfileLink.create({ data: { profileId: created.id, originalSalesTeamId: null, createdByTest: true } });
          }
        }
      }

      // ── Projects of the test profiles go to Test Ops Team, with their originals recorded ──
      const links = await tx.testProfileLink.findMany({ select: { profileId: true, createdByTest: true, profile: { select: { id: true, name: true } } } });
      const profiles: CreateReport['profiles'] = [];
      for (const l of links) {
        const key = normaliseProfileName(l.profile.name);
        const ids = monthProjects
          .filter((p) => p.profileId === l.profileId || (l.createdByTest && p.profileId === null && normaliseProfileName(p.profileName) === key))
          .map((p) => p.id);
        const fresh = await tx.project.findMany({
          where: { id: { in: ids }, testLink: null },
          select: { id: true, teamId: true, serviceLineId: true, deliveredBy: true, profileId: true },
        });
        if (fresh.length > 0) {
          await tx.testProjectLink.createMany({
            data: fresh.map((p) => ({
              projectId: p.id,
              originalTeamId: p.teamId,
              originalServiceLineId: p.serviceLineId,
              originalDeliveredBy: p.deliveredBy,
              originalProfileId: p.profileId,
            })),
          });
          // A set team and a set Delivered By are never changed by the KAM sync (fill blanks only).
          await tx.project.updateMany({
            where: { id: { in: fresh.map((p) => p.id) } },
            data: { profileId: l.profileId, teamId: units.opsTeam, serviceLineId: units.opsDept, deliveredBy: TEST_UNIT_NAMES.opsTeam },
          });
        }
        profiles.push({ name: l.profile.name, projects: ids.length, createdByTest: l.createdByTest });
      }

      const opsProjects = await tx.project.findMany({
        where: { teamId: units.opsTeam },
        select: { name: true, status: true },
        orderBy: { name: 'asc' },
      });
      return { domain, accounts, profiles, taken, opsProjects };
    },
    { timeout: 120_000, maxWait: 20_000 },
  );
};

export type RemoveReport = Record<string, number>;

/**
 * Deletes every isTest row and what hangs off it, and puts recorded originals back. Rows of real
 * users are never deleted; a real row that points at a test row is pointed back or cleared.
 */
export const removeTestData = async (db: Db): Promise<RemoveReport> =>
  db.$transaction(
    async (tx) => {
      const r: RemoveReport = {};
      const T = (await tx.user.findMany({ where: { isTest: true }, select: { id: true } })).map((u) => u.id);
      const U = (await tx.orgUnit.findMany({ where: { isTest: true }, select: { id: true } })).map((u) => u.id);
      const inT = { in: T };
      const inU = { in: U };

      // 1. Projects back to their recorded team, service line, Delivered By and profile.
      const pl = await tx.testProjectLink.findMany();
      for (const l of pl) {
        await tx.project.update({
          where: { id: l.projectId },
          data: { teamId: l.originalTeamId, serviceLineId: l.originalServiceLineId, deliveredBy: l.originalDeliveredBy, profileId: l.originalProfileId },
        });
      }
      r.projectsRestored = pl.length;
      await tx.testProjectLink.deleteMany({});

      // 2. Linked real profiles back to no team (only if still in a test team).
      const prl = await tx.testProfileLink.findMany({ where: { createdByTest: false } });
      for (const l of prl) {
        await tx.profile.updateMany({ where: { id: l.profileId, salesTeamId: inU }, data: { salesTeamId: l.originalSalesTeamId } });
      }
      r.profilesRestored = prl.length;
      await tx.testProfileLink.deleteMany({});

      // 3. Projects a test user made in the portal, with everything on them.
      const tp = (await tx.project.findMany({ where: { createdById: inT }, select: { id: true } })).map((p) => p.id);
      if (tp.length > 0) {
        const convs = (await tx.conversation.findMany({ where: { projectId: { in: tp } }, select: { id: true } })).map((c) => c.id);
        await tx.message.deleteMany({ where: { conversationId: { in: convs } } });
        await tx.conversation.deleteMany({ where: { id: { in: convs } } });
        await tx.issueEntry.deleteMany({ where: { projectId: { in: tp } } });
        await tx.updateRequest.deleteMany({ where: { projectId: { in: tp } } });
        await tx.aiQuestion.deleteMany({ where: { projectId: { in: tp } } });
        await tx.project.deleteMany({ where: { id: { in: tp } } });
      }
      r.testProjectsDeleted = tp.length;

      // 4. What test users wrote; real rows they touched lose only the reference.
      r.workItems = (await tx.workItem.deleteMany({ where: { createdById: inT } })).count;
      await tx.workItem.updateMany({ where: { ownerId: inT }, data: { ownerId: null } });
      await tx.workItem.updateMany({ where: { firstOpenedById: inT }, data: { firstOpenedById: null } });
      r.workEvents = (await tx.workEvent.deleteMany({ where: { actorId: inT } })).count;
      await tx.issueActivity.deleteMany({ where: { actorId: inT } });
      r.issues = (await tx.issueEntry.deleteMany({ where: { createdById: inT } })).count;
      await tx.issueEntry.updateMany({ where: { statusChangedById: inT }, data: { statusChangedById: null } });
      r.meetings = (await tx.updateMeeting.deleteMany({ where: { createdById: inT } })).count;
      await tx.updateActivity.deleteMany({ where: { actorId: inT } });
      await tx.updateSheetEntry.deleteMany({ where: { createdById: inT } });
      await tx.updateSheetEntry.updateMany({ where: { tlCheckedById: inT }, data: { tlCheckedById: null } });
      await tx.updateSheetEntry.updateMany({ where: { doneById: inT }, data: { doneById: null } });
      await tx.updateRequest.deleteMany({ where: { requesterId: inT } });
      await tx.updateRequest.updateMany({ where: { repliedById: inT }, data: { repliedById: null } });
      await tx.aiQuestion.deleteMany({ where: { userId: inT } });
      await tx.announcement.deleteMany({ where: { createdById: inT } });
      await tx.complaint.deleteMany({ where: { creatorId: inT } });
      await tx.complaint.updateMany({ where: { resolvedById: inT }, data: { resolvedById: null } });
      await tx.messageReaction.deleteMany({ where: { userId: inT } });
      await tx.messagePin.deleteMany({ where: { pinnedById: inT } });
      const touched = await tx.message.findMany({ where: { senderId: inT }, select: { conversationId: true }, distinct: ['conversationId'] });
      r.messages = (await tx.message.deleteMany({ where: { senderId: inT } })).count;
      for (const { conversationId } of touched) {
        const last = await tx.message.findFirst({ where: { conversationId }, orderBy: { id: 'desc' }, select: { id: true, createdAt: true } });
        await tx.conversation.update({ where: { id: conversationId }, data: { lastMessageId: last?.id ?? null, lastMessageAt: last?.createdAt ?? null } });
      }
      r.chatMemberships = (await tx.conversationMember.deleteMany({ where: { userId: inT } })).count;
      // Conversations a test user started: kept for the real people in them, otherwise deleted.
      const started = await tx.conversation.findMany({ where: { createdById: inT }, select: { id: true } });
      for (const c of started) {
        const keeper = await tx.conversationMember.findFirst({ where: { conversationId: c.id }, orderBy: [{ leftAt: { sort: 'asc', nulls: 'first' } }, { joinedAt: 'asc' }], select: { userId: true } });
        const sender = keeper ? null : await tx.message.findFirst({ where: { conversationId: c.id }, orderBy: { id: 'asc' }, select: { senderId: true } });
        const newOwner = keeper?.userId ?? sender?.senderId;
        if (newOwner) await tx.conversation.update({ where: { id: c.id }, data: { createdById: newOwner } });
        else await tx.conversation.delete({ where: { id: c.id } });
      }
      await tx.projectAssignee.deleteMany({ where: { OR: [{ userId: inT }, { assignedById: inT }] } });
      await tx.project.updateMany({ where: { salesPersonId: inT }, data: { salesPersonId: null } });
      await tx.teamAlias.deleteMany({ where: { OR: [{ createdById: inT }, { teamId: inU }] } });
      if ((await tx.sheetSource.count({ where: { createdById: inT } })) > 0) {
        throw new Error('A test account registered a KAM sheet; remove that sheet first. Nothing was changed');
      }

      // 5. Real rows that still point at a test unit.
      const issues = await tx.issueEntry.findMany({
        where: { OR: [{ teamId: inU }, { serviceLineId: inU }] },
        select: { id: true, teamId: true, serviceLineId: true, project: { select: { teamId: true, serviceLineId: true } } },
      });
      for (const i of issues) {
        const serviceLineId = U.includes(i.serviceLineId) ? i.project?.serviceLineId ?? null : i.serviceLineId;
        if (!serviceLineId) throw new Error(`Issue ${i.id} has no non-test sub-department to return to. Nothing was changed`);
        const teamId = i.teamId && U.includes(i.teamId) ? i.project?.teamId ?? null : i.teamId;
        await tx.issueEntry.update({ where: { id: i.id }, data: { serviceLineId, teamId } });
      }
      await tx.updateSheetEntry.updateMany({ where: { teamId: inU }, data: { teamId: null } });
      await tx.updateSheetEntry.updateMany({ where: { serviceLineId: inU }, data: { serviceLineId: null } });
      r.otherProjectsUnassigned = (await tx.project.updateMany({ where: { OR: [{ teamId: inU }, { serviceLineId: inU }] }, data: { teamId: null, serviceLineId: null } })).count;
      r.otherProfilesUnlinked = (await tx.profile.updateMany({ where: { salesTeamId: inU, isTest: false }, data: { salesTeamId: null } })).count;
      await tx.profileStation.deleteMany({ where: { salesTeamId: inU } });
      await tx.authToken.deleteMany({ where: { unitId: inU } });
      r.memberships = (await tx.membership.deleteMany({ where: { OR: [{ userId: inT }, { unitId: inU }] } })).count;

      // 6. Test profiles, test units (children first), test users.
      r.profilesDeleted = (await tx.profile.deleteMany({ where: { isTest: true } })).count;
      let left = [...U];
      r.unitsDeleted = 0;
      while (left.length > 0) {
        const parents = new Set(
          (await tx.orgUnit.findMany({ where: { parentId: { in: left } }, select: { parentId: true } })).map((u) => u.parentId),
        );
        const leaves = left.filter((id) => !parents.has(id));
        if (leaves.length === 0) throw new Error('A test unit has a real unit under it. Nothing was changed');
        r.unitsDeleted += (await tx.orgUnit.deleteMany({ where: { id: { in: leaves } } })).count;
        left = left.filter((id) => !leaves.includes(id));
      }
      r.usersDeleted = (await tx.user.deleteMany({ where: { isTest: true } })).count;
      return r;
    },
    { timeout: 120_000, maxWait: 20_000 },
  );
