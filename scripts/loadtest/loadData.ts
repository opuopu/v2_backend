import bcrypt from 'bcryptjs';
import { createECDH, randomBytes } from 'crypto';
import type { Prisma, PrismaClient } from '../../generated/prisma/client';

// ADR 0051 (T-228): load data for the real-time load test. Every row is recognisable without a new column:
//   users     isTest, email ending in LOAD_EMAIL_DOMAIN, employee IDs 71TTMM (Sales) and 72TTMM (Operation)
//   units     isTest, name starting with "Load "
//   profiles  isTest, name starting with "load_profile_"
//   projects  made by a load user (origin PORTAL) for a load profile and a load Operation team
// removeLoadData deletes exactly that, plus the notifications any real leader received about load projects.
// It never touches the client test data of ADR 0049.

type Db = PrismaClient;
type Tx = Prisma.TransactionClient;

export const LOAD_EMAIL_DOMAIN = 'loadtest.invalid';
export const LOAD_UNIT_PREFIX = 'Load ';
export const LOAD_PROFILE_PREFIX = 'load_profile_';
export const LOAD_LINE_NAME = 'Load Operation Line';

export type LoadSize = { teams: number; members: number; projectsPerPair: number };
export const DEFAULT_SIZE: LoadSize = { teams: 10, members: 40, projectsPerPair: 20 };

export type LoadOptions = LoadSize & { password: string; rounds: number; sinkUrl: string };
export const LOAD_SHIFT_NAME = 'Load shift';
/** How many Sales profile holders (and Ops assignees) each team has: members 02 up to 21. */
export const holdersPerTeam = (s: LoadSize): number => Math.max(1, Math.min(20, s.members - 1, s.projectsPerPair));

const pad = (n: number) => String(n).padStart(2, '0');
export const employeeIdOf = (side: 'SALES' | 'OPERATION', team: number, member: number) =>
  `${side === 'SALES' ? '71' : '72'}${pad(team)}${pad(member)}`;
const emailOf = (side: 'SALES' | 'OPERATION', team: number, member: number) =>
  `load.${side === 'SALES' ? 's' : 'o'}${pad(team)}.m${pad(member)}@${LOAD_EMAIL_DOMAIN}`;

const assertSize = (s: LoadSize) => {
  if (s.teams < 1 || s.teams > 99 || s.members < 2 || s.members > 99 || s.projectsPerPair < 1) {
    throw new Error('Load size out of range: 1-99 teams, 2-99 members, at least 1 project per pair');
  }
};

/** A browser-shaped push subscription whose endpoint is the local push sink. The private key is thrown away. */
const fakeSubscription = (sinkUrl: string, userId: string) => {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    userId,
    endpoint: `${sinkUrl.replace(/\/$/, '')}/push/${userId}`,
    p256dh: ecdh.getPublicKey().toString('base64url'),
    auth: randomBytes(16).toString('base64url'),
    userAgent: 'loadtest',
  };
};

const loadUserWhere = { isTest: true, email: { endsWith: `@${LOAD_EMAIL_DOMAIN}` } } as const;

export const loadDataExists = async (db: Db | Tx): Promise<boolean> =>
  (await db.user.count({ where: loadUserWhere })) > 0 ||
  (await db.orgUnit.count({ where: { isTest: true, name: { startsWith: LOAD_UNIT_PREFIX } } })) > 0;

export type LoadReport = { salesTeams: number; opsTeams: number; users: number; projects: number; subscriptions: number; removedFirst: boolean };

