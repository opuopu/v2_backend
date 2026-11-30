import type { Prisma } from '../generated/prisma/client';

// ADR 0036: Sales and BDT have no sub-departments any more. This moves the teams of every Sales or BDT
// service line directly under the department, turns each service-line Head or Deputy into a department
// Manager (the membership row is moved, so one unit per person still holds), and closes the emptied lines.
// A Head or Deputy set directly on the Sales or BDT department also becomes a Manager.
//
// Usage: npm run flatten:sales-bdt              (dry run, the default: prints the report, writes nothing)
//        npm run flatten:sales-bdt -- --apply   (writes everything in one transaction)
// --apply runs only after the client has approved the dry-run report.

type Db = Prisma.TransactionClient;
type Kind = 'SALES' | 'BDT';

export type FlattenPlan = {
  departments: { id: string; name: string; kind: Kind }[];
  teamMoves: { teamId: string; teamName: string; newName: string; fromLineId: string; fromLineName: string; toDepartmentId: string }[];
  managerChanges: {
    membershipId: string;
    userId: string;
    userName: string;
    employeeId: string;
    fromUnitId: string;
    fromUnitName: string;
    fromPosition: 'HEAD' | 'DEPUTY';
    toDepartmentId: string;
    /** The person already has a membership on the department: that row becomes MANAGER and this one is removed. */
    mergeIntoMembershipId: string | null;
  }[];
  memberMoves: { membershipId: string; userId: string; userName: string; fromLineId: string; toDepartmentId: string; mergeIntoMembershipId: string | null }[];
  linesToClose: { id: string; name: string; kind: Kind; isActive: boolean }[];
  warnings: string[];
};

const KINDS: Kind[] = ['SALES', 'BDT'];

const memberSelect = {
  id: true,
  userId: true,
  unitId: true,
  position: true,
  user: { select: { fullName: true, employeeId: true } },
} as const;

