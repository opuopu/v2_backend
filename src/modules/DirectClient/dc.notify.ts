import type { Prisma } from '../../../generated/prisma/client';
import { getOrgTree } from '../../authz/orgTree';
import { departmentKindOf } from '../../authz/rules';
import { NOTIFICATION_TYPE, type NotificationType } from '../Notification/notification.constant';
import { notify } from '../Notification/notification.service';
import { loadDcViewers, superAdminIds } from './dc.context';
import { dcSeesContacts } from './dc.view';

// ADR 0140 §12: Direct Clients notices. Payloads hold clientId and projectName, and clientName only for people who
// may see names. Call inside the transaction; run the returned publish() after it commits.

type Db = Prisma.TransactionClient;
export type DcNoticeClient = { id: string; name: string; projectName: string | null };

export const DC_NOTICE = {
  CLIENT_ROUTED: NOTIFICATION_TYPE.DC_CLIENT_ROUTED,
  TEAM_SET: NOTIFICATION_TYPE.DC_TEAM_SET,
  ADDED_TO_CHAT: NOTIFICATION_TYPE.DC_ADDED_TO_CHAT,
  UNASSIGNED_CLIENT: NOTIFICATION_TYPE.DC_UNASSIGNED_CLIENT,
  REPLY_REMINDER: NOTIFICATION_TYPE.DC_REPLY_REMINDER,
} as const;

export const notifyDc = async (
  tx: Db,
  recipients: string[],
  type: NotificationType,
  client: DcNoticeClient,
  extra: Record<string, string | number | boolean | null> = {},
): Promise<{ publish: () => Promise<void> }> => {
  const ids = [...new Set(recipients)];
  if (!ids.length) return { publish: async () => undefined };
  // ADR 0145: a contact grant for this client (while an active member) also gives the name.
  const [viewers, grantRows] = await Promise.all([
    loadDcViewers(tx, ids),
    tx.dcContactAccess.findMany({ where: { clientId: client.id, userId: { in: ids } }, select: { userId: true } }),
  ]);
  const grantees = grantRows.length
    ? (await tx.dcMember.findMany({ where: { clientId: client.id, userId: { in: grantRows.map((g) => g.userId) }, leftAt: null }, select: { userId: true } })).map((m) => m.userId)
    : [];
  const sees = (id: string) => {
    const v = viewers.get(id);
    return !!v && dcSeesContacts({ ...v, contactClientIds: grantees.includes(id) ? new Set([client.id]) : undefined }, client.id);
  };
  const named = ids.filter((id) => sees(id));
  const hidden = ids.filter((id) => viewers.has(id) && !sees(id));
  const base = { ...extra, clientId: client.id, projectName: client.projectName };
  const a = await notify(tx, named, type, { ...base, clientName: client.name });
  const b = await notify(tx, hidden, type, base);
  return { publish: async () => void (await Promise.all([a.publish(), b.publish()])) };
};

/** Active Sales Leaders: Head or Deputy of a Sales team, or Head, Deputy or Manager of the Sales department. */
export const salesLeaderIds = async (tx: Db): Promise<string[]> => {
  const tree = await getOrgTree();
  const units = [...tree.values()].filter((n) => n.isActive && departmentKindOf(tree, n.id) === 'SALES');
  const teams = units.filter((n) => n.type === 'TEAM').map((n) => n.id);
  const depts = units.filter((n) => n.type === 'DEPARTMENT').map((n) => n.id);
  const rows = await tx.membership.findMany({
    where: {
      user: { accountStatus: 'ACTIVE', deletedAt: null },
      OR: [
        { unitId: { in: teams }, position: { in: ['HEAD', 'DEPUTY'] } },
        { unitId: { in: depts }, position: { in: ['HEAD', 'DEPUTY', 'MANAGER'] } },
      ],
    },
    select: { userId: true },
  });
  return [...new Set(rows.map((r) => r.userId))];
};

/** For T-418: an unknown number wrote in; tell the Super Admins and the Sales Leaders. */
export const notifyDcUnassigned = async (tx: Db, client: DcNoticeClient) =>
  notifyDc(tx, [...(await superAdminIds(tx)), ...(await salesLeaderIds(tx))], DC_NOTICE.UNASSIGNED_CLIENT, client);
