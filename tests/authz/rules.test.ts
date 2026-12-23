import { describe, expect, it } from 'vitest';
import * as r from '../../src/authz/rules';
import type { Actor, ConversationRef, IssueRef, Person, ProjectRef } from '../../src/authz/types';
import {
  actor,
  co1,
  co1b,
  dev1,
  dev2,
  dev3,
  fsdMgr,
  mem,
  opsHead,
  person,
  sa,
  salesLead,
  salesMember,
  smmMgr,
  stl1,
  tl1,
  tree,
  viewer,
} from './fixtures';

// Each test names the permission-spec case(s) it covers (docs/04-architecture/permission-spec.md).
// Undecided cases (U-01 to U-34) get no test until the client answers.

const allNonAdmins: Actor[] = [salesLead, opsHead, fsdMgr, stl1, tl1, co1, salesMember, dev1, viewer];

describe('manages', () => {
  it('Super Admin manages every unit', () => {
    for (const u of tree.keys()) expect(r.manages(sa, tree, u)).toBe(true);
  });
  it('HEAD or DEPUTY of the unit or above manages it', () => {
    expect(r.manages(opsHead, tree, 'T3')).toBe(true);
    expect(r.manages(fsdMgr, tree, 'T1')).toBe(true);
    expect(r.manages(tl1, tree, 'T1')).toBe(true);
    expect(r.manages(co1, tree, 'T1')).toBe(true);
  });
  it('a Member, a unit outside scope, a unit above, an unknown or null unit is refused', () => {
    expect(r.manages(dev1, tree, 'T1')).toBe(false);
    expect(r.manages(fsdMgr, tree, 'T3')).toBe(false);
    expect(r.manages(tl1, tree, 'FSD')).toBe(false);
    expect(r.manages(sa, tree, 'nope')).toBe(false);
    expect(r.manages(sa, tree, null)).toBe(false);
  });
  it('a Viewer, a blocked or a deleted actor manages nothing', () => {
    expect(r.manages(viewer, tree, 'T1')).toBe(false);
    expect(r.manages({ ...opsHead, accountStatus: 'BLOCKED' }, tree, 'T1')).toBe(false);
    expect(r.manages({ ...sa, deleted: true }, tree, 'T1')).toBe(false);
  });
});

describe('departments and service lines (P-006 to P-013)', () => {
  it('P-006, P-007 Super Admin creates, renames and deactivates', () => {
    expect(r.canCreateDepartmentOrServiceLine(sa)).toBe(true);
    expect(r.canEditDepartmentOrServiceLine(sa)).toBe(true);
  });
  it('P-008 to P-013 everyone else is refused', () => {
    for (const a of allNonAdmins) expect(r.canCreateDepartmentOrServiceLine(a)).toBe(false);
  });
});

describe('appointing Heads (P-015 to P-028, P-040 to P-049, P-054)', () => {
  it('P-015, P-016 Super Admin appoints department Heads', () => {
    expect(r.canAppointHead(sa, tree, 'S')).toBe(true);
    expect(r.canAppointHead(sa, tree, 'O')).toBe(true);
  });
  it('P-017 to P-021 nobody else appoints a department Head', () => {
    for (const a of allNonAdmins) {
      expect(r.canAppointHead(a, tree, 'S')).toBe(false);
      expect(r.canAppointHead(a, tree, 'O')).toBe(false);
    }
  });
  it('P-022 Super Admin and P-023 Ops Head appoint a service line Manager', () => {
    expect(r.canAppointHead(sa, tree, 'FSD')).toBe(true);
    expect(r.canAppointHead(opsHead, tree, 'FSD')).toBe(true);
  });
  it('P-024 to P-028 others cannot appoint a service line Manager', () => {
    expect(r.canAppointHead(fsdMgr, tree, 'FSD')).toBe(false);
    expect(r.canAppointHead(fsdMgr, tree, 'SMM')).toBe(false);
    expect(r.canAppointHead(salesLead, tree, 'FSD')).toBe(false);
    expect(r.canAppointHead(tl1, tree, 'FSD')).toBe(false);
    expect(r.canAppointHead(co1, tree, 'FSD')).toBe(false);
    expect(r.canAppointHead(viewer, tree, 'FSD')).toBe(false);
  });
  it('P-040 Super Admin appoints a Sales Team Lead; P-041 to P-043 nobody else does', () => {
    expect(r.canAppointHead(sa, tree, 'ST1')).toBe(true);
    // ADR 0018: the Sales Lead is Head of the parent unit, so appoints; the team Leader and Ops Head do not.
    expect(r.canAppointHead(salesLead, tree, 'ST1')).toBe(true);
    expect(r.canAppointHead(stl1, tree, 'ST1')).toBe(false);
    expect(r.canAppointHead(stl1, tree, 'ST2')).toBe(false);
    expect(r.canAppointHead(opsHead, tree, 'ST1')).toBe(false);
  });
  it('P-044 Super Admin and P-045 own SL Manager appoint a Team Leader', () => {
    expect(r.canAppointHead(sa, tree, 'T1')).toBe(true);
    expect(r.canAppointHead(fsdMgr, tree, 'T1')).toBe(true);
  });
  it('P-046 another SL Manager, P-048 a Team Leader cannot', () => {
    expect(r.canAppointHead(fsdMgr, tree, 'T3')).toBe(false);
    expect(r.canAppointHead(tl1, tree, 'T1')).toBe(false);
  });
  it('P-049 a Co-leader cannot appoint or remove the Team Leader', () => {
    expect(r.canAppointHead(co1, tree, 'T1')).toBe(false);
    expect(r.canChangePosition(co1, tree, tl1, mem('T1', 'HEAD'), 'MEMBER')).toBe(false);
    expect(r.canRemoveMember(co1, tree, tl1, mem('T1', 'HEAD'))).toBe(false);
  });
  it('P-050 (ADR 0017) nobody appoints a Co-leader: a team has a Leader and members only', () => {
    expect(r.canAppointDeputy(fsdMgr, tree, 'T1')).toBe(false);
    expect(r.canAppointDeputy(sa, tree, 'T1')).toBe(false);
    expect(r.canAppointDeputy(fsdMgr, tree, 'T3')).toBe(false);
    expect(r.canAddMember(sa, tree, { unitId: 'T1', target: null, position: 'DEPUTY', designationValid: true })).toBe(false);
  });
  it('an existing Co-leader can still be demoted by the service line Head', () => {
    expect(r.canChangePosition(fsdMgr, tree, co1b, mem('T1', 'DEPUTY'), 'MEMBER')).toBe(true);
    expect(r.canChangePosition(fsdMgr, tree, co1b, mem('T3', 'DEPUTY'), 'MEMBER')).toBe(false);
  });
  it('P-054 members and Viewers appoint no Head or Deputy', () => {
    for (const a of [salesMember, dev1, viewer]) {
      for (const u of ['ST1', 'T1']) {
        expect(r.canAppointHead(a, tree, u)).toBe(false);
        expect(r.canAppointDeputy(a, tree, u)).toBe(false);
      }
    }
  });
});

