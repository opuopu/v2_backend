import type { Prisma } from '../../../generated/prisma/client';
import { getOrgTree } from '../../authz/orgTree';
import { departmentKindOf } from '../../authz/rules';
import type { Actor, Position } from '../../authz/types';
import type { NotificationType } from '../Notification/notification.constant';
import { notify } from '../Notification/notification.service';
import { dcRoles } from './dc.roles';

// stub, replaced at merge: T-417 (branch dc-api) owns the real file with the same exports (DC_NOTICE, notifyDc,
// salesLeaderIds, notifyDcUnassigned). This copy works the same way so the WhatsApp worker can be tested on its own.

type Db = Prisma.TransactionClient;
export type DcNoticeClient = { id: string; name: string; projectName: string | null };

// The real file uses NOTIFICATION_TYPE.DC_* (same strings), added to the union by T-417.
export const DC_NOTICE = {
  CLIENT_ROUTED: 'dc.client_routed',
  TEAM_SET: 'dc.team_set',
  ADDED_TO_CHAT: 'dc.added_to_chat',
  UNASSIGNED_CLIENT: 'dc.unassigned_client',
  REPLY_REMINDER: 'dc.reply_reminder',
} as unknown as Record<'CLIENT_ROUTED' | 'TEAM_SET' | 'ADDED_TO_CHAT' | 'UNASSIGNED_CLIENT' | 'REPLY_REMINDER', NotificationType>;

const maySeeNames = async (tx: Db, ids: string[]): Promise<Set<string>> => {
  const [tree, users] = await Promise.all([
    getOrgTree(),
    tx.user.findMany({ where: { id: { in: ids } }, select: { id: true, systemRole: true, accountStatus: true, deletedAt: true, memberships: { select: { unitId: true, position: true } } } }),
  ]);
  const out = new Set<string>();
  for (const u of users) {
    const actor: Actor = {
      id: u.id,
      systemRole: u.systemRole,
      accountStatus: u.accountStatus,
      deleted: u.deletedAt !== null,
      memberships: u.memberships.map((m) => ({ unitId: m.unitId, position: m.position as Position })),
      toolPermissions: [],
      isComplaintManager: false,
    };
    if (dcRoles(actor, tree).maySeeNames) out.add(u.id);
  }
  return out;
};

export const notifyDc = async (
  tx: Db,
  recipients: string[],
  type: NotificationType,
  client: DcNoticeClient,
  extra: Record<string, string | number | boolean | null> = {},
): Promise<{ publish: () => Promise<void> }> => {
  const ids = [...new Set(recipients)];
  if (!ids.length) return { publish: async () => undefined };
  const named = await maySeeNames(tx, ids);
  const base = { ...extra, clientId: client.id, projectName: client.projectName };
  const a = await notify(tx, ids.filter((id) => named.has(id)), type, { ...base, clientName: client.name });
  const b = await notify(tx, ids.filter((id) => !named.has(id)), type, base);
  return { publish: async () => void (await Promise.all([a.publish(), b.publish()])) };
};

export const salesLeaderIds = async (tx: Db): Promise<string[]> => {
  const tree = await getOrgTree();
  const units = [...tree.values()].filter((n) => n.isActive && departmentKindOf(tree, n.id) === 'SALES');
  const rows = await tx.membership.findMany({
    where: {
      user: { accountStatus: 'ACTIVE', deletedAt: null },
      OR: [
        { unitId: { in: units.filter((n) => n.type === 'TEAM').map((n) => n.id) }, position: { in: ['HEAD', 'DEPUTY'] } },
        { unitId: { in: units.filter((n) => n.type === 'DEPARTMENT').map((n) => n.id) }, position: { in: ['HEAD', 'DEPUTY', 'MANAGER'] } },
      ],
    },
    select: { userId: true },
  });
  return [...new Set(rows.map((r) => r.userId))];
};

/** An unknown number wrote in: tell the Super Admins and the Sales Leaders. */
export const notifyDcUnassigned = async (tx: Db, client: DcNoticeClient) => {
  const admins = await tx.user.findMany({ where: { systemRole: 'SUPER_ADMIN', accountStatus: 'ACTIVE', deletedAt: null }, select: { id: true } });
  return notifyDc(tx, [...admins.map((a) => a.id), ...(await salesLeaderIds(tx))], DC_NOTICE.UNASSIGNED_CLIENT, client);
};