/** Creates the load data. Existing load data is removed first, so it is safe to run again. */
export const createLoadData = async (db: Db, opts: LoadOptions): Promise<LoadReport> => {
  assertSize(opts);
  if (opts.password.length < 8 || Buffer.byteLength(opts.password, 'utf8') > 72) throw new Error('TEST_ACCOUNT_PASSWORD must be 8 to 72 bytes long');
  const removedFirst = await loadDataExists(db);
  if (removedFirst) await removeLoadData(db);
  const passwordHash = await bcrypt.hash(opts.password, opts.rounds);

  return db.$transaction(
    async (tx) => {
      const salesDept = await tx.orgUnit.findUnique({ where: { departmentKind: 'SALES' }, select: { id: true } });
      const opsDept = await tx.orgUnit.findUnique({ where: { departmentKind: 'OPERATION' }, select: { id: true } });
      if (!salesDept || !opsDept) throw new Error('The SALES and OPERATION departments must exist');

      const people: { side: 'SALES' | 'OPERATION'; team: number; member: number }[] = [];
      for (const side of ['SALES', 'OPERATION'] as const)
        for (let t = 1; t <= opts.teams; t++) for (let m = 1; m <= opts.members; m++) people.push({ side, team: t, member: m });

      const clash = await tx.user.findFirst({
        where: {
          isTest: false,
          OR: [{ employeeId: { in: people.map((p) => employeeIdOf(p.side, p.team, p.member)) } }, { email: { endsWith: `@${LOAD_EMAIL_DOMAIN}` } }],
        },
        select: { employeeId: true },
      });
      if (clash) throw new Error(`Employee ID ${clash.employeeId} belongs to a real account; nothing was changed`);

      const line = await tx.orgUnit.create({ data: { name: LOAD_LINE_NAME, type: 'SERVICE_LINE', parentId: opsDept.id, isTest: true }, select: { id: true } });
      const salesTeams: string[] = [];
      const opsTeams: string[] = [];
      for (let t = 1; t <= opts.teams; t++) {
        salesTeams.push((await tx.orgUnit.create({ data: { name: `${LOAD_UNIT_PREFIX}Sales ${pad(t)}`, type: 'TEAM', parentId: salesDept.id, isTest: true }, select: { id: true } })).id);
        opsTeams.push((await tx.orgUnit.create({ data: { name: `${LOAD_UNIT_PREFIX}Ops ${pad(t)}`, type: 'TEAM', parentId: line.id, isTest: true }, select: { id: true } })).id);
      }

      const now = new Date();
      await tx.user.createMany({
        data: people.map((p) => ({
          employeeId: employeeIdOf(p.side, p.team, p.member),
          fullName: `Load ${p.side === 'SALES' ? 'Sales' : 'Ops'} ${pad(p.team)}-${pad(p.member)}`,
          email: emailOf(p.side, p.team, p.member),
          passwordHash,
          emailVerifiedAt: now,
          systemRole: 'USER' as const,
          accountStatus: 'ACTIVE' as const,
          mustChangePassword: true, // ADR 0049: isTest accounts skip the step outside production
          isTest: true,
        })),
      });
      const users = await tx.user.findMany({ where: loadUserWhere, select: { id: true, employeeId: true } });
      const idOf = new Map(users.map((u) => [u.employeeId, u.id]));
      const uid = (side: 'SALES' | 'OPERATION', t: number, m: number) => idOf.get(employeeIdOf(side, t, m)) as string;

      // Member 01 of each team is its HEAD (Team Lead); the rest are members.
      await tx.membership.createMany({
        data: people.map((p) => ({
          userId: uid(p.side, p.team, p.member),
          unitId: (p.side === 'SALES' ? salesTeams : opsTeams)[p.team - 1],
          position: p.member === 1 ? ('HEAD' as const) : ('MEMBER' as const),
        })),
      });

      // v2 (2026-12-22): a Sales member writes only on a profile they hold, and an Ops member only on a project where
      // they are an order's assignee. Each team gets H profiles, held by Sales members 02.., and each project an order
      // assigned to Ops member 02..; project j uses profile j % H and Ops member (j % H) + 2.
      const H = holdersPerTeam(opts);
      const shift = await tx.shift.create({ data: { name: LOAD_SHIFT_NAME, startTime: '00:00', endTime: '23:59' }, select: { id: true } });
      let projects = 0;
      for (let t = 1; t <= opts.teams; t++) {
        const profs: { id: string; name: string }[] = [];
        for (let k = 0; k < H; k++) {
          const holder = uid('SALES', t, k + 2);
          const profile = await tx.profile.create({ data: { name: `${LOAD_PROFILE_PREFIX}${pad(t)}_${pad(k + 1)}`, isTest: true, salesTeamId: salesTeams[t - 1] }, select: { id: true, name: true } });
          const session = await tx.shiftSession.create({ data: { userId: holder, shiftId: shift.id, startedAt: now, plannedEndAt: new Date(now.getTime() + 12 * 3600_000) }, select: { id: true } });
          await tx.profileHold.create({ data: { profileId: profile.id, userId: holder, shiftId: shift.id, shiftSessionId: session.id, startedAt: now } });
          profs.push(profile);
        }
        const rows = Array.from({ length: opts.projectsPerPair }, (_, j) => {
          const profile = profs[j % H];
          const client = `load-client-${pad(t)}-${pad(j + 1)}`;
          return {
            origin: 'PORTAL' as const,
            createdById: uid('SALES', t, 1),
            projectKey: `${client}|${profile.name}`,
            name: `${client} | ${profile.name} | $0`,
            rowHash: 'load',
            profileName: profile.name,
            profileId: profile.id,
            clientUserId: client,
            teamId: opsTeams[t - 1],
            serviceLineId: line.id,
            deliveredBy: `${LOAD_UNIT_PREFIX}Ops ${pad(t)}`,
            status: 'WIP' as const,
            lastSyncedAt: now,
            workOpen: true,
          };
        });
        projects += (await tx.project.createMany({ data: rows })).count;
        const made = await tx.project.findMany({ where: { projectKey: { in: rows.map((r) => r.projectKey) } }, select: { id: true, projectKey: true } });
        const index = new Map(rows.map((r, j) => [r.projectKey, j]));
        for (const pr of made) {
          const j = index.get(pr.projectKey) as number;
          const order = await tx.order.create({
            data: { projectId: pr.id, orderKey: `${pr.projectKey}|load`, kamStatus: 'WIP', assigneeId: uid('OPERATION', t, (j % H) + 2), assignedAt: now },
            select: { id: true },
          });
          await tx.project.update({ where: { id: pr.id }, data: { currentOrderId: order.id } });
        }
      }

      const subscriptions = (await tx.pushSubscription.createMany({ data: users.map((u) => fakeSubscription(opts.sinkUrl, u.id)) })).count;
      return { salesTeams: opts.teams, opsTeams: opts.teams, users: users.length, projects, subscriptions, removedFirst };
    },
    { timeout: 300_000, maxWait: 20_000 },
  );
};