describe('sub-teams (P-029 to P-039)', () => {
  it('P-029 Super Admin creates and closes teams', () => {
    expect(r.canCreateTeam(sa, tree, 'FSD')).toBe(true);
    expect(r.canCreateTeam(sa, tree, 'S')).toBe(true); // ADR 0036: Sales teams sit straight under the department
    expect(r.canEditTeam(sa, tree, 'T1')).toBe(true);
  });
  it('P-030, P-031 Sales Lead renames and closes sales teams, but adds none straight under the department', () => {
    expect(r.canCreateTeam(salesLead, tree, 'S')).toBe(false);
    expect(r.canEditTeam(salesLead, tree, 'ST1')).toBe(true);
  });
  it('P-032 a department Head no longer creates teams (ADR 0036: departments have no Head)', () => {
    expect(r.canCreateTeam(opsHead, tree, 'FSD')).toBe(false);
  });
  it('P-033 SL Manager creates, renames and closes in own service line', () => {
    expect(r.canCreateTeam(fsdMgr, tree, 'FSD')).toBe(true);
    expect(r.canEditTeam(fsdMgr, tree, 'T1')).toBe(true);
  });
  it('P-034 other service line and P-035 Sales Lead under Operation are refused', () => {
    expect(r.canCreateTeam(fsdMgr, tree, 'SMM')).toBe(false);
    expect(r.canCreateTeam(salesLead, tree, 'FSD')).toBe(false);
  });
  it('P-036 Team Leader or Co-leader create or close nothing', () => {
    for (const a of [tl1, co1]) {
      expect(r.canCreateTeam(a, tree, 'T1')).toBe(false);
      expect(r.canCreateTeam(a, tree, 'FSD')).toBe(false);
      expect(r.canEditTeam(a, tree, 'T1')).toBe(false);
    }
  });
  it('P-037 Sales Team Lead cannot close own team', () => {
    expect(r.canEditTeam(stl1, tree, 'ST1')).toBe(false);
  });
  it('P-038, P-039 members and Viewers are refused', () => {
    for (const a of [salesMember, dev1, viewer]) {
      expect(r.canCreateTeam(a, tree, 'FSD')).toBe(false);
      expect(r.canCreateTeam(a, tree, 'S')).toBe(false);
      expect(r.canEditTeam(a, tree, 'T1')).toBe(false);
    }
  });
});

