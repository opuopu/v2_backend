// Read-only: counts Deliveries that already reached Sales with files attached, and how many of those files are still
// stored (not removed by the retention job). These files are shown again on the Sales Delivery card after the fix.
// Writes nothing.
//
// Usage: npx tsx scripts/count-delivery-files.ts

async function main() {
  await import('dotenv/config');
  const { prisma } = await import('../src/lib/prisma');
  try {
    // Reached Sales: not held (never held, or QC passed) and not deleted.
    const reached = { updateType: 'DELIVERY' as const, cancelledAt: null, OR: [{ qcState: null }, { qcState: 'PASSED' as const }] };
    const [deliveries, withFiles, files, kept, passed, direct] = await Promise.all([
      prisma.workItem.count({ where: reached }),
      prisma.workItem.count({ where: { ...reached, attachments: { some: {} } } }),
      prisma.workItemAttachment.count({ where: { item: reached } }),
      prisma.workItemAttachment.count({ where: { item: reached, removedAt: null } }),
      prisma.workItem.count({ where: { ...reached, qcState: 'PASSED', attachments: { some: {} } } }),
      prisma.workItem.count({ where: { ...reached, qcState: null, attachments: { some: {} } } }),
    ]);
    console.log(`Deliveries that reached Sales: ${deliveries}`);
    console.log(`  with files: ${withFiles} (after QC pass: ${passed}, sent straight: ${direct})`);
    console.log(`  files on them: ${files}, still stored: ${kept}, removed: ${files - kept}`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
