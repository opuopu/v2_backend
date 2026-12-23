import { describe, expect, it } from 'vitest';
import { menuFor } from '../../src/authz/menu';
import * as r from '../../src/authz/rules';
import type { OrgNode, OrgTree } from '../../src/authz/types';
import { actor, dev1, dev2, dev3, fsdMgr, mem, opsHead, person, sa, salesLead, stl1, tl1, tree as base, viewer } from './fixtures';

// ADR 0018: three departments (Sales, Operation, BDT), each with sub-departments that have a Manager,
// then teams with a Leader and members. Super Admin sets up the departments, sub-departments and Managers.
const node = (id: string, type: OrgNode['type'], parentId: string | null, departmentKind: OrgNode['departmentKind'] = null): OrgNode => ({ id, type, parentId, departmentKind, isActive: true });

const tree: OrgTree = new Map([
  ...base,
  ...[
    node('SS', 'SERVICE_LINE', 'S'), // a Sales sub-department
    node('ST3', 'TEAM', 'SS'),
    node('B', 'DEPARTMENT', null, 'BDT'),
    node('BS', 'SERVICE_LINE', 'B'),
    node('BT', 'TEAM', 'BS'),
  ].map((n) => [n.id, n] as const),
]);

const salesMgr = actor('salesMgr', [mem('SS', 'HEAD')]);
const bdtMgr = actor('bdtMgr', [mem('BS', 'HEAD')]);
const bdtDev = person('bdtDev', [mem('BT', 'MEMBER')]);
const salesDev = person('salesDev', [mem('ST3', 'MEMBER')]);
// ADR 0036: Sales and BDT have department Managers and no sub-departments.
const salesDeptMgr = actor('salesDeptMgr', [mem('S', 'MANAGER')]);
const bdtDeptMgr = actor('bdtDeptMgr', [mem('B', 'MANAGER')]);