describe('adding members (P-055 to P-069)', () => {
  const add = (a: Actor, unitId: string, extra: Partial<r.AddMemberInput> = {}) =>
    r.canAddMember(a, tree, {
      unitId,
      target: person('new'),
      position: 'MEMBER',
      designationValid: true,
      ...extra,
    });

  it('P-055 Super Admin adds or invites anywhere', () => {
    for (const u of tree.keys()) expect(add(sa, u)).toBe(true);
    expect(add(sa, 'T1', { target: null })).toBe(true);
  });
  it('ADR 0102 §9: only the Super Admin invites; ADR 0112 lets Managers and Leaders add to their own teams (add-people-0112.test.ts)', () => {
    for (const a of [salesLead, opsHead, fsdMgr, smmMgr, tl1, co1, stl1]) expect(r.canAddPeople(a)).toBe(false);
    // A legacy department Head and a Co-leader still add nobody.
    for (const a of [salesLead, opsHead, co1]) {
      for (const u of tree.keys()) for (const position of ['MEMBER', 'HEAD'] as const) expect(add(a, u, { position })).toBe(false);
    }
    expect(r.canAddPeople(sa)).toBe(true);
    expect(r.canAddPeople(viewer)).toBe(false);
  });
  it('P-065, P-066 members and Viewers add nobody', () => {
    expect(add(salesMember, 'ST1')).toBe(false);
    expect(add(dev1, 'T1')).toBe(false);
    expect(add(viewer, 'T1')).toBe(false);
  });
  it('P-067 no designation or one not on the list is refused', () => {
    expect(add(sa, 'T1', { designationValid: false })).toBe(false);
  });
  it('P-068 a blocked or deleted user cannot be added', () => {
    expect(add(sa, 'T1', { target: person('b', [], { accountStatus: 'BLOCKED' }) })).toBe(false);
    expect(add(sa, 'T1', { target: person('d', [], { deleted: true }) })).toBe(false);
  });
  it('P-069 a team Head cannot add someone at HEAD position', () => {
    expect(add(tl1, 'T1', { position: 'HEAD' })).toBe(false);
    expect(add(stl1, 'ST1', { position: 'HEAD' })).toBe(false);
  });
});

describe('removing members (P-071, P-072, P-075)', () => {
  it('P-071 Super Admin removes any membership', () => {
    expect(r.canRemoveMember(sa, tree, dev1, mem('T1', 'MEMBER'))).toBe(true);
    expect(r.canRemoveMember(sa, tree, salesLead, mem('S', 'HEAD'))).toBe(true);
  });
  it('P-072 Sales Lead removes a lower position in a sales unit', () => {
    expect(r.canRemoveMember(salesLead, tree, salesMember, mem('ST1', 'MEMBER'))).toBe(true);
    expect(r.canRemoveMember(salesLead, tree, stl1, mem('ST1', 'HEAD'))).toBe(true);
  });
  it('P-075 members remove nobody', () => {
    expect(r.canRemoveMember(salesMember, tree, stl1, mem('ST1', 'HEAD'))).toBe(false);
    expect(r.canRemoveMember(dev1, tree, dev1, mem('T1', 'MEMBER'))).toBe(false);
    expect(r.canRemoveMember(dev2, tree, dev1, mem('T1', 'MEMBER'))).toBe(false);
  });
});

describe('self, equals and higher positions (P-077 to P-087)', () => {
  it('P-077 Super Admin cannot block or delete self', () => {
    expect(r.canBlock(sa, tree, sa)).toBe(false);
    expect(r.canDeleteUser(sa, tree, sa)).toBe(false);
  });
  it('P-078 SL Manager cannot block self', () => {
    expect(r.canBlock(fsdMgr, tree, fsdMgr)).toBe(false);
  });
  it('P-079 Sales Lead cannot change own position or remove self', () => {
    expect(r.canChangePosition(salesLead, tree, salesLead, mem('S', 'HEAD'), 'MEMBER')).toBe(false);
    expect(r.canRemoveMember(salesLead, tree, salesLead, mem('S', 'HEAD'))).toBe(false);
  });
  it('P-080 Team Leader cannot change own position', () => {
    expect(r.canChangePosition(tl1, tree, tl1, mem('T1', 'HEAD'), 'MEMBER')).toBe(false);
  });
  it('P-081 Co-leader cannot act on the Team Leader', () => {
    expect(r.canChangePosition(co1, tree, tl1, mem('T1', 'HEAD'), 'DEPUTY')).toBe(false);
    expect(r.canRemoveMember(co1, tree, tl1, mem('T1', 'HEAD'))).toBe(false);
  });
  it('P-082 Co-leader cannot act on another Co-leader', () => {
    expect(r.canChangePosition(co1, tree, co1b, mem('T1', 'DEPUTY'), 'MEMBER')).toBe(false);
    expect(r.canRemoveMember(co1, tree, co1b, mem('T1', 'DEPUTY'))).toBe(false);
  });
  it('P-083 SL Manager cannot block the Ops Head; P-084 nor another Manager', () => {
    expect(r.canBlock(fsdMgr, tree, opsHead)).toBe(false);
    expect(r.canBlock(fsdMgr, tree, smmMgr)).toBe(false);
  });
  it('P-085, P-086, P-087 a Manager blocks the Leads below, never another Manager (ADR 0036)', () => {
    expect(r.canBlock(opsHead, tree, fsdMgr)).toBe(false);
    expect(r.canBlock(salesLead, tree, stl1)).toBe(true);
    expect(r.canBlock(fsdMgr, tree, tl1)).toBe(true);
  });
  it('a Head may change a lower position they could appoint', () => {
    expect(r.canChangePosition(fsdMgr, tree, dev1, mem('T1', 'MEMBER'), 'HEAD')).toBe(true);
    expect(r.canChangePosition(fsdMgr, tree, dev1, mem('T2', 'MEMBER'), 'HEAD')).toBe(false);
    // ADR 0017: a team has no Co-leader, so nobody is moved to Deputy.
    expect(r.canChangePosition(fsdMgr, tree, dev1, mem('T1', 'MEMBER'), 'DEPUTY')).toBe(false);
    expect(r.canChangePosition(sa, tree, dev1, mem('T1', 'MEMBER'), 'DEPUTY')).toBe(false);
  });
});