/** Reads the database and works out every change. Writes nothing. */
export const buildFlattenPlan = async (db: Db): Promise<FlattenPlan> => {
  const plan: FlattenPlan = { departments: [], teamMoves: [], managerChanges: [], memberMoves: [], linesToClose: [], warnings: [] };
  const depts = await db.orgUnit.findMany({
    where: { type: 'DEPARTMENT', departmentKind: { in: KINDS } },
    select: { id: true, name: true, departmentKind: true },
  });
  for (const dept of depts) {
    const kind = dept.departmentKind as Kind;
    plan.departments.push({ id: dept.id, name: dept.name, kind });

    // Names already used under the department, lower-cased, so moved teams do not clash.
    const taken = new Set(
      (await db.orgUnit.findMany({ where: { parentId: dept.id }, select: { name: true } })).map((u) => u.name.toLowerCase()),
    );
    // Who already has a row on the department itself (unique userId + unitId).
    const onDept = new Map(
      (await db.membership.findMany({ where: { unitId: dept.id }, select: memberSelect })).map((m) => [m.userId, m]),
    );
    for (const m of onDept.values()) {
      if (m.position === 'HEAD' || m.position === 'DEPUTY') {
        plan.managerChanges.push({
          membershipId: m.id,
          userId: m.userId,
          userName: m.user.fullName,
          employeeId: m.user.employeeId,
          fromUnitId: dept.id,
          fromUnitName: dept.name,
          fromPosition: m.position,
          toDepartmentId: dept.id,
          mergeIntoMembershipId: null,
        });
      }
    }

    const lines = await db.orgUnit.findMany({
      where: { parentId: dept.id, type: 'SERVICE_LINE' },
      select: { id: true, name: true, isActive: true },
      orderBy: { name: 'asc' },
    });
    for (const line of lines) {
      const children = await db.orgUnit.findMany({
        where: { parentId: line.id },
        select: { id: true, name: true, type: true },
        orderBy: { name: 'asc' },
      });
      for (const child of children) {
        if (child.type !== 'TEAM') {
          plan.warnings.push(`"${child.name}" under "${line.name}" is a ${child.type}, not a team: left in place.`);
          continue;
        }
        let newName = child.name;
        if (taken.has(newName.toLowerCase())) {
          newName = `${child.name} (${line.name})`;
          plan.warnings.push(`Team "${child.name}" clashes with a name under ${dept.name}: it will be renamed "${newName}".`);
        }
        taken.add(newName.toLowerCase());
        plan.teamMoves.push({
          teamId: child.id,
          teamName: child.name,
          newName,
          fromLineId: line.id,
          fromLineName: line.name,
          toDepartmentId: dept.id,
        });
      }

      const members = await db.membership.findMany({ where: { unitId: line.id }, select: memberSelect });
      for (const m of members) {
        const existing = onDept.get(m.userId) ?? null;
        if (m.position === 'HEAD' || m.position === 'DEPUTY') {
          plan.managerChanges.push({
            membershipId: m.id,
            userId: m.userId,
            userName: m.user.fullName,
            employeeId: m.user.employeeId,
            fromUnitId: line.id,
            fromUnitName: line.name,
            fromPosition: m.position,
            toDepartmentId: dept.id,
            mergeIntoMembershipId: existing?.id ?? null,
          });
        } else {
          plan.memberMoves.push({
            membershipId: m.id,
            userId: m.userId,
            userName: m.user.fullName,
            fromLineId: line.id,
            toDepartmentId: dept.id,
            mergeIntoMembershipId: existing?.id ?? null,
          });
        }
      }
      if (children.every((c) => c.type === 'TEAM')) plan.linesToClose.push({ id: line.id, name: line.name, kind, isActive: line.isActive });
    }
  }

  const ops = await db.orgUnit.findFirst({ where: { type: 'DEPARTMENT', departmentKind: 'OPERATION' }, select: { id: true } });
  if (ops) {
    const opsTeams = await db.orgUnit.findMany({ where: { parentId: ops.id, type: 'TEAM', isActive: true }, select: { name: true } });
    for (const t of opsTeams) plan.warnings.push(`Team "${t.name}" sits directly under Operation: not changed, needs a sub-department.`);
    const opsLeads = await db.membership.findMany({
      where: { unitId: ops.id, position: { in: ['HEAD', 'DEPUTY'] } },
      select: memberSelect,
    });
    for (const m of opsLeads) {
      plan.warnings.push(`${m.user.fullName} (${m.user.employeeId}) is ${m.position} of Operation: not changed, needs a decision.`);
    }
  }
  return plan;
};

export const formatFlattenPlan = (plan: FlattenPlan): string => {
  const out: string[] = [];
  const deptName = (id: string) => plan.departments.find((d) => d.id === id)?.name ?? id;
  out.push(`Departments: ${plan.departments.map((d) => `${d.name} (${d.kind})`).join(', ') || 'none'}`);
  out.push(`Teams to move directly under their department: ${plan.teamMoves.length}`);
  for (const t of plan.teamMoves) {
    out.push(`  - ${t.teamName} : ${t.fromLineName} -> ${deptName(t.toDepartmentId)}${t.newName !== t.teamName ? ` (renamed "${t.newName}")` : ''}`);
  }
  out.push(`Heads and Deputies to become department MANAGER: ${plan.managerChanges.length}`);
  for (const m of plan.managerChanges) {
    out.push(`  - ${m.userName} (${m.employeeId}) : ${m.fromPosition} of ${m.fromUnitName} -> MANAGER of ${deptName(m.toDepartmentId)}`);
  }
  out.push(`Plain service-line members to move to the department: ${plan.memberMoves.length}`);
  for (const m of plan.memberMoves) out.push(`  - ${m.userName} -> ${deptName(m.toDepartmentId)}`);
  out.push(`Service lines to close: ${plan.linesToClose.length}`);
  for (const l of plan.linesToClose) out.push(`  - ${l.name} (${l.kind})${l.isActive ? '' : ' (already closed)'}`);
  out.push(`Warnings: ${plan.warnings.length}`);
  for (const w of plan.warnings) out.push(`  - ${w}`);
  return out.join('\n');
};

