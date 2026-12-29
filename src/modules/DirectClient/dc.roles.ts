import { departmentKindOf, isAtOrBelow, isLive, isWriter } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';

// ADR 0140 §2: Direct Clients roles come from the org tree. No new role field.

export type DcRoleTag = 'SUPER_ADMIN' | 'OPS_MANAGER' | 'TEAM_LEADER' | 'OPS_MEMBER' | 'SALES_LEADER' | 'SALES_MEMBER';

export type DcRoles = {
  userId: string;
  live: boolean;
  /** May change anything (live and not a Viewer). Viewers never write. */
  writer: boolean;
  superAdmin: boolean;
  /** Head or Deputy of an Operation service line, or of the Operation department. */
  isOpsManager: boolean;
  /** Service lines the person manages (the department gives every line under it). */
  opsManagerLines: string[];
  /** Head (not Deputy) of these lines: only they are listed as a client's Ops Manager. */
  opsHeadLines: string[];
  /** Operation teams under the managed lines. */
  opsManagedTeams: string[];
  /** Head of an Operation team. */
  isTeamLeader: boolean;
  ledTeams: string[];
  /** Deputy or Member of an Operation team. */
  opsMemberTeams: string[];
  /** Head or Deputy of a Sales team, or Head, Deputy or Manager of the Sales department (all Sales teams). */
  isSalesLeader: boolean;
  salesLeaderTeams: string[];
  /** Member of a Sales team. */
  salesMemberTeams: string[];
  roleTags: DcRoleTag[];
  /** Super Admin, Ops Managers and Sales Leaders see client names and numbers (ADR 0140 §5). */
  maySeeNames: boolean;
};

const add = (set: Set<string>, ids: Iterable<string>) => {
  for (const id of ids) set.add(id);
};

export const dcRoles = (actor: Actor, tree: OrgTree): DcRoles => {
  const live = isLive(actor);
  const superAdmin = live && actor.systemRole === 'SUPER_ADMIN';
  const lines = new Set<string>();
  const headLines = new Set<string>();
  const led = new Set<string>();
  const opsMember = new Set<string>();
  const salesLed = new Set<string>();
  const salesMember = new Set<string>();
  const nodes = [...tree.values()];
  const below = (unitId: string, type: 'SERVICE_LINE' | 'TEAM') =>
    nodes.filter((n) => n.type === type && n.isActive && isAtOrBelow(tree, n.id, unitId)).map((n) => n.id);

  if (live) {
    for (const m of actor.memberships) {
      const u = tree.get(m.unitId);
      if (!u || !u.isActive) continue;
      const kind = departmentKindOf(tree, u.id);
      const leads = m.position !== 'MEMBER';
      if (kind === 'OPERATION') {
        if (u.type === 'TEAM') {
          if (m.position === 'HEAD') led.add(u.id);
          else opsMember.add(u.id);
        } else if (leads) {
          const ls = below(u.id, 'SERVICE_LINE');
          add(lines, ls);
          if (m.position === 'HEAD' && u.type === 'SERVICE_LINE') headLines.add(u.id);
        }
      } else if (kind === 'SALES') {
        if (u.type === 'TEAM') {
          if (leads) salesLed.add(u.id);
          else salesMember.add(u.id);
        } else if (u.type === 'DEPARTMENT' && leads) {
          add(salesLed, below(u.id, 'TEAM'));
        }
      }
    }
  }

  const opsManagedTeams = new Set<string>();
  for (const l of lines) add(opsManagedTeams, below(l, 'TEAM'));
  for (const t of salesLed) salesMember.delete(t);

  const roleTags: DcRoleTag[] = [];
  if (superAdmin) roleTags.push('SUPER_ADMIN');
  if (lines.size) roleTags.push('OPS_MANAGER');
  if (led.size) roleTags.push('TEAM_LEADER');
  if (opsMember.size) roleTags.push('OPS_MEMBER');
  if (salesLed.size) roleTags.push('SALES_LEADER');
  if (salesMember.size) roleTags.push('SALES_MEMBER');

  return {
    userId: actor.id,
    live,
    writer: isWriter(actor),
    superAdmin,
    isOpsManager: lines.size > 0,
    opsManagerLines: [...lines],
    opsHeadLines: [...headLines],
    opsManagedTeams: [...opsManagedTeams],
    isTeamLeader: led.size > 0,
    ledTeams: [...led],
    opsMemberTeams: [...opsMember],
    isSalesLeader: salesLed.size > 0,
    salesLeaderTeams: [...salesLed],
    salesMemberTeams: [...salesMember],
    roleTags,
    maySeeNames: superAdmin || lines.size > 0 || salesLed.size > 0,
  };
};