describe('block, unblock, delete and restore (P-089 to P-106)', () => {
  const both: Person = person('mixedOps', [mem('T1', 'MEMBER'), mem('T3', 'MEMBER')]);
  const salesAndOps: Person = person('mixed', [mem('ST1', 'MEMBER'), mem('T1', 'MEMBER')]);
  const all = [r.canBlock, r.canUnblock, r.canDeleteUser];
  // ADR 0112: soft delete now follows the member rule too, like block, unblock and purge.
  const memberRule = [r.canBlock, r.canUnblock, r.canPurgeUser];

  it('P-089, P-090, P-091 Super Admin blocks, unblocks and deletes any other user', () => {
    for (const fn of all) {
      expect(fn(sa, tree, dev1)).toBe(true);
      expect(fn(sa, tree, opsHead)).toBe(true);
      expect(fn(sa, tree, person('v', [], { systemRole: 'VIEWER' }))).toBe(true);
    }
  });
  it('P-092, P-093, P-094 a Manager acts on a user wholly inside their scope (ADR 0112: soft delete too)', () => {
    expect(r.canDeleteUser(opsHead, tree, dev3) && r.canDeleteUser(fsdMgr, tree, dev1)).toBe(true);
    for (const fn of memberRule) {
      expect(fn(salesLead, tree, salesMember)).toBe(true);
      expect(fn(opsHead, tree, dev3)).toBe(true);
      expect(fn(opsHead, tree, both)).toBe(true);
      expect(fn(fsdMgr, tree, dev1)).toBe(true);
    }
  });
  it('P-095 to P-098 a membership outside scope refuses', () => {
    expect(r.canBlock(fsdMgr, tree, both)).toBe(false);
    expect(r.canBlock(salesLead, tree, salesAndOps)).toBe(false);
    expect(r.canDeleteUser(opsHead, tree, salesAndOps)).toBe(false);
    expect(r.canBlock(fsdMgr, tree, dev3)).toBe(false);
    expect(r.canDeleteUser(fsdMgr, tree, dev3)).toBe(false);
  });
  it('P-099 to P-103 a team Lead acts only on own plain members; Co-leaders, members and Viewers never', () => {
    for (const fn of memberRule) {
      expect(fn(tl1, tree, dev1)).toBe(true);
      expect(fn(stl1, tree, salesMember)).toBe(true);
      expect(fn(tl1, tree, co1)).toBe(false);
    }
    for (const fn of all) {
      expect(fn(co1, tree, dev1)).toBe(false);
      expect(fn(salesMember, tree, dev1)).toBe(false);
      expect(fn(dev1, tree, dev2)).toBe(false);
      expect(fn(viewer, tree, dev1)).toBe(false);
    }
  });
  it('P-105 Super Admin restores within 90 days; P-106 not after', () => {
    const now = new Date('2026-11-26T00:00:00Z');
    const day = 24 * 60 * 60 * 1000;
    expect(r.canRestoreUser(sa, new Date(now.getTime() - 89 * day), now)).toBe(true);
    expect(r.canRestoreUser(sa, new Date(now.getTime() - 91 * day), now)).toBe(false);
  });
});

describe('granting tool permissions (P-108 to P-118)', () => {
  it('P-108 Super Admin grants to any user', () => {
    expect(r.canGrantTool(sa, tree, dev1)).toBe(true);
    expect(r.canGrantTool(sa, tree, salesLead)).toBe(true);
  });
  it('P-109, P-110, P-111 a Head grants inside full scope', () => {
    expect(r.canGrantTool(salesLead, tree, salesMember)).toBe(true);
    expect(r.canGrantTool(opsHead, tree, dev3)).toBe(true);
    expect(r.canGrantTool(fsdMgr, tree, dev1)).toBe(true);
  });
  it('P-112, P-113 SL Manager refused outside own service line', () => {
    expect(r.canGrantTool(fsdMgr, tree, person('x', [mem('T1', 'MEMBER'), mem('T3', 'MEMBER')]))).toBe(
      false,
    );
    expect(r.canGrantTool(fsdMgr, tree, dev3)).toBe(false);
  });
  it('P-114 to P-118 team Heads, Co-leaders, members and Viewers grant nothing', () => {
    expect(r.canGrantTool(tl1, tree, dev1)).toBe(false);
    expect(r.canGrantTool(co1, tree, dev1)).toBe(false);
    expect(r.canGrantTool(stl1, tree, salesMember)).toBe(false);
    expect(r.canGrantTool(salesMember, tree, dev1)).toBe(false);
    expect(r.canGrantTool(dev1, tree, dev2)).toBe(false);
    expect(r.canGrantTool(viewer, tree, dev1)).toBe(false);
  });
});

