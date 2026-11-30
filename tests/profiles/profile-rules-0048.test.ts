import { describe, expect, it } from 'vitest';
import * as R from '../../src/authz/rules';
import type { Actor, MembershipRef, OrgNode, OrgTree, Position, SystemRole } from '../../src/authz/types';

// T-223 / ADR 0048: move checks both teams, Leads never move, the Sales Manager's scope, No team projects.

const unit = (id: string, type: OrgNode['type'], parentId: string | null, departmentKind: OrgNode['departmentKind'] = null): OrgNode => ({
  id,
  type,
  parentId,
  departmentKind,
  isActive: true,
});
const tree: OrgTree = new Map(
  [
    unit('SALES', 'DEPARTMENT', null, 'SALES'),
    unit('ST1', 'TEAM', 'SALES'),
    unit('ST2', 'TEAM', 'SALES'),
    unit('OPS', 'DEPARTMENT', null, 'OPERATION'),
    unit('T1', 'TEAM', 'OPS'),
  ].map((u) => [u.id, u]),
);
const m = (unitId: string, position: Position = 'MEMBER'): MembershipRef => ({ unitId, position });
const actor = (id: string, memberships: MembershipRef[] = [], systemRole: SystemRole = 'USER'): Actor => ({
  id,
  systemRole,
  accountStatus: 'ACTIVE',
  deleted: false,
  memberships,
  toolPermissions: [],
  isComplaintManager: false,
});

const sa = actor('sa', [], 'SUPER_ADMIN');
const mgr = actor('mgr', [m('SALES', 'MANAGER')]);
const head = actor('head', [m('SALES', 'HEAD')]);
const lead1 = actor('lead1', [m('ST1', 'HEAD')]);
const member1 = actor('member1', [m('ST1')]);
const opsLead = actor('opsLead', [m('T1', 'HEAD')]);

describe('salesTeamScope', () => {
  it('the Sales Manager sees every Sales team, so the Update Sheet and project lists include them', () => {
    expect(R.salesTeamScope(mgr, tree)).toEqual({ all: true, teamIds: [] });
    expect(R.updateScope(mgr, tree).all).toBe(true);
    expect(R.salesManagerTeamIds(mgr, tree).sort()).toEqual(['ST1', 'ST2']);
  });
});

describe('move and place', () => {
  it('move needs rights on both teams', () => {
    expect(R.canMoveTeamProfiles(mgr, tree, 'ST2') && R.canMoveProfileFrom(mgr, tree, 'ST1')).toBe(true);
    expect(R.canMoveProfileFrom(lead1, tree, 'ST1')).toBe(false);
    expect(R.canMoveProfileFrom(head, tree, 'ST1')).toBe(false);
    expect(R.canMoveProfileFrom(sa, tree, 'ST1')).toBe(true);
  });

  it('a Lead can claim a free profile and change stations in their team, but never move between teams', () => {
    expect(R.canPlaceProfile(lead1, tree, null, 'ST1')).toBe(true);
    expect(R.canPlaceProfile(lead1, tree, 'ST1', 'ST1')).toBe(true);
    expect(R.canPlaceProfile(lead1, tree, 'ST1', 'ST2')).toBe(false);
    expect(R.canPlaceProfile(lead1, tree, 'ST2', 'ST1')).toBe(false);
  });

  it('the Sales Head no longer moves between teams; the Manager does inside the department', () => {
    expect(R.canPlaceProfile(head, tree, 'ST1', 'ST2')).toBe(false);
    expect(R.canPlaceProfile(mgr, tree, 'ST1', 'ST2')).toBe(true);
  });
});

describe('unassigned, change and No team', () => {
  it('unassigned profiles: Super Admin and Sales Managers only', () => {
    expect(R.canManageUnassignedProfiles(sa, tree)).toBe(true);
    expect(R.canManageUnassignedProfiles(mgr, tree)).toBe(true);
    expect(R.canManageUnassignedProfiles(lead1, tree)).toBe(false);
    expect(R.canManageUnassignedProfiles(head, tree)).toBe(false);
  });

  it('rename/delete follows the profile team', () => {
    expect(R.canChangeProfile(lead1, tree, 'ST1')).toBe(true);
    expect(R.canChangeProfile(lead1, tree, 'ST2')).toBe(false);
    expect(R.canChangeProfile(member1, tree, 'ST1')).toBe(false);
    expect(R.canChangeProfile(mgr, tree, null)).toBe(true);
    expect(R.canChangeProfile(lead1, tree, null)).toBe(false);
  });

  it('a project with no sales team opens for Super Admin, the Sales Head and Sales Managers only', () => {
    const ref = { teamId: null, salesTeamId: null, salesPersonId: null, assigneeIds: [], noSalesTeam: true };
    expect(R.canSeeProject(mgr, tree, ref)).toBe(true);
    expect(R.canSeeProject(head, tree, ref)).toBe(true);
    expect(R.canSeeProject(lead1, tree, ref)).toBe(false);
    expect(R.canSeeProject(opsLead, tree, ref)).toBe(false);
    // Without the marker (a per-team probe) a Lead gets nothing extra.
    expect(R.canSeeProject(lead1, tree, { ...ref, noSalesTeam: undefined, teamId: 'T1' })).toBe(false);
  });
});
