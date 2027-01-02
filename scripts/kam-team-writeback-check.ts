// Read-only (ADR 0158). Lists the Delivered By and Order status cells of the current KAM tab that the first sync
// after deploy will write: a cell that names another team than the portal's main team (or is empty), and an NRA
// order that already has a team. Writes nothing to the sheet or the database.
//
// Usage: npm run kam:team-writeback-check

async function main() {
  await import('dotenv/config');
  const { prisma } = await import('../src/lib/prisma');
  const { readSheetTab, sheetCells } = await import('../src/lib/google/readTab');
  const { fillDeliveredBy, readTabForFill } = await import('../src/modules/Sync/kam.writeBack');
  try {
    const tab = await readTabForFill(readSheetTab);
    if (typeof tab === 'string') return console.log(`Nothing to check: ${tab}`);
    const out = await fillDeliveredBy(tab, sheetCells, new Date(), undefined, { dryRun: true });
    if (out.status !== 'done') return console.log(`Delivered By: nothing to write (${out.status === 'nothing' ? out.reason : out.status})`);
    const col = (r: number) => (tab.rows[r - 1] ?? [])[tab.headers.columns.optional.deliveredBy ?? -1] ?? '';
    const over = out.filled.filter((f) => col(f.sheetRow).trim() !== '');
    console.log(`Tab "${tab.source.tabName}": ${out.filled.length} Delivered By cells to write (${over.length} over another team, ${out.filled.length - over.length} empty); ${out.noOption.length} with no dropdown option.`);
    for (const f of out.filled) console.log(`  row ${f.sheetRow} ${f.orderNumber}: "${col(f.sheetRow)}" → "${f.text}"`);
    const nra = await prisma.order.count({ where: { kamStatus: 'NRA', OR: [{ deliveredByTeamId: { not: null } }, { project: { teamId: { not: null } } }] } });
    console.log(`Orders in NRA that already have a team (turn WIP only when a team is next given): ${nra}`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