describe('using tool permissions (P-122 to P-131)', () => {
  const tools = ['UPDATE_SHEET_CREATE', 'UPDATE_SHEET_TL_CHECK', 'UPDATE_SHEET_DONE'] as const;
  it('P-122 to P-127 holding the grant allows, no grant refuses', () => {
    for (const t of tools) {
      expect(r.hasTool(actor('g', [mem('T1', 'MEMBER')], { toolPermissions: [t] }), t)).toBe(true);
      expect(r.hasTool(dev1, t)).toBe(false);
    }
  });
  it('P-128, P-129 posting announcements needs ANNOUNCEMENT_CREATE', () => {
    const poster = actor('p', [], { toolPermissions: ['ANNOUNCEMENT_CREATE'] });
    expect(r.canPostAnnouncement(poster)).toBe(true);
    expect(r.canPostAnnouncement(dev1)).toBe(false);
  });
  it('P-130, P-131 every active user and the Viewer read announcements', () => {
    expect(r.canReadAnnouncements(dev1)).toBe(true);
    expect(r.canReadAnnouncements(viewer)).toBe(true);
    expect(r.canReadAnnouncements({ ...dev1, accountStatus: 'BLOCKED' })).toBe(false);
  });
});

describe('designations, sheet tab, team names, sync (P-136 to P-161)', () => {
  it('P-136 to P-141 only Super Admin edits designations', () => {
    expect(r.canEditDesignations(sa)).toBe(true);
    for (const a of [...allNonAdmins, co1, stl1]) expect(r.canEditDesignations(a)).toBe(false);
  });
  it('P-142, P-143 Super Admin and Sales Lead register the sheet tab', () => {
    expect(r.canRegisterSheetTab(sa, tree)).toBe(true);
    expect(r.canRegisterSheetTab(salesLead, tree)).toBe(true);
  });
  it('P-144 to P-148 nobody else registers it', () => {
    for (const a of [stl1, opsHead, fsdMgr, salesMember, dev1, viewer]) {
      expect(r.canRegisterSheetTab(a, tree)).toBe(false);
    }
  });
  it('P-149 to P-151 Super Admin, Ops Head and own SL Manager map team names', () => {
    expect(r.canMapTeamAlias(sa, tree, 'T3')).toBe(true);
    expect(r.canMapTeamAlias(opsHead, tree, 'T3')).toBe(true);
    expect(r.canMapTeamAlias(fsdMgr, tree, 'T1')).toBe(true);
  });
  it('P-152 to P-156 everyone else is refused', () => {
    expect(r.canMapTeamAlias(fsdMgr, tree, 'T3')).toBe(false);
    expect(r.canMapTeamAlias(salesLead, tree, 'ST1')).toBe(false);
    expect(r.canMapTeamAlias(salesLead, tree, 'T1')).toBe(false);
    expect(r.canMapTeamAlias(tl1, tree, 'T1')).toBe(false);
    expect(r.canMapTeamAlias(co1, tree, 'T1')).toBe(false);
    for (const a of [stl1, salesMember, dev1, viewer]) {
      expect(r.canMapTeamAlias(a, tree, 'T1')).toBe(false);
    }
  });
  it('P-157 department and service line Heads sync now', () => {
    for (const a of [salesLead, opsHead, fsdMgr]) expect(r.canSyncNow(a, tree)).toBe(true);
  });
  it('P-160, P-161 members and Viewers cannot', () => {
    for (const a of [salesMember, dev1, viewer]) expect(r.canSyncNow(a, tree)).toBe(false);
  });
});

// projT1 is on a sales team 1 profile, projT3 on a sales team 2 profile (ADR 0025).
const projT1: ProjectRef = { teamId: 'T1', salesTeamId: 'ST1', salesPersonId: 'salesMember', assigneeIds: ['dev1'] };
const projT3: ProjectRef = { teamId: 'T3', salesTeamId: 'ST2', salesPersonId: 'someoneElse', assigneeIds: ['dev3'] };

