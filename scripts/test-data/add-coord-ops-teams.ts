// T-328: adds Coord Ops Team B, C and D under "Coord Ops Line", each with a lead, a member and four orders.
// Create only: existing rows are never updated or deleted. Safe to run again.
// Run from backend/: npx ts-node --transpile-only scripts/test-data/add-coord-ops-teams.ts
import bcrypt from 'bcryptjs';

const DAY = 86_400_000;

const TEAMS = [
  { key: 'B', name: 'Coord Ops Team B', lead: '39011', member: '39012' },
  { key: 'C', name: 'Coord Ops Team C', lead: '39013', member: '39014' },
  { key: 'D', name: 'Coord Ops Team D', lead: '39015', member: '39016' },
] as const;

async function main() {
  await import('dotenv/config');
  const password = process.env.TEST_ACCOUNT_PASSWORD ?? '';
  if (password.length < 8 || Buffer.byteLength(password, 'utf8') > 72) throw new Error('TEST_ACCOUNT_PASSWORD missing or invalid');
  const { default: config } = await import('../../src/config');
  const { prisma } = await import('../../src/lib/prisma');
  try {
    const hash = await bcrypt.hash(password, config.bcrypt_salt_rounds);
    const line = await prisma.orgUnit.findFirstOrThrow({ where: { name: 'Coord Ops Line', type: 'SERVICE_LINE' } });
    const ref = await prisma.user.findUniqueOrThrow({ where: { employeeId: '39008' }, select: { email: true } });
    const domain = ref.email.split('@')[1];
    const lead = await prisma.user.findUniqueOrThrow({ where: { employeeId: '39008' }, select: { toolPermissions: { select: { permission: true } } } });
    const member = await prisma.user.findUniqueOrThrow({ where: { employeeId: '39004' }, select: { toolPermissions: { select: { permission: true } } } });
    const proj = await prisma.project.findUniqueOrThrow({ where: { orderNumber: 'COORD-1001' } });
    const out: string[] = [];

    for (const t of TEAMS) {
      let unit = await prisma.orgUnit.findUnique({ where: { parentId_name: { parentId: line.id, name: t.name } } });
      if (!unit) unit = await prisma.orgUnit.create({ data: { name: t.name, type: 'TEAM', parentId: line.id, isTest: true } });

      const users: Record<string, string> = {};
      for (const [id, pos, label, perms] of [
        [t.lead, 'HEAD', `Coord Ops ${t.key} Lead`, lead.toolPermissions],
        [t.member, 'MEMBER', `Coord Ops ${t.key} Member`, member.toolPermissions],
      ] as const) {
        let u = await prisma.user.findUnique({ where: { employeeId: id } });
        if (!u) {
          u = await prisma.user.create({
            data: {
              employeeId: id, fullName: label, email: `coord.ops.${t.key.toLowerCase()}.${pos.toLowerCase()}.test@${domain}`,
              passwordHash: hash, emailVerifiedAt: new Date(), systemRole: 'USER', accountStatus: 'ACTIVE',
              mustChangePassword: true, isTest: true,
              memberships: { create: { unitId: unit.id, position: pos } },
              toolPermissions: { create: perms.map((p) => ({ permission: p.permission })) },
            },
          });
          out.push(`user ${id} ${pos} ${t.name}`);
        }
        users[pos] = u.id;
      }

      const now = Date.now();
      const specs = [
        { n: 1, label: 'late', stage: 'IN_PROGRESS', internal: now - 2 * DAY, assignee: users.MEMBER },
        { n: 2, label: 'due soon', stage: 'IN_PROGRESS', internal: now + 1 * DAY, assignee: users.MEMBER },
        { n: 3, label: 'qc', stage: 'QC', internal: now + 4 * DAY, assignee: users.MEMBER },
        { n: 4, label: 'todo', stage: 'TODO', internal: now + 5 * DAY, assignee: null },
      ] as const;
      for (const s of specs) {
        const orderNumber = `COORD-OPS-${t.key}-${s.n}`;
        if (await prisma.project.findUnique({ where: { orderNumber } })) continue;
        const deadline = new Date(s.internal + 6 * 3_600_000);
        const project = await prisma.project.create({
          data: {
            orderNumber, projectKey: `coord-ops-client-${t.key.toLowerCase()}|coord_test_profile`,
            name: `coord-ops-client-${t.key.toLowerCase()} | coord_test_profile | ${s.label}`,
            sourceId: proj.sourceId, origin: 'KAM', rowHash: orderNumber,
            salesPersonId: proj.salesPersonId, orderDate: new Date(now - 7 * DAY),
            profileName: proj.profileName, profileId: proj.profileId, clientUserId: `coord-ops-client-${t.key.toLowerCase()}`,
            deliveredBy: t.name, teamId: unit.id, serviceLineId: line.id, status: 'WIP',
            deadlineAt: deadline, lastSyncedAt: new Date(),
          },
        });
        const order = await prisma.order.create({
          data: {
            projectId: project.id, orderKey: orderNumber, orderNumber, startDate: new Date(now - 7 * DAY), deadlineAt: deadline,
            deliveredBy: t.name, deliveredByTeamId: unit.id, kamStatus: 'WIP', opsStage: s.stage,
            assigneeId: s.assignee, assignedAt: s.assignee ? new Date() : null, internalDeadlineAt: new Date(s.internal),
            progress: s.stage === 'QC' ? 90 : s.assignee ? 40 : null, sourceId: proj.sourceId,
          },
        });
        await prisma.project.update({ where: { id: project.id }, data: { currentOrderId: order.id } });
        out.push(`order ${orderNumber} (${s.label})`);
      }
    }
    console.log(out.length ? out.join('\n') : 'Nothing to add; all rows exist.');
    console.log('Restart the API so the cached org tree picks up the new teams.');
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exitCode = 1;
});