export type RemoveLoadReport = Record<string, number>;

/** Deletes every load row and what the load test wrote about it. Safe to run again. */
export const removeLoadData = async (db: Db): Promise<RemoveLoadReport> =>
  db.$transaction(
    async (tx) => {
      const r: RemoveLoadReport = {};
      const U = (await tx.user.findMany({ where: loadUserWhere, select: { id: true } })).map((u) => u.id);
      const Units = (await tx.orgUnit.findMany({ where: { isTest: true, name: { startsWith: LOAD_UNIT_PREFIX } }, select: { id: true } })).map((u) => u.id);
      const Profiles = (await tx.profile.findMany({ where: { isTest: true, name: { startsWith: LOAD_PROFILE_PREFIX } }, select: { id: true } })).map((p) => p.id);
      const P = (
        await tx.project.findMany({
          where: { OR: [{ createdById: { in: U } }, { profileId: { in: Profiles } }, { teamId: { in: Units } }] },
          select: { id: true },
        })
      ).map((p) => p.id);

      // Notifications about load projects, including those a real leader above a load team received.
      r.notifications = P.length ? await tx.$executeRaw`DELETE FROM notifications WHERE payload->>'projectId' = ANY(${P}::text[])` : 0;
      r.notifications += (await tx.notification.deleteMany({ where: { recipientId: { in: U } } })).count;
      r.projectMutes = (await tx.projectMute.deleteMany({ where: { OR: [{ projectId: { in: P } }, { userId: { in: U } }] } })).count;
      r.workAttachments = (await tx.workItemAttachment.deleteMany({ where: { item: { projectId: { in: P } } } })).count;
      r.workEvents = (await tx.workEvent.deleteMany({ where: { projectId: { in: P } } })).count;
      r.workItems = (await tx.workItem.deleteMany({ where: { projectId: { in: P } } })).count;
      r.projects = (await tx.project.deleteMany({ where: { id: { in: P } } })).count;
      r.pushSubscriptions = (await tx.pushSubscription.deleteMany({ where: { userId: { in: U } } })).count;
      r.memberships = (await tx.membership.deleteMany({ where: { OR: [{ userId: { in: U } }, { unitId: { in: Units } }] } })).count;
      r.profiles = (await tx.profile.deleteMany({ where: { id: { in: Profiles } } })).count;
      r.shiftSessions = (await tx.shiftSession.deleteMany({ where: { userId: { in: U } } })).count;
      r.shifts = (await tx.shift.deleteMany({ where: { name: LOAD_SHIFT_NAME } })).count;
      let left = [...Units];
      r.units = 0;
      while (left.length > 0) {
        const parents = new Set((await tx.orgUnit.findMany({ where: { parentId: { in: left } }, select: { parentId: true } })).map((u) => u.parentId));
        const leaves = left.filter((id) => !parents.has(id));
        if (leaves.length === 0) throw new Error('A load unit has a non-load unit under it. Nothing was changed');
        r.units += (await tx.orgUnit.deleteMany({ where: { id: { in: leaves } } })).count;
        left = left.filter((id) => !leaves.includes(id));
      }
      r.users = (await tx.user.deleteMany({ where: { id: { in: U } } })).count;
      return r;
    },
    { timeout: 300_000, maxWait: 20_000 },
  );
