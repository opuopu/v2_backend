import type {
  Actor,
  MembershipRef,
  OrgNode,
  OrgTree,
  Person,
  ToolPermission,
} from '../../src/authz/types';

// A small org tree covering every unit type:
//   S (Sales dept) -> ST1, ST2 (sales teams)
//   O (Operation dept) -> FSD, SMM (service lines)
//   FSD -> T1, T2 (ops teams); SMM -> T3
const node = (
  id: string,
  type: OrgNode['type'],
  parentId: string | null,
  departmentKind: OrgNode['departmentKind'] = null,
): OrgNode => ({ id, type, parentId, departmentKind, isActive: true });

export const tree: OrgTree = new Map(
  [
    node('S', 'DEPARTMENT', null, 'SALES'),
    node('ST1', 'TEAM', 'S'),
    node('ST2', 'TEAM', 'S'),
    node('O', 'DEPARTMENT', null, 'OPERATION'),
    node('FSD', 'SERVICE_LINE', 'O'),
    node('SMM', 'SERVICE_LINE', 'O'),
    node('T1', 'TEAM', 'FSD'),
    node('T2', 'TEAM', 'FSD'),
    node('T3', 'TEAM', 'SMM'),
  ].map((n) => [n.id, n]),
);

const m = (unitId: string, position: MembershipRef['position']): MembershipRef => ({
  unitId,
  position,
});

export const person = (
  id: string,
  memberships: MembershipRef[] = [],
  extra: Partial<Person> = {},
): Person => ({
  id,
  systemRole: 'USER',
  accountStatus: 'ACTIVE',
  deleted: false,
  memberships,
  ...extra,
});

export const actor = (
  id: string,
  memberships: MembershipRef[] = [],
  extra: Partial<Actor> = {},
): Actor => ({
  ...person(id, memberships),
  toolPermissions: [] as ToolPermission[],
  isComplaintManager: false,
  ...extra,
});

export const sa = actor('sa', [], { systemRole: 'SUPER_ADMIN' });
export const viewer = actor('viewer', [], { systemRole: 'VIEWER' });
export const salesLead = actor('salesLead', [m('S', 'HEAD')]);
export const stl1 = actor('stl1', [m('ST1', 'HEAD')]);
export const salesMember = actor('salesMember', [m('ST1', 'MEMBER')]);
export const opsHead = actor('opsHead', [m('O', 'HEAD')]);
export const fsdMgr = actor('fsdMgr', [m('FSD', 'HEAD')]);
export const smmMgr = actor('smmMgr', [m('SMM', 'HEAD')]);
export const tl1 = actor('tl1', [m('T1', 'HEAD')]);
export const co1 = actor('co1', [m('T1', 'DEPUTY')]);
export const co1b = actor('co1b', [m('T1', 'DEPUTY')]);
export const dev1 = actor('dev1', [m('T1', 'MEMBER')]);
export const dev2 = actor('dev2', [m('T2', 'MEMBER')]);
export const dev3 = actor('dev3', [m('T3', 'MEMBER')]);

export const mem = m;