describe('canAssign (P-162 to P-173)', () => {
  it('P-162 to P-164, P-166, P-167 Super Admin and managers of the team assign', () => {
    expect(r.canAssign(sa, tree, projT3)).toBe(true);
    expect(r.canAssign(opsHead, tree, projT3)).toBe(true);
    expect(r.canAssign(fsdMgr, tree, projT1)).toBe(true);
    expect(r.canAssign(tl1, tree, projT1)).toBe(true);
    expect(r.canAssign(co1, tree, projT1)).toBe(true);
  });
  it('P-165, P-168 to P-172 everyone else is refused', () => {
    expect(r.canAssign(fsdMgr, tree, projT3)).toBe(false);
    expect(r.canAssign(tl1, tree, projT3)).toBe(false);
    expect(r.canAssign(co1, tree, projT3)).toBe(false);
    expect(r.canAssign(salesLead, tree, projT1)).toBe(false);
    expect(r.canAssign(stl1, tree, projT1)).toBe(false);
    expect(r.canAssign(salesMember, tree, projT1)).toBe(false);
    expect(r.canAssign(dev1, tree, projT1)).toBe(false);
    expect(r.canAssign(viewer, tree, projT1)).toBe(false);
  });
  it('P-173 the assignee must be a member of the team', () => {
    expect(r.canAssign(tl1, tree, projT1, dev1)).toBe(true);
    expect(r.canAssign(tl1, tree, projT1, dev2)).toBe(false);
  });
});

describe('canSeeProject (P-174 to P-186)', () => {
  it('P-174 to P-182 broad readers and own-team developers see it', () => {
    for (const a of [sa, viewer, salesLead, opsHead]) {
      expect(r.canSeeProject(a, tree, projT3)).toBe(true);
    }
    // ADR 0025: sales team 1 sees its own profile's project, not sales team 2's; a Head position elsewhere opens nothing.
    // T-334 / ADR 0071 §6: a plain Sales member only while holding the profile.
    expect(r.canSeeProject(stl1, tree, projT1)).toBe(true);
    expect(r.canSeeProject(salesMember, tree, { ...projT1, holderIds: ['salesMember'] })).toBe(true);
    for (const a of [stl1, salesMember]) expect(r.canSeeProject(a, tree, { ...projT3, holderIds: [a.id] })).toBe(false);
    expect(r.canSeeProject(fsdMgr, tree, projT3)).toBe(false);
    expect(r.canSeeProject(tl1, tree, projT3)).toBe(false);
    expect(r.canSeeProject(dev2, tree, { ...projT1, assigneeIds: [] })).toBe(false);
    expect(r.canSeeProject(dev1, tree, { ...projT1, assigneeIds: [] })).toBe(true);
  });
  it('T-334 a plain Sales member does not see a team project on a profile they do not hold; the team Head does', () => {
    expect(r.canSeeProject(salesMember, tree, projT1)).toBe(false);
    expect(r.canSeeProject(salesMember, tree, { ...projT1, holderIds: ['someoneElse'] })).toBe(false);
    expect(r.canSeeProject(stl1, tree, { ...projT1, holderIds: ['someoneElse'] })).toBe(true);
  });
  it('P-183 an ops member does not see another team', () => {
    expect(r.canSeeProject(dev1, tree, projT3)).toBe(false);
  });
  it('P-185, P-186 asking AI follows the same rule', () => {
    expect(r.canAskAi(dev1, tree, projT3)).toBe(false);
    expect(r.canAskAi(dev1, tree, projT1)).toBe(true);
  });
});

describe('canRaiseIssue (P-187 to P-193)', () => {
  it('P-187 to P-192 every active non-Viewer raises an issue', () => {
    for (const a of [sa, salesLead, opsHead]) expect(r.canRaiseIssue(a, tree, projT3)).toBe(true);
    for (const a of [fsdMgr, tl1, stl1]) expect(r.canRaiseIssue(a, tree, projT1)).toBe(true);
    expect(r.canRaiseIssue(salesMember, tree, { ...projT1, holderIds: ['salesMember'] })).toBe(true);
    expect(r.canRaiseIssue(dev1, tree, projT1)).toBe(true);
  });
  it('P-193 a Viewer never raises one', () => {
    expect(r.canRaiseIssue(viewer, tree, projT1)).toBe(false);
    expect(r.canRaiseIssue(viewer, tree, null)).toBe(false);
  });
});