const audit = (
  db: Db,
  entity: 'ORG_UNIT' | 'MEMBERSHIP',
  entityId: string,
  action: 'UPDATE' | 'STATUS_CHANGE' | 'DELETE',
  changes: Prisma.InputJsonValue,
) => db.auditLog.create({ data: { entity, entityId, action, actorId: null, changes, meta: { reason: 'FLATTEN_SALES_BDT' } }, select: { id: true } });

/** Writes the plan. Call it inside one transaction. */
export const applyFlattenPlan = async (db: Db, plan: FlattenPlan): Promise<void> => {
  for (const t of plan.teamMoves) {
    await db.orgUnit.update({ where: { id: t.teamId }, data: { parentId: t.toDepartmentId, name: t.newName } });
    await audit(db, 'ORG_UNIT', t.teamId, 'UPDATE', {
      before: { parentId: t.fromLineId, name: t.teamName },
      after: { parentId: t.toDepartmentId, name: t.newName },
    });
  }
  for (const m of plan.managerChanges) {
    if (m.mergeIntoMembershipId) {
      await db.membership.update({ where: { id: m.mergeIntoMembershipId }, data: { position: 'MANAGER' } });
      await db.membership.delete({ where: { id: m.membershipId } });
      await audit(db, 'MEMBERSHIP', m.membershipId, 'DELETE', { before: { unitId: m.fromUnitId, position: m.fromPosition }, after: null });
      await audit(db, 'MEMBERSHIP', m.mergeIntoMembershipId, 'UPDATE', { after: { unitId: m.toDepartmentId, position: 'MANAGER' } });
      continue;
    }
    await db.membership.update({ where: { id: m.membershipId }, data: { unitId: m.toDepartmentId, position: 'MANAGER' } });
    await audit(db, 'MEMBERSHIP', m.membershipId, 'UPDATE', {
      before: { unitId: m.fromUnitId, position: m.fromPosition },
      after: { unitId: m.toDepartmentId, position: 'MANAGER' },
    });
  }
  for (const m of plan.memberMoves) {
    if (m.mergeIntoMembershipId) {
      await db.membership.delete({ where: { id: m.membershipId } });
      await audit(db, 'MEMBERSHIP', m.membershipId, 'DELETE', { before: { unitId: m.fromLineId, position: 'MEMBER' }, after: null });
      continue;
    }
    await db.membership.update({ where: { id: m.membershipId }, data: { unitId: m.toDepartmentId } });
    await audit(db, 'MEMBERSHIP', m.membershipId, 'UPDATE', { before: { unitId: m.fromLineId }, after: { unitId: m.toDepartmentId } });
  }
  for (const l of plan.linesToClose) {
    if (!l.isActive) continue;
    await db.orgUnit.update({ where: { id: l.id }, data: { isActive: false } });
    await audit(db, 'ORG_UNIT', l.id, 'STATUS_CHANGE', { before: { isActive: true }, after: { isActive: false } });
  }
};

async function main() {
  await import('dotenv/config');
  const apply = process.argv.slice(2).includes('--apply');
  console.log(apply ? 'APPLY: changes will be written in one transaction.' : 'DRY RUN: nothing will be written. Add --apply to write.');
  const { prisma } = await import('../src/lib/prisma');
  try {
    if (!apply) {
      const plan = await buildFlattenPlan(prisma as unknown as Db);
      console.log(formatFlattenPlan(plan));
      return;
    }
    await prisma.$transaction(
      async (tx) => {
        const plan = await buildFlattenPlan(tx);
        console.log(formatFlattenPlan(plan));
        await applyFlattenPlan(tx, plan);
      },
      { timeout: 120_000 },
    );
    console.log('Applied. Restart the backend so the cached org tree is reloaded.');
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
