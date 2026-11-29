import { canSeeTeamPage, departmentKindOf, isLive, isWriter } from './rules';
import type { Actor, OrgTree } from './types';

export type MenuItem = 'my-work' | 'projects' | 'issues' | 'chat' | 'team' | 'more';

/** A Manager, Team Leader or department Head (or a Deputy left from before ADR 0017) in the Operation department. */
const isOperationLead = (actor: Actor, tree: OrgTree): boolean =>
  actor.memberships.some((m) => m.position !== 'MEMBER' && departmentKindOf(tree, m.unitId) === 'OPERATION');

/**
 * The menu items this person may use. The frontend hides every other item.
 * A Viewer reads every module but has no chat, because chat needs a write.

 * Projects is for Super Admin and the leads of the Operation department: the Managers of its
 * sub-departments and its Team Leaders (no department Head is appointed). Plain Operation members, Sales and Viewers reach orders through
 * Issues and chat (ADR 0021).
 * This only shapes the menu; each route still checks its own rule.
 */
export const menuFor = (actor: Actor, tree?: OrgTree): MenuItem[] => {
  if (!isLive(actor)) return [];
  const items: MenuItem[] = ['my-work'];
  if (actor.systemRole === 'SUPER_ADMIN' || (tree && isOperationLead(actor, tree))) items.push('projects');
  items.push('issues');
  if (isWriter(actor)) items.push('chat');
  // The Team page (client decision 2026-11-28): Super Admin, Viewer and anyone leading a unit. Without a tree, only the first two.
  const seesTeam =
    actor.systemRole === 'SUPER_ADMIN' || actor.systemRole === 'VIEWER' || (tree ? canSeeTeamPage(actor, tree) : false);
  if (seesTeam) items.push('team');
  items.push('more');
  return items;
};