describe('who sets up the structure', () => {
  it('only Super Admin creates departments and sub-departments', () => {
    expect(r.canCreateDepartmentOrServiceLine(sa)).toBe(true);
    for (const a of [salesLead, opsHead, fsdMgr, salesMgr, bdtMgr, tl1, viewer]) expect(r.canCreateDepartmentOrServiceLine(a)).toBe(false);
  });
  it('an Operation sub-department Manager adds teams in it; a Sales or BDT Manager adds teams straight under the department', () => {
    expect(r.canCreateTeam(fsdMgr, tree, 'FSD')).toBe(true);
    expect(r.canCreateTeam(salesDeptMgr, tree, 'S')).toBe(true);
    expect(r.canCreateTeam(bdtDeptMgr, tree, 'B')).toBe(true);
    expect(r.canCreateTeam(sa, tree, 'S')).toBe(true);
    expect(r.canCreateTeam(sa, tree, 'B')).toBe(true);
  });
  it('refuses another sub-department, another department, BDT sub-departments and a team straight under Operation', () => {
    expect(r.canCreateTeam(fsdMgr, tree, 'SMM')).toBe(false);
    expect(r.canCreateTeam(salesDeptMgr, tree, 'B')).toBe(false);
    expect(r.canCreateTeam(salesDeptMgr, tree, 'FSD')).toBe(false);
    expect(r.canCreateTeam(bdtMgr, tree, 'BS')).toBe(false);
    expect(r.canCreateTeam(sa, tree, 'BS')).toBe(false);
    expect(r.canCreateTeam(sa, tree, 'O')).toBe(false);
    expect(r.canCreateTeam(salesLead, tree, 'S')).toBe(false);
    expect(r.canCreateTeam(opsHead, tree, 'O')).toBe(false);
    expect(r.canCreateTeam(opsHead, tree, 'FSD')).toBe(false);
  });
  it('ADR 0081: Sales may have a sub-department; its Head (or Super Admin when none is set) runs its teams', () => {
    expect(r.unitParentProblem(tree, 'SERVICE_LINE', 'S')).toBeNull();
    expect(r.unitParentProblem(tree, 'SERVICE_LINE', 'B')).toMatch(/Operation or Sales/);
    expect(r.unitParentProblem(tree, 'TEAM', 'SS')).toBeNull();
    expect(r.unitParentProblem(tree, 'TEAM', 'BS')).not.toBeNull();
    expect(r.canCreateTeam(sa, tree, 'SS')).toBe(true);
    expect(r.canCreateTeam(salesMgr, tree, 'SS')).toBe(true);
    expect(r.canCreateTeam(salesMgr, tree, 'S')).toBe(false);
    expect(r.canMoveTeamProfiles(salesMgr, tree, 'ST3')).toBe(true);
    expect(r.canMoveTeamProfiles(salesMgr, tree, 'ST1')).toBe(false);
    // ADR 0112: whoever runs a team adds people to it.
    expect(r.canAddMember(salesMgr, tree, { unitId: 'ST3', target: null, position: 'MEMBER', designationValid: true })).toBe(true);
  });
  it('ADR 0112: the team Lead and the Manager above it add a member; nobody else', () => {
    const add = (a: typeof sa, unitId: string) => r.canAddMember(a, tree, { unitId, target: null, position: 'MEMBER', designationValid: true });
    expect(add(sa, 'ST1')).toBe(true);
    expect(add(stl1, 'ST1')).toBe(true);
    expect(add(stl1, 'ST2')).toBe(false);
    expect(add(tl1, 'T1')).toBe(true);
    expect(add(fsdMgr, 'T1')).toBe(true);
    expect(add(fsdMgr, 'T3')).toBe(false);
    expect(add(dev1, 'T1')).toBe(false);
  });
  it('ADR 0081: BDT has teams straight under it, with members and an optional Lead', () => {
    expect(r.unitParentProblem(tree, 'TEAM', 'B')).toBeNull();
    expect(r.canAddMember(sa, tree, { unitId: 'BT', target: null, position: 'MEMBER', designationValid: true })).toBe(true);
  });
  it('the Manager appoints the Leader of their teams, Sales included; a Leader appoints nobody', () => {
    expect(r.canAppointHead(salesMgr, tree, 'ST3')).toBe(true);
    expect(r.canAppointHead(bdtMgr, tree, 'BT')).toBe(true);
    expect(r.canAppointHead(fsdMgr, tree, 'T1')).toBe(true);
    expect(r.canAppointHead(fsdMgr, tree, 'T3')).toBe(false);
    expect(r.canAppointHead(tl1, tree, 'T1')).toBe(false);
    expect(r.canAppointHead(salesDeptMgr, tree, 'ST3')).toBe(true);
    expect(r.canAppointHead(salesDeptMgr, tree, 'ST1')).toBe(true);
    expect(r.canAppointHead(bdtDeptMgr, tree, 'BT')).toBe(true);
    expect(r.canAppointHead(salesDeptMgr, tree, 'BT')).toBe(false);
    expect(r.canAppointHead(salesDeptMgr, tree, 'S')).toBe(false);
  });
  it('Super Admin appoints a Manager; a Manager does not appoint their own successor', () => {
    expect(r.canAppointHead(sa, tree, 'BS')).toBe(true);
    expect(r.canAppointHead(bdtMgr, tree, 'BS')).toBe(false);
  });
  it('a Manager renames or closes a team but not the sub-department itself', () => {
    expect(r.canEditTeam(fsdMgr, tree, 'T1')).toBe(true);
    expect(r.canEditTeam(fsdMgr, tree, 'T3')).toBe(false);
    expect(r.canEditDepartmentOrServiceLine(fsdMgr)).toBe(false);
  });
});

