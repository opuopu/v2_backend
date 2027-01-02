// Read-only. The tip rule of 2027-01-02: an Order Number with _ is a tip only when the part after the first _ is empty,
// digits, or TIP/TIPS (+ digits). This lists the rows of the current KAM tab that were tips under the old rule (anything
// after _) and are normal orders under the new one, with client, profile and team, and whether the portal already has
// them. Writes nothing. The new rule is written out here, so it runs on code that does not have it yet.
//
// Usage: npm run kam:tip-rule-dry-run

const OLD_TIP = /^([^_|]+)_/;
const NEW_TIP = /^([^_|]+)_(?:\d*|TIPS?\d*)$/i;

async function main() {
  await import('dotenv/config');
  const { prisma } = await import('../src/lib/prisma');
  const { readSheetTab } = await import('../src/lib/google/readTab');
  const { findHeaders } = await import('../src/lib/google/headers');
  const { headerRowOf } = await import('../src/modules/Sync/kam.writeBack');
  const { normaliseOrderNumber } = await import('../src/modules/Sync/kam.mirror');
  const { teamPartOf } = await import('../src/modules/Sync/kam.row');
  const { normaliseAliasText } = await import('../src/modules/TeamAlias/teamAlias.utils');
  try {
    const source = await prisma.sheetSource.findFirst({ where: { isCurrent: true }, select: { spreadsheetId: true, tabName: true } });
    if (!source) return console.log('No current KAM tab.');
    const rows = await readSheetTab(source.spreadsheetId, source.tabName);
    const at = headerRowOf(rows)?.at ?? 0;
    const h = findHeaders(rows[at] ?? []);
    if (!h.ok) return console.log(`Missing column(s): ${h.missing.join(', ')}`);
    const { orderNumber: numCol, deliveredBy: dbCol, status: stCol } = h.columns.optional;
    if (numCol === undefined) return console.log('No Order Number column.');
    const { clientUserId: cCol, profileName: pCol } = h.columns.required;

    const teams = await prisma.orgUnit.findMany({ where: { type: 'TEAM' }, select: { id: true, name: true } });
    const aliases = await prisma.teamAlias.findMany({ select: { teamId: true, text: true } });
    const teamOf = new Map<string, string>();
    for (const t of teams) teamOf.set(normaliseAliasText(t.name), t.name);
    for (const a of aliases) {
      const t = teams.find((x) => x.id === a.teamId);
      if (t) teamOf.set(normaliseAliasText(a.text), t.name);
    }

    const found = rows.flatMap((r, i) => {
      const key = normaliseOrderNumber(r[numCol] ?? '');
      if (i <= at || !key || !OLD_TIP.test(key) || NEW_TIP.test(key)) return [];
      const deliveredBy = dbCol === undefined ? '' : (r[dbCol] ?? '').trim();
      return [{ sheetRow: i + 1, key, number: (r[numCol] ?? '').trim(), client: (r[cCol] ?? '').trim(), profile: (r[pCol] ?? '').trim(), deliveredBy, status: stCol === undefined ? '' : (r[stCol] ?? '').trim() }];
    });
    const keys = found.map((f) => f.key);
    const [orders, tips] = await Promise.all([
      prisma.order.findMany({ where: { orderKey: { in: keys } }, select: { orderKey: true } }),
      prisma.orderTip.findMany({ where: { tipKey: { in: keys } }, select: { tipKey: true, amountCents: true, order: { select: { orderNumber: true } } } }),
    ]);
    const inPortal = new Set(orders.map((o) => o.orderKey));
    const tipOf = new Map(tips.map((t) => [t.tipKey, t]));

    console.log(`Tab: ${source.tabName}. Rows that become normal orders under the new tip rule: ${found.length}`);
    console.log('row | order number | client | profile | team (Delivered By) | status | what happens');
    for (const f of found) {
      const team = f.deliveredBy ? (teamOf.get(teamPartOf(f.deliveredBy)) ?? `no portal team for "${f.deliveredBy}"`) : 'no team yet (Needs a team)';
      const tip = tipOf.get(f.key);
      const what = inPortal.has(f.key)
        ? 'already an order in the portal (unchanged)'
        : tip
          ? `new order; its $${(Number(tip.amountCents) / 100).toFixed(2)} comes off the tips of ${tip.order.orderNumber}, so it is counted once`
          : 'new order';
      console.log(`${f.sheetRow} | ${f.number} | ${f.client} | ${f.profile} | ${team} | ${f.status || '-'} | ${what}`);
    }
    console.log('DRY RUN: nothing was changed.');
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