describe('canResolveIssue (P-194 to P-211)', () => {
  const issue = (project: ProjectRef): IssueRef => ({
    teamId: project.teamId,
    serviceLineId: null,
    project,
  });

  it('P-194 Super Admin and P-195 Sales Lead resolve any issue', () => {
    expect(r.canResolveIssue(sa, tree, issue(projT3))).toBe(true);
    expect(r.canResolveIssue(salesLead, tree, issue(projT3))).toBe(true);
  });
  it('P-196, P-197 Ops Head and own SL Manager resolve', () => {
    expect(r.canResolveIssue(opsHead, tree, issue(projT3))).toBe(true);
    expect(r.canResolveIssue(fsdMgr, tree, issue(projT1))).toBe(true);
  });
  it('P-198 SL Manager refused in another service line', () => {
    expect(r.canResolveIssue(fsdMgr, tree, issue(projT3))).toBe(false);
  });
  it('P-199, P-200 Team Leader and Co-leader resolve own team issues', () => {
    expect(r.canResolveIssue(tl1, tree, issue(projT1))).toBe(true);
    expect(r.canResolveIssue(co1, tree, issue(projT1))).toBe(true);
  });
  it('P-201 not another team', () => {
    expect(r.canResolveIssue(tl1, tree, issue(projT3))).toBe(false);
    expect(r.canResolveIssue(co1, tree, issue(projT3))).toBe(false);
  });
  it('P-202 the sales person resolves; P-203 not on someone else’s sale', () => {
    expect(r.canResolveIssue(salesMember, tree, issue({ ...projT1, holderIds: ['salesMember'] }))).toBe(true);
    expect(r.canResolveIssue(salesMember, tree, issue(projT3))).toBe(false);
  });
  it('P-204 an assigned developer resolves; P-205 (ADR 0019) so does any other member of the same team, but not another team', () => {
    expect(r.canResolveIssue(dev1, tree, issue(projT1))).toBe(true);
    const other = actor('dev1b', [mem('T1', 'MEMBER')]);
    expect(r.canResolveIssue(other, tree, issue(projT1))).toBe(true);
    expect(r.canResolveIssue(dev2, tree, issue(projT1))).toBe(false);
  });
  it('P-206 an ended assignment does not count', () => {
    const moved: ProjectRef = { teamId: 'T2', salesTeamId: null, salesPersonId: 'x', assigneeIds: [] };
    expect(r.canResolveIssue(dev1, tree, issue(moved))).toBe(false);
  });
  it('P-208 a Viewer never resolves', () => {
    expect(r.canResolveIssue(viewer, tree, issue(projT1))).toBe(false);
  });
  it('P-211 a status change without a note is refused', () => {
    const tl = { ...tl1, toolPermissions: ['ISSUE_UPDATE' as const] };
    expect(r.canChangeIssueStatus(tl, tree, issue(projT1), 'Fixed the link')).toBe(true);
    expect(r.canChangeIssueStatus(tl, tree, issue(projT1), '')).toBe(false);
    expect(r.canChangeIssueStatus(tl, tree, issue(projT1), '   ')).toBe(false);
    expect(r.canChangeIssueStatus(tl, tree, issue(projT1), null)).toBe(false);
  });
});

describe('chat (P-212 to P-239)', () => {
  const owner = actor('owner');
  const admin = actor('admin');
  const member = actor('member');
  const group: ConversationRef = {
    type: 'GROUP',
    members: [
      { userId: 'owner', role: 'OWNER' },
      { userId: 'admin', role: 'ADMIN' },
      { userId: 'member', role: 'MEMBER' },
      { userId: 'member2', role: 'MEMBER' },
    ],
  };

  it('P-212 any active user creates a group', () => {
    for (const a of [dev1, salesMember, tl1, sa]) expect(r.canCreateConversation(a)).toBe(true);
  });
  it('P-214, P-215 Owner and Admin add a member; P-216 a Member does not', () => {
    expect(r.canAddConversationMember(owner, group, person('new'))).toBe(true);
    expect(r.canAddConversationMember(admin, group, person('new'))).toBe(true);
    expect(r.canAddConversationMember(member, group, person('new'))).toBe(false);
  });
  it('P-217 a blocked, deleted or existing member cannot be added', () => {
    expect(r.canAddConversationMember(owner, group, person('b', [], { accountStatus: 'BLOCKED' }))).toBe(
      false,
    );
    expect(r.canAddConversationMember(owner, group, person('d', [], { deleted: true }))).toBe(false);
    expect(r.canAddConversationMember(owner, group, person('member'))).toBe(false);
  });
  it('P-218, P-219 Owner and Admin remove a Member; P-220 a Member does not', () => {
    expect(r.canRemoveConversationMember(owner, group, 'member')).toBe(true);
    expect(r.canRemoveConversationMember(admin, group, 'member')).toBe(true);
    expect(r.canRemoveConversationMember(member, group, 'member2')).toBe(false);
  });
  it('P-221, P-222 rename: Owner and Admin yes, Member no', () => {
    expect(r.canRenameConversation(owner, group)).toBe(true);
    expect(r.canRenameConversation(admin, group)).toBe(true);
    expect(r.canRenameConversation(member, group)).toBe(false);
  });
  it('P-223, P-224 promote: Owner and Admin yes, Member no', () => {
    expect(r.canPromoteToAdmin(owner, group, 'member')).toBe(true);
    expect(r.canPromoteToAdmin(admin, group, 'member')).toBe(true);
    expect(r.canPromoteToAdmin(member, group, 'member2')).toBe(false);
  });
  it('P-225 a Member or Admin may leave', () => {
    expect(r.canLeaveConversation(member, group)).toBe(true);
    expect(r.canLeaveConversation(admin, group)).toBe(true);
  });
  it('P-230 a member of any chat role reads and sends', () => {
    for (const a of [owner, admin, member]) {
      expect(r.canReadConversation(a, group)).toBe(true);
      expect(r.canSendMessage(a, group)).toBe(true);
    }
  });
  it('P-231 to P-234 nobody outside the group reads or sends, Super Admin included', () => {
    for (const a of [sa, viewer, tl1, opsHead]) {
      expect(r.canReadConversation(a, group)).toBe(false);
      expect(r.canSendMessage(a, group)).toBe(false);
    }
  });
  it('P-235 a removed member reads nothing', () => {
    const after: ConversationRef = { ...group, members: group.members.filter((m) => m.userId !== 'member') };
    expect(r.canReadConversation(member, after)).toBe(false);
  });
  it('P-236 a blocked member receives nothing', () => {
    expect(r.canReadConversation({ ...member, accountStatus: 'BLOCKED' }, group)).toBe(false);
  });
  it('P-238 a member edits and deletes own message; P-239 not another’s', () => {
    expect(r.canEditMessage(member, group, { senderId: 'member' })).toBe(true);
    expect(r.canDeleteMessage(member, group, { senderId: 'member' })).toBe(true);
    expect(r.canEditMessage(member, group, { senderId: 'member2' })).toBe(false);
    expect(r.canDeleteMessage(member, group, { senderId: 'member2' })).toBe(false);
  });
});

