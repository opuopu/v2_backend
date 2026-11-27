import type { Plan } from './types';

// The few Prisma calls the writer uses, so tests can pass a fake and the CLI passes the real client.
type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Delegate = {
  findFirst(args: Row): Promise<Row | null>;
  create(args: Row): Promise<Row>;
  update(args: Row): Promise<Row>;
};
export interface MigrationDb {
  designation: Delegate;
  orgUnit: Delegate;
  user: Delegate;
  membership: Delegate;
  userToolPermission: Delegate;
  profile: Delegate;
  $transaction<T>(fn: (tx: MigrationDb) => Promise<T>): Promise<T>;
}

export type TableCount = { planned: number; created: number; existing: number };
export type Counts = Record<'designations' | 'orgUnits' | 'users' | 'memberships' | 'toolPermissions' | 'profiles', TableCount>;

const DRY = 'dry:';
const isDry = (id: string): boolean => id.startsWith(DRY);
const empty = (planned: number): TableCount => ({ planned, created: 0, existing: 0 });

/**
 * Writes the plan. Every row is looked up first (by old id, then by its natural key), so a second
 * run finds everything and creates nothing. With `apply` false nothing is written: rows that
 * would be created are counted, and the ones below them are counted without being looked up.
 */
export const applyPlan = async (db: MigrationDb, plan: Plan, apply: boolean): Promise<Counts> => {
  const counts: Counts = {
    designations: empty(plan.designations.length),
    orgUnits: empty(plan.units.length),
    users: empty(plan.users.length),
    memberships: empty(plan.memberships.length),
    toolPermissions: empty(plan.permissions.length),
    profiles: empty(plan.profiles.length),
  };

  const run = async (tx: MigrationDb) => {
    const note = (c: TableCount, found: boolean) => (found ? (c.existing += 1) : (c.created += 1));

    // Designations
    const designationId = new Map<string, string>(); // lower-case name -> id
    for (const [i, d] of plan.designations.entries()) {
      const found = await tx.designation.findFirst({
        where: { OR: [{ legacyId: d.legacyId }, { name: { equals: d.name, mode: 'insensitive' } }] },
        select: { id: true, legacyId: true },
      });
      note(counts.designations, !!found);
      if (found) {
        if (apply && !found.legacyId) await tx.designation.update({ where: { id: found.id }, data: { legacyId: d.legacyId } });
        designationId.set(d.name.toLowerCase(), found.id);
      } else if (apply) {
        const row = await tx.designation.create({
          data: { name: d.name, legacyId: d.legacyId, sortOrder: i },
          select: { id: true },
        });
        designationId.set(d.name.toLowerCase(), row.id);
      } else designationId.set(d.name.toLowerCase(), `${DRY}des:${d.legacyId}`);
    }

    // Departments already exist (the seed makes Sales and Operation).
    const unitId = new Map<string, string>();
    for (const kind of ['SALES', 'OPERATION'] as const) {
      const dept = await tx.orgUnit.findFirst({ where: { type: 'DEPARTMENT', departmentKind: kind }, select: { id: true } });
      if (!dept) throw new Error(`The ${kind} department is missing. Run "npm run db:seed" first.`);
      unitId.set(`dept:${kind}`, dept.id);
    }

    // Service lines, then teams (the plan lists lines first).
    for (const u of plan.units) {
      const parentId = unitId.get(u.parent);
      if (!parentId) throw new Error(`Unit "${u.name}" points at a parent that was not created.`);
      const found = isDry(parentId)
        ? null
        : await tx.orgUnit.findFirst({
            where: { OR: [{ legacyId: u.legacyId }, { parentId, name: u.name }] },
            select: { id: true, legacyId: true },
          });
      note(counts.orgUnits, !!found);
      if (found) {
        if (apply && !found.legacyId) await tx.orgUnit.update({ where: { id: found.id }, data: { legacyId: u.legacyId } });
        unitId.set(u.key, found.id);
      } else if (apply) {
        const row = await tx.orgUnit.create({
          data: { name: u.name, type: u.type, parentId, legacyId: u.legacyId },
          select: { id: true },
        });
        unitId.set(u.key, row.id);
      } else unitId.set(u.key, `${DRY}unit:${u.key}`);
    }

    // Users. An existing account is left exactly as it is: no password or role is overwritten.
    const userId = new Map<string, string>();
    for (const u of plan.users) {
      const found = await tx.user.findFirst({
        where: { OR: [{ legacyId: u.legacyId }, { email: u.email }, { employeeId: u.employeeId }] },
        select: { id: true, legacyId: true },
      });
      note(counts.users, !!found);
      if (found) {
        if (apply && !found.legacyId) await tx.user.update({ where: { id: found.id }, data: { legacyId: u.legacyId } });
        userId.set(u.legacyId, found.id);
      } else if (apply) {
        const dId = u.designationName ? designationId.get(u.designationName.toLowerCase()) : undefined;
        const row = await tx.user.create({
          data: {
            legacyId: u.legacyId,
            employeeId: u.employeeId,
            fullName: u.fullName,
            email: u.email,
            passwordHash: u.passwordHash,
            emailVerifiedAt: u.emailVerified,
            systemRole: u.systemRole,
            accountStatus: u.accountStatus,
            ...(dId && !isDry(dId) ? { designationId: dId } : {}),
          },
          select: { id: true },
        });
        userId.set(u.legacyId, row.id);
      } else userId.set(u.legacyId, `${DRY}user:${u.legacyId}`);
    }

    // Memberships and tool permissions
    for (const m of plan.memberships) {
      const uid = userId.get(m.userLegacyId);
      const nid = unitId.get(m.unitKey);
      if (!uid || !nid) throw new Error('A membership points at a user or unit that was not created.');
      const found = isDry(uid) || isDry(nid) ? null : await tx.membership.findFirst({ where: { userId: uid, unitId: nid }, select: { id: true } });
      note(counts.memberships, !!found);
      if (!found && apply) await tx.membership.create({ data: { userId: uid, unitId: nid, position: m.position } });
    }
    for (const p of plan.permissions) {
      const uid = userId.get(p.userLegacyId);
      if (!uid) throw new Error('A permission points at a user that was not created.');
      const found = isDry(uid) ? null : await tx.userToolPermission.findFirst({ where: { userId: uid, permission: p.permission }, select: { id: true } });
      note(counts.toolPermissions, !!found);
      if (!found && apply) await tx.userToolPermission.create({ data: { userId: uid, permission: p.permission } });
    }

    // Profiles
    for (const p of plan.profiles) {
      const found = await tx.profile.findFirst({
        where: { OR: [{ legacyId: p.legacyId }, { name: { equals: p.name, mode: 'insensitive' } }] },
        select: { id: true, legacyId: true },
      });
      note(counts.profiles, !!found);
      if (found && apply && !found.legacyId) await tx.profile.update({ where: { id: found.id }, data: { legacyId: p.legacyId } });
      if (!found && apply) await tx.profile.create({ data: { name: p.name, legacyId: p.legacyId } });
    }
  };

  // One transaction: if anything fails nothing is written.
  if (apply) await db.$transaction(run);
  else await run(db);
  return counts;
};

export const formatCounts = (counts: Counts): string => {
  const pad = (s: string, n: number) => s.padEnd(n);
  const lines = [`${pad('table', 18)}${pad('planned', 10)}${pad('created', 10)}existing`];
  for (const [name, c] of Object.entries(counts)) {
    lines.push(`${pad(name, 18)}${pad(String(c.planned), 10)}${pad(String(c.created), 10)}${c.existing}`);
  }
  return lines.join('\n');
};
