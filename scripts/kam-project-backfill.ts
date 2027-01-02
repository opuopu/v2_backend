// Projects out of step with their current order. A project is listed when its current order is open (not Delivered or
// Cancelled in KAM) and either the project's status is Delivered or Cancelled, or the project's KAM tab is not the tab
// its current order was last read from. Such a project is left out of the current month's lists.
//
// --apply sets, per project: the status to its current order's KAM status (when the project was Delivered/Cancelled),
// and the tab and sheet row to the current order's (when they differ). A KAM_STATUS line is written for a status
// change, as the sync does. Nothing is deleted. One transaction per project.
//
// Usage: npm run kam:project-backfill             (dry run, the default: lists every project and what would change)
//        npm run kam:project-backfill -- --apply  (applies)

const CLOSED = ['DELIVERED', 'CANCELLED'] as const;

async function main() {
  await import('dotenv/config');
  const apply = process.argv.slice(2).includes('--apply');
  const { prisma } = await import('../src/lib/prisma');
  try {
    const rows = await prisma.project.findMany({
      where: { currentOrder: { kamStatus: { notIn: [...CLOSED] } } },
      select: {
        id: true,
        clientUserId: true,
        profileName: true,
        status: true,
        sourceId: true,
        source: { select: { tabName: true } },
        team: { select: { name: true } },
        currentOrder: { select: { orderNumber: true, orderKey: true, kamStatus: true, sourceId: true, sheetRow: true, source: { select: { tabName: true } } } },
      },
      orderBy: [{ clientUserId: 'asc' }, { id: 'asc' }],
    });
    const out = rows.flatMap((p) => {
      const o = p.currentOrder!;
      const statusOff = (CLOSED as readonly string[]).includes(p.status);
      const tabOff = !!o.sourceId && p.sourceId !== o.sourceId;
      return statusOff || tabOff ? [{ p, o, statusOff, tabOff }] : [];
    });
    console.log(`Projects out of step with their open current order: ${out.length}`);
    console.log('client | profile | team | current order | project status → new | project tab → new');
    for (const { p, o, statusOff, tabOff } of out) {
      const status = statusOff ? `${p.status} → ${o.kamStatus}` : `${p.status} (unchanged)`;
      const tab = tabOff ? `${p.source?.tabName ?? 'none'} → ${o.source?.tabName ?? 'none'}` : `${p.source?.tabName ?? 'none'} (unchanged)`;
      console.log(`${p.clientUserId} | ${p.profileName ?? '-'} | ${p.team?.name ?? 'no team'} | ${o.orderNumber ?? o.orderKey} (${o.kamStatus}) | ${status} | ${tab}`);
    }
    if (!apply) {
      console.log('DRY RUN: nothing was changed. Add --apply to change these projects.');
      return;
    }
    const now = new Date();
    let done = 0;
    for (const { p, o, statusOff, tabOff } of out) {
      await prisma.$transaction(async (tx) => {
        await tx.project.update({
          where: { id: p.id },
          data: { ...(statusOff ? { status: o.kamStatus, workActivityAt: now } : {}), ...(tabOff ? { sourceId: o.sourceId, sheetRow: o.sheetRow, notInSheetAt: null } : {}) },
        });
        if (statusOff) await tx.workEvent.create({ data: { projectId: p.id, type: 'KAM_STATUS', meta: { from: p.status, to: o.kamStatus }, createdAt: now } });
      });
      done++;
    }
    console.log(`Applied: ${done} project(s) changed.`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