describe('audit log and carried-over modules (P-242 to P-254)', () => {
  it('P-242 Super Admin reads the audit log; P-246 members do not', () => {
    expect(r.canReadAuditLog(sa)).toBe(true);
    expect(r.canReadAuditLog(salesMember)).toBe(false);
    expect(r.canReadAuditLog(dev1)).toBe(false);
  });
  it('P-247 a complaint manager handles complaints; P-248 others do not', () => {
    const cm = actor('cm', [mem('T1', 'MEMBER')], { isComplaintManager: true });
    expect(r.canReadComplaints(cm)).toBe(true);
    expect(r.canChangeComplaintStatus(cm)).toBe(true);
    for (const a of [salesLead, opsHead, fsdMgr, tl1, co1, dev1, salesMember]) {
      expect(r.canReadComplaints(a)).toBe(false);
      expect(r.canChangeComplaintStatus(a)).toBe(false);
    }
  });
  it('P-250, P-251 only Super Admin appoints complaint managers', () => {
    expect(r.canAppointComplaintManager(sa)).toBe(true);
    for (const a of allNonAdmins) expect(r.canAppointComplaintManager(a)).toBe(false);
  });
  it('P-252, P-253 only Super Admin runs database tools', () => {
    expect(r.canRunDatabaseTool(sa)).toBe(true);
    for (const a of allNonAdmins) expect(r.canRunDatabaseTool(a)).toBe(false);
  });
  it('P-254 Super Admin changes the AI limit', () => {
    expect(r.canChangeAiLimit(sa)).toBe(true);
    expect(r.canChangeAiLimit(opsHead)).toBe(false);
  });
});

describe('a Viewer is refused on every write rule', () => {
  it('Viewer fails every write rule', () => {
    const v = { ...viewer, toolPermissions: ['ANNOUNCEMENT_CREATE' as const, 'ISSUE_CREATE' as const] };
    expect(r.isWriter(v)).toBe(false);
    expect(r.canPostAnnouncement(v)).toBe(false);
    expect(r.canCreateConversation(v)).toBe(false);
    expect(r.canBlock(v, tree, dev1)).toBe(false);
    expect(r.canAddMember(v, tree, { unitId: 'T1', target: null, position: 'MEMBER', designationValid: true })).toBe(
      false,
    );
  });
});

describe('ADR 0102: the role of the version 2 screens', () => {
  it('gives every role its own value', () => {
    expect([sa, viewer, opsHead, fsdMgr, tl1, co1, dev1, salesLead, stl1, salesMember, actor('none')].map((a) => r.flowRoleOf(a, tree))).toEqual([
      'SUPER_ADMIN', 'VIEWER', 'OPS_MANAGER', 'OPS_MANAGER', 'OPS_LEADER', 'OPS_LEADER', 'OPS_MEMBER', 'SALES_LEADER', 'SALES_LEADER', 'SALES_MEMBER', 'NONE',
    ]);
    const withBdt = new Map([...tree, ['B', { id: 'B', type: 'DEPARTMENT' as const, parentId: null, departmentKind: 'BDT' as const, isActive: true }]]);
    for (const position of ['MANAGER', 'MEMBER'] as const) expect(r.flowRoleOf(actor('b', [mem('B', position)]), withBdt)).toBe('BDT');
  });
  it('the highest post wins, and a blocked person has none', () => {
    expect(r.flowRoleOf(actor('x', [mem('T1', 'MEMBER'), mem('ST1', 'HEAD')]), tree)).toBe('SALES_LEADER');
    expect(r.flowRoleOf(actor('y', [mem('T1', 'HEAD'), mem('FSD', 'HEAD')]), tree)).toBe('OPS_MANAGER');
    expect(r.flowRoleOf(actor('z', [mem('T1', 'HEAD')], { accountStatus: 'BLOCKED' }), tree)).toBe('NONE');
  });
});
