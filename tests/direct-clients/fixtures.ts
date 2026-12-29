import type { Actor, OrgNode, OrgTree, Position } from '../../src/authz/types';

// Operation department → two service lines → teams; Sales department → two teams; BDT department.
const nodes: OrgNode[] = [
  { id: 'ops', type: 'DEPARTMENT', departmentKind: 'OPERATION', parentId: null, isActive: true },
  { id: 'web', type: 'SERVICE_LINE', departmentKind: null, parentId: 'ops', isActive: true },
  { id: 'app', type: 'SERVICE_LINE', departmentKind: null, parentId: 'ops', isActive: true },
  { id: 'crafters', type: 'TEAM', departmentKind: null, parentId: 'web', isActive: true },
  { id: 'pixels', type: 'TEAM', departmentKind: null, parentId: 'web', isActive: true },
  { id: 'mobile', type: 'TEAM', departmentKind: null, parentId: 'app', isActive: true },
  { id: 'sales', type: 'DEPARTMENT', departmentKind: 'SALES', parentId: null, isActive: true },
  { id: 'falcon', type: 'TEAM', departmentKind: null, parentId: 'sales', isActive: true },
  { id: 'eagle', type: 'TEAM', departmentKind: null, parentId: 'sales', isActive: true },
  { id: 'bdt', type: 'DEPARTMENT', departmentKind: 'BDT', parentId: null, isActive: true },
];
export const tree: OrgTree = new Map(nodes.map((n) => [n.id, n]));

export const actor = (id: string, memberships: [string, Position][] = [], systemRole: Actor['systemRole'] = 'USER'): Actor => ({
  id,
  systemRole,
  accountStatus: 'ACTIVE',
  deleted: false,
  memberships: memberships.map(([unitId, position]) => ({ unitId, position })),
  toolPermissions: [],
  isComplaintManager: false,
});
