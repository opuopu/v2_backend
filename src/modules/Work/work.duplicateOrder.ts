import type { Prisma } from '../../../generated/prisma/client';

// ADR 0143: an Order Number (normalised) has one order in the whole portal. The sync never makes a second project or
// order for a number another project already has; it raises a sync issue (duplicate order) so a person decides.

type Db = Pick<Prisma.TransactionClient, '$queryRaw' | 'syncIssue'>;

export type OrderElsewhere = {
  orderId: string;
  orderKey: string;
  projectId: string;
  clientUserId: string;
  profileName: string;
  deliveredByTeamId: string | null;
  valueCents: bigint | null;
};

/**
 * The orders that hold these keys, by key (the oldest first). Stored keys written before ADR 0143 are compared in
 * the normalised form too; a fallback key (client|profile|date) only as it is.
 */
export const ordersWithKeys = async (
  db: Db,
  keys: readonly string[],
): Promise<Map<string, OrderElsewhere>> => {
  const wanted = [...new Set(keys)].filter(Boolean);
  const out = new Map<string, OrderElsewhere>();
  if (wanted.length === 0) return out;
  const rows = await db.$queryRaw<
    {
      id: string;
      orderKey: string;
      projectId: string;
      clientUserId: string;
      profileName: string;
      deliveredByTeamId: string | null;
      valueCents: bigint | null;
      key: string;
    }[]
  >`
    select o.id, o."orderKey", o."projectId", p."clientUserId", p."profileName", o."deliveredByTeamId", o."valueCents",
      case when o."orderKey" like '%|%' then o."orderKey"
        else upper(regexp_replace(regexp_replace(btrim(o."orderKey"), '^#+', ''), '\\s', '', 'g')) end as key
    from orders o join projects p on p.id = o."projectId"
    where o."orderKey" = any(${wanted}::text[])
      or (o."orderKey" not like '%|%'
        and upper(regexp_replace(regexp_replace(btrim(o."orderKey"), '^#+', ''), '\\s', '', 'g')) = any(${wanted}::text[]))
    order by o."createdAt" asc`;
  for (const r of rows) {
    if (!out.has(r.key))
      out.set(r.key, {
        orderId: r.id,
        orderKey: r.orderKey,
        projectId: r.projectId,
        clientUserId: r.clientUserId,
        profileName: r.profileName,
        deliveredByTeamId: r.deliveredByTeamId,
        valueCents: r.valueCents,
      });
  }
  return out;
};

export const duplicateReason = (
  orderNumber: string,
  at: Pick<OrderElsewhere, 'clientUserId' | 'profileName'>,
) =>
  `Order #${orderNumber} is already in another project (${at.clientUserId} · ${at.profileName}); not added. Check the sheet.`;

/**
 * Opens (or keeps) the sync issue for this row. One that a person has resolved stays resolved: the order is still not
 * added, and the sync log lists it as skipped.
 */
export const raiseDuplicateOrder = async (
  db: Db,
  input: {
    sourceId: string;
    sheetRow: number;
    orderNumber: string;
    at: OrderElsewhere;
    cells?: readonly string[];
    employeeId?: string | null;
  },
): Promise<void> => {
  const detail = `Already in project ${input.at.projectId} (${input.at.clientUserId} · ${input.at.profileName}), order ${input.at.orderId}`;
  await db.syncIssue.upsert({
    where: {
      sourceId_sheetRow_reason: {
        sourceId: input.sourceId,
        sheetRow: input.sheetRow,
        reason: 'DUPLICATE_ORDER_NUMBER',
      },
    },
    create: {
      sourceId: input.sourceId,
      sheetRow: input.sheetRow,
      reason: 'DUPLICATE_ORDER_NUMBER',
      orderNumber: input.orderNumber,
      detail,
      rawRow: {
        cells: [...(input.cells ?? [])],
        employeeId: input.employeeId ?? '',
      },
    },
    update: { orderNumber: input.orderNumber, detail },
  });
};
