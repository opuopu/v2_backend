// ADR 0140: demo Direct Clients for a local database. Never for production.
//
//   npm run db:seed:dc            adds the demo clients (skips numbers that already exist)
//   npm run db:seed:dc -- --remove  deletes exactly the clients below (by number), with their members, messages and audit rows
//
// Touches only dc_* tables. Routing uses the first active Operation service line with a Head, a team under it and
// a Sales team, when the local database has them.
import { prisma } from '../src/lib/prisma';
import { applyRouting } from '../src/modules/DirectClient/dc.membership';

type Demo = {
  name: string;
  number: string;
  country: string;
  projectName: string | null;
  route: 'full' | 'salesOnly' | 'none';
  unknown?: boolean;
  messages: { dir: 'IN' | 'OUT'; body: string; minutesAgo: number }[];
};

const DEMO_CLIENTS: Demo[] = [
  {
    name: 'Hannah Whitfield',
    number: '+12025550143',
    country: 'US',
    projectName: 'Bakery website refresh',
    route: 'full',
    messages: [
      { dir: 'IN', body: 'Hi, can we move the launch to Friday?', minutesAgo: 90 },
      { dir: 'OUT', body: 'Yes, Friday works. We will send the staging link today.', minutesAgo: 75 },
      { dir: 'IN', body: 'Great, thank you!', minutesAgo: 60 },
    ],
  },
  {
    name: 'Rafiq Chowdhury',
    number: '+8801712345678',
    country: 'BD',
    projectName: 'Clinic booking app',
    route: 'full',
    messages: [{ dir: 'IN', body: 'Assalamu alaikum. Is the first design ready to review?', minutesAgo: 60 * 30 }],
  },
  {
    name: 'Oliver Bennett',
    number: '+447400123456',
    country: 'GB',
    projectName: 'Shopify store migration',
    route: 'salesOnly',
    messages: [],
  },
  {
    name: 'Mia Thompson',
    number: '+61491570156',
    country: 'AU',
    projectName: null,
    route: 'none',
    unknown: true,
    messages: [{ dir: 'IN', body: 'Hello, a friend sent me your number. Do you build mobile apps?', minutesAgo: 20 }],
  },
];

const numbers = DEMO_CLIENTS.map((d) => d.number);

const remove = async () => {
  const clients = await prisma.directClient.findMany({ where: { whatsappNumber: { in: numbers } }, select: { id: true } });
  const ids = clients.map((c) => c.id);
  await prisma.$transaction([
    prisma.dcAuditLog.deleteMany({ where: { clientId: { in: ids } } }),
    prisma.directClient.deleteMany({ where: { id: { in: ids } } }),
  ]);
  console.log(`Removed ${ids.length} demo Direct Client(s).`);
};

const findRouting = async () => {
  const lineHead = await prisma.membership.findFirst({
    where: { position: 'HEAD', unit: { type: 'SERVICE_LINE', isActive: true }, user: { accountStatus: 'ACTIVE', deletedAt: null, systemRole: 'USER' } },
    select: { userId: true, unitId: true },
    orderBy: { createdAt: 'asc' },
  });
  const team = lineHead
    ? await prisma.orgUnit.findFirst({ where: { parentId: lineHead.unitId, type: 'TEAM', isActive: true }, select: { id: true }, orderBy: { name: 'asc' } })
    : null;
  const salesTeam = await prisma.orgUnit.findFirst({
    where: { type: 'TEAM', isActive: true, parent: { departmentKind: 'SALES' } },
    select: { id: true },
    orderBy: { name: 'asc' },
  });
  return { opsManagerId: lineHead?.userId ?? null, teamId: team?.id ?? null, salesTeamId: salesTeam?.id ?? null };
};

const add = async () => {
  const routing = await findRouting();
  const now = Date.now();
  let created = 0;
  for (const d of DEMO_CLIENTS) {
    if (await prisma.directClient.findUnique({ where: { whatsappNumber: d.number }, select: { id: true } })) continue;
    await prisma.$transaction(async (tx) => {
      const client = await tx.directClient.create({
        data: {
          name: d.name,
          whatsappNumber: d.number,
          countryCode: d.country,
          projectName: d.projectName,
          status: d.unknown ? 'UNASSIGNED' : 'ACTIVE',
          waProfileName: d.unknown ? d.name : null,
        },
      });
      const r =
        d.route === 'full' ? routing : d.route === 'salesOnly' ? { opsManagerId: null, teamId: null, salesTeamId: routing.salesTeamId } : null;
      if (r) await applyRouting(tx, { clientId: client.id, actorId: null, routing: r });
      await tx.dcAuditLog.create({ data: { clientId: client.id, action: 'CLIENT_ADDED', changes: { seed: true } } });

      const sender = (await tx.dcMember.findFirst({ where: { clientId: client.id, leftAt: null, side: 'OPERATION' }, select: { userId: true } }))?.userId ?? null;
      let lastId: bigint | null = null;
      let lastAt: Date | null = null;
      let lastIn: Date | null = null;
      let lastOut: Date | null = null;
      let unread = 0;
      for (const m of d.messages) {
        const at = new Date(now - m.minutesAgo * 60_000);
        const row = await tx.dcMessage.create({
          data: {
            clientId: client.id,
            direction: m.dir,
            kind: 'TEXT',
            body: m.body,
            senderId: m.dir === 'OUT' ? sender : null,
            sendStatus: m.dir === 'OUT' ? 'READ' : null,
            statusAt: m.dir === 'OUT' ? at : null,
            createdAt: at,
          },
        });
        lastId = row.id;
        lastAt = at;
        if (m.dir === 'IN') {
          lastIn = at;
          unread += 1;
        } else {
          lastOut = at;
          unread = 0;
        }
      }
      await tx.directClient.update({
        where: { id: client.id },
        data: {
          lastMessageId: lastId,
          lastMessageAt: lastAt,
          lastClientMessageAt: lastIn,
          lastOurReplyAt: lastOut,
          reachability: lastIn ? 'VERIFIED' : 'UNKNOWN',
        },
      });
      if (unread) await tx.dcMember.updateMany({ where: { clientId: client.id, leftAt: null }, data: { unreadCount: unread } });
    });
    created += 1;
  }
  console.log(`Added ${created} demo Direct Client(s). Routing used: ${JSON.stringify(routing)}`);
};

const main = async () => {
  if (process.env.NODE_ENV === 'production') throw new Error('seed-direct-clients refuses to run with NODE_ENV=production');
  if (process.argv.includes('--remove')) await remove();
  else await add();
};

main()
  .catch((e) => {
    console.error(e instanceof Error ? e.message : 'Direct Clients seed failed');
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