describe('what a Manager does with people', () => {
  it('removes members and Leaders of their own teams, not of other sub-departments, never self', () => {
    expect(r.canRemoveMember(fsdMgr, tree, dev1, mem('T1', 'MEMBER'))).toBe(true);
    expect(r.canRemoveMember(fsdMgr, tree, tl1, mem('T1', 'HEAD'))).toBe(true);
    expect(r.canRemoveMember(fsdMgr, tree, dev3, mem('T3', 'MEMBER'))).toBe(false);
    expect(r.canRemoveMember(salesMgr, tree, salesDev, mem('ST3', 'MEMBER'))).toBe(true);
    expect(r.canRemoveMember(bdtMgr, tree, bdtDev, mem('BT', 'MEMBER'))).toBe(true);
    expect(r.canRemoveMember(fsdMgr, tree, fsdMgr, mem('FSD', 'HEAD'))).toBe(false);
  });
  it('a department Head removes people anywhere below; a Leader only their own members (ADR 0077); a member and a Viewer nobody', () => {
    expect(r.canRemoveMember(opsHead, tree, dev3, mem('T3', 'MEMBER'))).toBe(true);
    expect(r.canRemoveMember(opsHead, tree, fsdMgr, mem('FSD', 'HEAD'))).toBe(true);
    expect(r.canRemoveMember(tl1, tree, dev1, mem('T1', 'MEMBER'))).toBe(true);
    expect(r.canRemoveMember(tl1, tree, dev3, mem('T3', 'MEMBER'))).toBe(false);
    expect(r.canRemoveMember(dev1, tree, dev2, mem('T2', 'MEMBER'))).toBe(false);
    expect(r.canRemoveMember(viewer, tree, dev1, mem('T1', 'MEMBER'))).toBe(false);
  });
  it('moves a member between two teams that are both in their scope', () => {
    expect(r.canMoveMember(fsdMgr, tree, dev1, mem('T1', 'MEMBER'), 'T2')).toBe(true);
    expect(r.canMoveMember(opsHead, tree, dev1, mem('T1', 'MEMBER'), 'T3')).toBe(true);
    expect(r.canMoveMember(sa, tree, dev1, mem('T1', 'MEMBER'), 'BT')).toBe(true);
  });
  it('refuses a move out of scope, of a Leader, to the same team, to a non-team, or by a Leader or member', () => {
    expect(r.canMoveMember(fsdMgr, tree, dev1, mem('T1', 'MEMBER'), 'T3')).toBe(false);
    expect(r.canMoveMember(fsdMgr, tree, dev3, mem('T3', 'MEMBER'), 'T1')).toBe(false);
    expect(r.canMoveMember(fsdMgr, tree, tl1, mem('T1', 'HEAD'), 'T2')).toBe(false);
    expect(r.canMoveMember(fsdMgr, tree, dev1, mem('T1', 'MEMBER'), 'T1')).toBe(false);
    expect(r.canMoveMember(fsdMgr, tree, dev1, mem('T1', 'MEMBER'), 'FSD')).toBe(false);
    expect(r.canMoveMember(tl1, tree, dev1, mem('T1', 'MEMBER'), 'T2')).toBe(false);
    expect(r.canMoveMember(dev2, tree, dev1, mem('T1', 'MEMBER'), 'T2')).toBe(false);
    expect(r.canMoveMember(viewer, tree, dev1, mem('T1', 'MEMBER'), 'T2')).toBe(false);
  });
  it('refuses a blocked or deleted Manager', () => {
    expect(r.canMoveMember({ ...fsdMgr, accountStatus: 'BLOCKED' }, tree, dev1, mem('T1', 'MEMBER'), 'T2')).toBe(false);
    expect(r.canRemoveMember({ ...fsdMgr, deleted: true }, tree, dev1, mem('T1', 'MEMBER'))).toBe(false);
  });
  it('headsAbove is the screen flag for remove and move', () => {
    expect(r.headsAbove(fsdMgr, tree, 'T1')).toBe(true);
    expect(r.headsAbove(fsdMgr, tree, 'FSD')).toBe(false);
    expect(r.headsAbove(fsdMgr, tree, 'T3')).toBe(false);
    expect(r.headsAbove(opsHead, tree, 'FSD')).toBe(true);
    expect(r.headsAbove(tl1, tree, 'T1')).toBe(false);
  });
});

describe('the Projects menu item (ADR 0021)', () => {
  const has = (a: Parameters<typeof menuFor>[0]) => menuFor(a, tree).includes('projects');
  it('shows for Super Admin, the Operation Head, Operation Managers and Team Leaders', () => {
    for (const a of [sa, opsHead, fsdMgr, tl1]) expect(has(a)).toBe(true);
  });
  it('is hidden from plain Operation members, Sales people, BDT, Viewers and people with no team', () => {
    for (const a of [dev1, dev3, salesLead, salesMgr, bdtMgr, viewer, actor('nobody', [])]) expect(has(a)).toBe(false);
  });
  it('is hidden when the org tree is unknown', () => {
    expect(menuFor(dev1).includes('projects')).toBe(false);
  });
});
