import { describe, expect, it } from 'vitest';
import * as R from '../src/authz/rules';
import type {
  Actor,
  ConversationRef,
  IssueRef,
  MembershipRef,
  OrgNode,
  OrgTree,
  Person,
  Position,
  ProjectRef,
  SystemRole,
  ToolPermission,
} from '../src/authz/types';

// One test per case in docs/04-architecture/permission-spec.md. Case ids are in the test names.
// Cases the spec marks Undecided sit in `describe('undecided — denied')` blocks and assert Deny,
// tagged with their U-number. Flip them when the client answers.

// ───────────────────────── Fixture: org tree ─────────────────────────

const unit = (
  id: string,
  type: OrgNode['type'],
  parentId: string | null,
  departmentKind: OrgNode['departmentKind'] = null,
): OrgNode => ({ id, type, parentId, departmentKind, isActive: true });

const tree: OrgTree = new Map(
  [
    unit('SALES', 'DEPARTMENT', null, 'SALES'),
    unit('ST1', 'TEAM', 'SALES'),
    unit('ST2', 'TEAM', 'SALES'),
    unit('OPS', 'DEPARTMENT', null, 'OPERATION'),
    unit('FSD', 'SERVICE_LINE', 'OPS'),
    unit('SMM', 'SERVICE_LINE', 'OPS'),
    unit('T1', 'TEAM', 'FSD'),
    unit('T2', 'TEAM', 'FSD'),
    unit('T3', 'TEAM', 'SMM'),
  ].map((u) => [u.id, u]),
);

// ───────────────────────── Fixture: people ─────────────────────────

const m = (unitId: string, position: Position = 'MEMBER'): MembershipRef => ({ unitId, position });

const actor = (
  id: string,
  memberships: MembershipRef[] = [],
  systemRole: SystemRole = 'USER',
  extra: Partial<Actor> = {},
): Actor => ({
  id,
  systemRole,
  accountStatus: 'ACTIVE',
  deleted: false,
  memberships,
  toolPermissions: [],
  isComplaintManager: false,
  ...extra,
});

const withTool = (a: Actor, ...tools: ToolPermission[]): Actor => ({ ...a, toolPermissions: tools });

const sa = actor('sa', [], 'SUPER_ADMIN');
const sa2 = actor('sa2', [], 'SUPER_ADMIN');
const viewer = actor('viewer', [], 'VIEWER');
const salesLead = actor('salesLead', [m('SALES', 'HEAD')]);
const opsHead = actor('opsHead', [m('OPS', 'HEAD')]);
const fsdMgr = actor('fsdMgr', [m('FSD', 'HEAD')]);
const smmMgr = actor('smmMgr', [m('SMM', 'HEAD')]);
const tl1 = actor('tl1', [m('T1', 'HEAD')]);
const co1 = actor('co1', [m('T1', 'DEPUTY')]);
const co1b = actor('co1b', [m('T1', 'DEPUTY')]);
const dev1 = actor('dev1', [m('T1')]);
const dev2 = actor('dev2', [m('T2')]);
const dev3 = actor('dev3', [m('T3')]);
const stl1 = actor('stl1', [m('ST1', 'HEAD')]);
const stl2 = actor('stl2', [m('ST2', 'HEAD')]);
const sm1 = actor('sm1', [m('ST1')]);
const sm2 = actor('sm2', [m('ST2')]);

const fresh = actor('fresh');
const blockedUser = actor('blocked', [m('T1')], 'USER', { accountStatus: 'BLOCKED' });
const deletedUser = actor('deleted', [m('T1')], 'USER', { deleted: true });
const t1AndT3 = actor('t1t3', [m('T1'), m('T3')]);
const salesAndOps = actor('salesOps', [m('ST1'), m('T1')]);

const designated = (unitId: string, target: Person | null, position: Position = 'MEMBER') => ({
  unitId,
  target,
  position,
  designationValid: true,
});

// ───────────────────────── Fixture: projects, issues, chat ─────────────────────────

const project = (
  teamId: string | null,
  salesPersonId: string | null,
  assigneeIds: string[],
  salesTeamId: string | null = salesPersonId === 'sm1' ? 'ST1' : salesPersonId === 'sm2' ? 'ST2' : null,
): ProjectRef => ({
  teamId,
  salesTeamId,
  salesPersonId,
  assigneeIds,
});
// Profiles: projT1 is on a sales team 1 profile, projT2 and projT3 on sales team 2 profiles (ADR 0025).
const projT1 = project('T1', 'sm1', ['dev1']);
const projT1Unassigned = project('T1', 'sm1', []);
const projT2 = project('T2', 'sm2', ['dev2']);
const projT3 = project('T3', 'sm2', ['dev3']);
const issueOf = (p: ProjectRef): IssueRef => ({ teamId: p.teamId, serviceLineId: null, project: p });

const group: ConversationRef = {
  type: 'GROUP',
  members: [
    { userId: 'dev1', role: 'OWNER' },
    { userId: 'dev2', role: 'ADMIN' },
    { userId: 'co1', role: 'ADMIN' },
    { userId: 'sm1', role: 'MEMBER' },
  ],
};
const owner = dev1;
const admin = dev2;
const member = sm1;
const outsider = sm2;

const DAY = 24 * 60 * 60 * 1000;
const now = new Date('2026-11-26T00:00:00Z');
const daysAgo = (n: number) => new Date(now.getTime() - n * DAY);

// ───────────────────────── Tests ─────────────────────────

describe('Departments and service lines', () => {
  it('P-006 Super Admin creates a department or service line', () =>
    expect(R.canCreateDepartmentOrServiceLine(sa)).toBe(true));
  it('P-007 Super Admin renames or deactivates one', () =>
    expect(R.canEditDepartmentOrServiceLine(sa)).toBe(true));
  it('P-008 Sales Lead may not create one', () =>
    expect(R.canCreateDepartmentOrServiceLine(salesLead)).toBe(false));
  it('P-009 Ops Head may not create a service line', () =>
    expect(R.canCreateDepartmentOrServiceLine(opsHead)).toBe(false));
  it('P-010 SL Manager may not create one', () =>
    expect(R.canCreateDepartmentOrServiceLine(fsdMgr)).toBe(false));
  it('P-011 Team Leader and Sales Team Lead may not create one', () =>
    expect([tl1, stl1].some(R.canCreateDepartmentOrServiceLine)).toBe(false));
  it('P-012 members may not create one', () =>
    expect([sm1, dev1].some(R.canCreateDepartmentOrServiceLine)).toBe(false));
  it('P-013 Viewer may not create one', () =>
    expect(R.canCreateDepartmentOrServiceLine(viewer)).toBe(false));
  it("P-240 Owner or Admin deletes another member's message (chat spec C-2 default)", () =>
    expect(R.canDeleteMessage(owner, group, { senderId: 'sm1' }) && R.canDeleteMessage(admin, group, { senderId: 'sm1' })).toBe(
      true,
    ));
  describe('undecided — denied', () => {
    // U-01: undecided, denied until decided
    it('P-014 Ops Head renames or deactivates a service line', () =>
      expect(R.canEditDepartmentOrServiceLine(opsHead)).toBe(false));
  });
});

describe('Department Heads', () => {
  it('P-015 Super Admin appoints the Sales Lead', () =>
    expect(R.canAppointHead(sa, tree, 'SALES')).toBe(true));
  it('P-016 Super Admin appoints the Ops Head', () =>
    expect(R.canAppointHead(sa, tree, 'OPS')).toBe(true));
  it('P-017 Sales Lead may not appoint another Sales Lead', () =>
    expect(R.canAppointHead(salesLead, tree, 'SALES')).toBe(false));
  it('P-018 Ops Head may not appoint the Sales Lead', () =>
    expect(R.canAppointHead(opsHead, tree, 'SALES')).toBe(false));
  it('P-019 SL Manager may not appoint the Ops Head', () =>
    expect(R.canAppointHead(fsdMgr, tree, 'OPS')).toBe(false));
  it('P-020 team Heads and members may not appoint a department Head', () =>
    expect(
      [tl1, stl1, dev1, sm1].some(
        (a) => R.canAppointHead(a, tree, 'SALES') || R.canAppointHead(a, tree, 'OPS'),
      ),
    ).toBe(false));
  it('P-021 Viewer may not appoint a department Head', () =>
    expect(R.canAppointHead(viewer, tree, 'SALES') || R.canAppointHead(viewer, tree, 'OPS')).toBe(false));
});

describe('Service line Managers', () => {
  it('P-022 Super Admin appoints a Manager', () => expect(R.canAppointHead(sa, tree, 'FSD')).toBe(true));
  it('P-023 Ops Head appoints a Manager of a service line below', () =>
    expect(R.canAppointHead(opsHead, tree, 'FSD')).toBe(true));
  it('P-024 SL Manager may not appoint another Manager of own line', () =>
    expect(R.canAppointHead(fsdMgr, tree, 'FSD')).toBe(false));
  it('P-025 SL Manager may not appoint a Manager of another line', () =>
    expect(R.canAppointHead(fsdMgr, tree, 'SMM')).toBe(false));
  it('P-026 Sales Lead may not appoint a Manager', () =>
    expect(R.canAppointHead(salesLead, tree, 'FSD')).toBe(false));
  it('P-027 Team Leader and Co-leader may not appoint their Manager', () =>
    expect(R.canAppointHead(tl1, tree, 'FSD') || R.canAppointHead(co1, tree, 'FSD')).toBe(false));
  it('P-028 Viewer may not appoint a Manager', () =>
    expect(R.canAppointHead(viewer, tree, 'FSD')).toBe(false));
});

describe('Sub-teams', () => {
  it('P-029 Super Admin creates and closes teams', () =>
    expect(
      R.canCreateTeam(sa, tree, 'FSD') && R.canEditTeam(sa, tree, 'T1') && R.canCreateTeam(sa, tree, 'SALES'), // ADR 0036
    ).toBe(true));
  it('P-030 a Sales Lead adds no team straight under the Sales department', () =>
    expect(R.canCreateTeam(salesLead, tree, 'SALES')).toBe(false));
  it('P-031 Sales Lead renames or closes a sales team', () =>
    expect(R.canEditTeam(salesLead, tree, 'ST1')).toBe(true));
  it('P-032 a department Head no longer creates teams (ADR 0036: departments have no Head)', () =>
    expect(R.canCreateTeam(opsHead, tree, 'FSD')).toBe(false));
  it('P-033 SL Manager creates, renames and closes sub-teams in own line', () =>
    expect(R.canCreateTeam(fsdMgr, tree, 'FSD') && R.canEditTeam(fsdMgr, tree, 'T1')).toBe(true));
  it('P-034 SL Manager may not create a sub-team in another line', () =>
    expect(R.canCreateTeam(fsdMgr, tree, 'SMM')).toBe(false));
  it('P-035 Sales Lead may not create a sub-team in an ops service line', () =>
    expect(R.canCreateTeam(salesLead, tree, 'FSD')).toBe(false));
  it('P-036 Team Leader and Co-leader may not create sub-teams or close own team', () =>
    expect([tl1, co1].some((a) => R.canCreateTeam(a, tree, 'T1') || R.canEditTeam(a, tree, 'T1'))).toBe(
      false,
    ));
  it('P-037 Sales Team Lead may not close own team', () =>
    expect(R.canEditTeam(stl1, tree, 'ST1')).toBe(false));
  it('P-038 members may not create or close a team', () =>
    expect(
      R.canCreateTeam(sm1, tree, 'SALES') ||
        R.canEditTeam(sm1, tree, 'ST1') ||
        R.canCreateTeam(dev1, tree, 'FSD') ||
        R.canEditTeam(dev1, tree, 'T1'),
    ).toBe(false));
  it('P-039 Viewer may not create or close a team', () =>
    expect(R.canCreateTeam(viewer, tree, 'FSD') || R.canEditTeam(viewer, tree, 'T1')).toBe(false));
});

describe('Team Heads and Deputies', () => {
  it('P-040 Super Admin appoints a Sales Team Lead', () =>
    expect(R.canAppointHead(sa, tree, 'ST1')).toBe(true));
  it('P-041 (ADR 0018) the Sales Lead, as Head of the parent unit, appoints a Sales Team Lead', () =>
    expect(R.canAppointHead(salesLead, tree, 'ST1')).toBe(true));
  it('P-042 Sales Team Lead may not appoint a Sales Team Lead', () =>
    expect(R.canAppointHead(stl1, tree, 'ST1') || R.canAppointHead(stl1, tree, 'ST2')).toBe(false));
  it('P-043 Ops Head may not appoint a Sales Team Lead', () =>
    expect(R.canAppointHead(opsHead, tree, 'ST1')).toBe(false));
  it('P-044 Super Admin appoints an ops Team Leader', () =>
    expect(R.canAppointHead(sa, tree, 'T1')).toBe(true));
  it('P-045 SL Manager appoints a Team Leader in own line', () =>
    expect(R.canAppointHead(fsdMgr, tree, 'T1')).toBe(true));
  it('P-046 SL Manager may not appoint a Team Leader in another line', () =>
    expect(R.canAppointHead(fsdMgr, tree, 'T3')).toBe(false));
  it('P-048 Team Leader may not appoint another Team Leader', () =>
    expect(R.canAppointHead(tl1, tree, 'T1')).toBe(false));
  it('P-049 Co-leader may not appoint or remove the Team Leader', () =>
    expect(
      R.canAppointHead(co1, tree, 'T1') ||
        R.canChangePosition(co1, tree, tl1, m('T1', 'HEAD'), 'MEMBER') ||
        R.canRemoveMember(co1, tree, tl1, m('T1', 'HEAD')),
    ).toBe(false));
  it('P-050 (ADR 0017) nobody appoints a Co-leader; a team has a Leader and members only', () =>
    expect(R.canAppointDeputy(fsdMgr, tree, 'T1')).toBe(false));
  it('P-054 members and Viewer may not appoint a Head or Deputy', () =>
    expect(
      [sm1, dev1, viewer].some(
        (a) =>
          R.canAppointHead(a, tree, 'T1') ||
          R.canAppointDeputy(a, tree, 'T1') ||
          R.canAppointHead(a, tree, 'ST1') ||
          R.canAppointDeputy(a, tree, 'ST1'),
      ),
    ).toBe(false));
  describe('undecided — denied', () => {
    // U-02: undecided, denied until decided
    it('P-047 Ops Head appoints a Team Leader two levels down', () =>
      expect(R.canAppointHead(opsHead, tree, 'T1')).toBe(false));
    // U-03: undecided, denied until decided
    it('P-051 Team Leader appoints own Co-leader', () =>
      expect(R.canAppointDeputy(tl1, tree, 'T1')).toBe(false));
    // U-04: undecided, denied until decided
    it("P-052 Sales Lead appoints a sales team's Deputy", () =>
      expect(R.canAppointDeputy(salesLead, tree, 'ST1')).toBe(false));
    // U-05: undecided, denied until decided
    it('P-053 Deputy of a department or service line', () =>
      expect(
        R.canAppointDeputy(sa, tree, 'SALES') ||
          R.canAppointDeputy(sa, tree, 'FSD') ||
          R.canAppointDeputy(opsHead, tree, 'FSD'),
      ).toBe(false));
  });
});

describe('Adding and inviting members', () => {
  it('P-055 Super Admin adds or invites anywhere', () =>
    expect(R.canAddMember(sa, tree, designated('T1', fresh)) && R.canAddMember(sa, tree, designated('ST1', null))).toBe(
      true,
    ));
  it('P-056 Sales Lead adds to the department or any sales team', () =>
    expect(
      R.canAddMember(salesLead, tree, designated('SALES', fresh)) &&
        R.canAddMember(salesLead, tree, designated('ST2', null)),
    ).toBe(true));
  it('P-057 Ops Head adds to any unit under Operation', () =>
    expect(
      R.canAddMember(opsHead, tree, designated('FSD', fresh)) && R.canAddMember(opsHead, tree, designated('T3', null)),
    ).toBe(true));
  it('P-058 SL Manager adds to own line or its sub-teams', () =>
    expect(
      R.canAddMember(fsdMgr, tree, designated('FSD', fresh)) && R.canAddMember(fsdMgr, tree, designated('T1', null)),
    ).toBe(true));
  it('P-059 SL Manager may not add to another line', () =>
    expect(R.canAddMember(fsdMgr, tree, designated('T3', fresh))).toBe(false));
  it('P-060 Team Leader adds to own team', () =>
    expect(R.canAddMember(tl1, tree, designated('T1', fresh))).toBe(true));
  it('P-061 Co-leader adds to own team', () =>
    expect(R.canAddMember(co1, tree, designated('T1', null))).toBe(true));
  it('P-062 Sales Team Lead adds to own team', () =>
    expect(R.canAddMember(stl1, tree, designated('ST1', fresh))).toBe(true));
  it('P-063 Team Leader may not add to another team', () =>
    expect(R.canAddMember(tl1, tree, designated('T2', fresh))).toBe(false));
  it('P-064 Sales Team Lead may not add to another sales team', () =>
    expect(R.canAddMember(stl1, tree, designated('ST2', fresh))).toBe(false));
  it('P-065 members may not add', () =>
    expect(R.canAddMember(sm1, tree, designated('ST1', fresh)) || R.canAddMember(dev1, tree, designated('T1', fresh))).toBe(
      false,
    ));
  it('P-066 Viewer may not add', () =>
    expect(R.canAddMember(viewer, tree, designated('T1', fresh))).toBe(false));
  it('P-067 no designation, or one not on the list, is refused', () =>
    expect(R.canAddMember(tl1, tree, { ...designated('T1', fresh), designationValid: false })).toBe(false));
  it('P-068 a blocked or deleted user may not be added', () =>
    expect(
      R.canAddMember(sa, tree, designated('T1', blockedUser)) || R.canAddMember(sa, tree, designated('T1', deletedUser)),
    ).toBe(false));
  it('P-069 team Heads may not add someone at HEAD position', () =>
    expect(
      R.canAddMember(tl1, tree, designated('T1', fresh, 'HEAD')) ||
        R.canAddMember(stl1, tree, designated('ST1', fresh, 'HEAD')),
    ).toBe(false));
  describe('undecided — denied', () => {
    // U-06: undecided, denied until decided
    it('P-070 Team Leader adds someone already in another team', () =>
      expect(R.canAddMember(tl1, tree, designated('T1', dev2))).toBe(false));
  });
});

describe('Removing and moving members', () => {
  it('P-071 Super Admin removes a member', () =>
    expect(R.canRemoveMember(sa, tree, dev1, m('T1'))).toBe(true));
  it('P-072 Sales Lead removes a lower member of a sales unit', () =>
    expect(R.canRemoveMember(salesLead, tree, sm1, m('ST1')) && R.canRemoveMember(salesLead, tree, stl1, m('ST1', 'HEAD'))).toBe(
      true,
    ));
  it('P-075 members may not remove anyone', () =>
    expect(R.canRemoveMember(sm1, tree, sm2, m('ST2')) || R.canRemoveMember(dev1, tree, co1, m('T1', 'DEPUTY'))).toBe(
      false,
    ));
  describe('undecided — denied', () => {
    it('P-073 (ADR 0018) SL Manager and Ops Head remove a lower member', () =>
      expect(R.canRemoveMember(fsdMgr, tree, dev1, m('T1')) && R.canRemoveMember(opsHead, tree, dev1, m('T1'))).toBe(
        true,
      ));
    // U-07: undecided, denied until decided
    it('P-074 (ADR 0077) a team Lead removes a member of own team; a Deputy still may not', () => {
      expect(R.canRemoveMember(tl1, tree, dev1, m('T1'))).toBe(true);
      expect(R.canRemoveMember(stl1, tree, sm1, m('ST1'))).toBe(true);
      expect(R.canRemoveMember(co1, tree, dev1, m('T1'))).toBe(false);
    });
    it('P-076 (ADR 0018) a Manager moves a member to another team in their sub-department', () =>
      expect(R.canMoveMember(fsdMgr, tree, dev1, m('T1'), 'T2')).toBe(true));
  });
});

describe('Acting on yourself, equals and higher positions', () => {
  it('P-077 Super Admin may not block or delete own account', () =>
    expect(R.canBlock(sa, tree, sa) || R.canDeleteUser(sa, tree, sa)).toBe(false));
  it('P-078 SL Manager may not block own account', () => expect(R.canBlock(fsdMgr, tree, fsdMgr)).toBe(false));
  it('P-079 Sales Lead may not change own position or remove self', () =>
    expect(
      R.canChangePosition(salesLead, tree, salesLead, m('SALES', 'HEAD'), 'MEMBER') ||
        R.canRemoveMember(salesLead, tree, salesLead, m('SALES', 'HEAD')),
    ).toBe(false));
  it('P-080 Team Leader may not change own position', () =>
    expect(R.canChangePosition(tl1, tree, tl1, m('T1', 'HEAD'), 'DEPUTY')).toBe(false));
  it('P-081 Co-leader may not act on own Team Leader', () =>
    expect(
      R.canChangePosition(co1, tree, tl1, m('T1', 'HEAD'), 'MEMBER') || R.canRemoveMember(co1, tree, tl1, m('T1', 'HEAD')),
    ).toBe(false));
  it('P-082 Co-leader may not act on another Co-leader', () =>
    expect(
      R.canChangePosition(co1, tree, co1b, m('T1', 'DEPUTY'), 'MEMBER') ||
        R.canRemoveMember(co1, tree, co1b, m('T1', 'DEPUTY')),
    ).toBe(false));
  it('P-083 SL Manager may not block the Ops Head', () => expect(R.canBlock(fsdMgr, tree, opsHead)).toBe(false));
  it('P-084 SL Manager may not block another Manager', () => expect(R.canBlock(fsdMgr, tree, smmMgr)).toBe(false));
  // ADR 0036: only Super Admin acts on a Manager.
  it('P-085 Ops Head may not block an SL Manager below (ADR 0036)', () => expect(R.canBlock(opsHead, tree, fsdMgr)).toBe(false));
  it('P-086 Sales Lead blocks a Sales Team Lead', () => expect(R.canBlock(salesLead, tree, stl1)).toBe(true));
  it('P-087 SL Manager blocks a Team Leader in own line', () => expect(R.canBlock(fsdMgr, tree, tl1)).toBe(true));
  // ADR 0036: Super Admin blocks and deletes anyone but themselves; positions stay U-09.
  it('P-088 Super Admin blocks and deletes another Super Admin, but not themselves', () => {
    expect(R.canBlock(sa, tree, sa2) && R.canDeleteUser(sa, tree, sa2)).toBe(true);
    expect(R.canBlock(sa, tree, sa) || R.canDeleteUser(sa, tree, sa)).toBe(false);
    expect(R.canChangePosition(sa, tree, { ...sa2, memberships: [m('T1')] }, m('T1'), 'HEAD')).toBe(false);
  });
});

describe('Block, unblock and delete', () => {
  it('P-089 Super Admin blocks any other user', () => expect(R.canBlock(sa, tree, dev1)).toBe(true));
  it('P-090 Super Admin unblocks a blocked user', () => expect(R.canUnblock(sa, tree, blockedUser)).toBe(true));
  it('P-091 Super Admin soft-deletes any other user', () => expect(R.canDeleteUser(sa, tree, dev1)).toBe(true));
  it('P-092 Sales Lead blocks, unblocks, deletes a user wholly in Sales', () =>
    expect(
      R.canBlock(salesLead, tree, sm1) && R.canUnblock(salesLead, tree, sm1) && R.canPurgeUser(salesLead, tree, sm1) && !R.canDeleteUser(salesLead, tree, sm1),
    ).toBe(true));
  it('P-093 Ops Head does so for a user wholly under Operation', () =>
    expect(
      R.canBlock(opsHead, tree, dev1) && R.canUnblock(opsHead, tree, dev1) && R.canPurgeUser(opsHead, tree, dev1) && !R.canDeleteUser(opsHead, tree, dev1),
    ).toBe(true));
  it('P-094 SL Manager does so for a user wholly in own line', () =>
    expect(
      R.canBlock(fsdMgr, tree, dev1) && R.canUnblock(fsdMgr, tree, dev1) && R.canPurgeUser(fsdMgr, tree, dev1) && !R.canDeleteUser(fsdMgr, tree, dev1),
    ).toBe(true));
  it('P-095 SL Manager may not block a user also in another line', () =>
    expect(R.canBlock(fsdMgr, tree, t1AndT3)).toBe(false));
  it('P-096 Sales Lead may not block a user also in Operation', () =>
    expect(R.canBlock(salesLead, tree, salesAndOps)).toBe(false));
  it('P-097 Ops Head may not delete a user also in Sales', () =>
    expect(R.canDeleteUser(opsHead, tree, salesAndOps)).toBe(false));
  it('P-098 SL Manager may not block or delete a user only in another line', () =>
    expect(R.canBlock(fsdMgr, tree, dev3) || R.canDeleteUser(fsdMgr, tree, dev3)).toBe(false));
  // ADR 0036: a team Lead blocks the plain members of their own team; soft delete is Super Admin only.
  it('P-099 Team Leader blocks own members but may not delete or act on other teams', () => {
    expect(R.canBlock(tl1, tree, dev1) && R.canUnblock(tl1, tree, dev1) && R.canPurgeUser(tl1, tree, dev1)).toBe(true);
    expect(R.canDeleteUser(tl1, tree, dev1) || R.canBlock(tl1, tree, dev2) || R.canBlock(tl1, tree, co1)).toBe(false);
  });
  it('P-100 Co-leader may not block, unblock or delete', () =>
    expect(R.canBlock(co1, tree, dev1) || R.canUnblock(co1, tree, dev1) || R.canDeleteUser(co1, tree, dev1)).toBe(false));
  it('P-101 Sales Team Lead blocks own members but may not delete or act on another team', () => {
    expect(R.canBlock(stl1, tree, sm1) && R.canUnblock(stl1, tree, sm1)).toBe(true);
    expect(R.canDeleteUser(stl1, tree, sm1) || R.canBlock(stl1, tree, sm2)).toBe(false);
  });
  it('P-102 members may not block, unblock or delete', () =>
    expect(R.canBlock(sm1, tree, sm2) || R.canDeleteUser(dev1, tree, dev2)).toBe(false));
  it('P-103 Viewer may not block, unblock or delete', () =>
    expect(R.canBlock(viewer, tree, dev1) || R.canUnblock(viewer, tree, dev1) || R.canDeleteUser(viewer, tree, dev1)).toBe(
      false,
    ));
  it('P-105 Super Admin restores an account deleted under 90 days ago', () =>
    expect(R.canRestoreUser(sa, daysAgo(30), now)).toBe(true));
  it('P-106 Super Admin may not restore an account deleted over 90 days ago', () =>
    expect(R.canRestoreUser(sa, daysAgo(91), now)).toBe(false));
  describe('undecided — denied', () => {
    // U-10: undecided, denied until decided
    it('P-104 department or SL Head blocks a user with no memberships', () =>
      expect([salesLead, opsHead, fsdMgr].some((a) => R.canBlock(a, tree, viewer) || R.canDeleteUser(a, tree, viewer))).toBe(
        false,
      ));
    // U-11: undecided, denied until decided
    it('P-107 department or SL Head restores a deleted account', () =>
      expect(R.canRestoreUser(opsHead, daysAgo(30), now) || R.canRestoreUser(fsdMgr, daysAgo(30), now)).toBe(false));
  });
});

describe('Granting tool permissions', () => {
  it('P-108 Super Admin grants to any user', () =>
    expect(R.canGrantTool(sa, tree, dev1) && R.canGrantTool(sa, tree, sm1)).toBe(true));
  it('P-109 Sales Lead grants to a user wholly in Sales', () => expect(R.canGrantTool(salesLead, tree, sm1)).toBe(true));
  it('P-110 Ops Head grants to a user wholly under Operation', () =>
    expect(R.canGrantTool(opsHead, tree, dev3)).toBe(true));
  it('P-111 SL Manager grants to a user wholly in own line', () => expect(R.canGrantTool(fsdMgr, tree, dev1)).toBe(true));
  it('P-112 SL Manager may not grant to a user also outside own line', () =>
    expect(R.canGrantTool(fsdMgr, tree, t1AndT3)).toBe(false));
  it('P-113 SL Manager may not grant to a user only in another line', () =>
    expect(R.canGrantTool(fsdMgr, tree, dev3)).toBe(false));
  it('P-114 Team Leader may not grant', () => expect(R.canGrantTool(tl1, tree, dev1)).toBe(false));
  it('P-115 Co-leader may not grant', () => expect(R.canGrantTool(co1, tree, dev1)).toBe(false));
  it('P-116 Sales Team Lead may not grant', () => expect(R.canGrantTool(stl1, tree, sm1)).toBe(false));
  it('P-117 members may not grant', () =>
    expect(R.canGrantTool(sm1, tree, sm2) || R.canGrantTool(dev1, tree, dev2)).toBe(false));
  it('P-118 Viewer may not grant', () => expect(R.canGrantTool(viewer, tree, dev1)).toBe(false));
  describe('undecided — denied', () => {
    // U-12: undecided, denied until decided
    it('P-119 SL Manager grants self a permission', () => expect(R.canGrantTool(fsdMgr, tree, fsdMgr)).toBe(false));
    // U-13: undecided, denied until decided
    it('P-120 SL Manager grants to the Ops Head', () => expect(R.canGrantTool(fsdMgr, tree, opsHead)).toBe(false));
    // U-14: undecided, denied until decided
    it('P-121 department or SL Head revokes a grant', () =>
      expect(R.canRevokeTool(opsHead) || R.canRevokeTool(fsdMgr) || R.canRevokeTool(salesLead)).toBe(false));
  });
});

describe('Using tool permissions', () => {
  it('P-122 holder of UPDATE_SHEET_CREATE creates an entry', () =>
    expect(R.hasTool(withTool(dev1, 'UPDATE_SHEET_CREATE'), 'UPDATE_SHEET_CREATE')).toBe(true));
  it('P-123 without UPDATE_SHEET_CREATE is refused', () =>
    expect(R.hasTool(withTool(dev1, 'UPDATE_SHEET_DONE'), 'UPDATE_SHEET_CREATE')).toBe(false));
  it('P-124 holder of UPDATE_SHEET_TL_CHECK marks TL checked', () =>
    expect(R.hasTool(withTool(tl1, 'UPDATE_SHEET_TL_CHECK'), 'UPDATE_SHEET_TL_CHECK')).toBe(true));
  it('P-125 without UPDATE_SHEET_TL_CHECK is refused', () =>
    expect(R.hasTool(tl1, 'UPDATE_SHEET_TL_CHECK')).toBe(false));
  it('P-126 holder of UPDATE_SHEET_DONE marks Done', () =>
    expect(R.hasTool(withTool(dev1, 'UPDATE_SHEET_DONE'), 'UPDATE_SHEET_DONE')).toBe(true));
  it('P-127 without UPDATE_SHEET_DONE is refused', () => expect(R.hasTool(dev1, 'UPDATE_SHEET_DONE')).toBe(false));
  it('P-128 holder of ANNOUNCEMENT_CREATE posts', () =>
    expect(R.canPostAnnouncement(withTool(dev1, 'ANNOUNCEMENT_CREATE'))).toBe(true));
  it('P-129 without ANNOUNCEMENT_CREATE is refused', () => expect(R.canPostAnnouncement(opsHead)).toBe(false));
  it('P-130 any active user reads announcements', () => expect(R.canReadAnnouncements(dev1)).toBe(true));
  it('P-131 Viewer reads announcements', () => expect(R.canReadAnnouncements(viewer)).toBe(true));
  describe('undecided — denied', () => {
    // U-15: undecided, denied until decided
    it('P-132 raising an issue without ISSUE_CREATE', () =>
      expect(R.canCreateIssue(sm1, tree, projT1)).toBe(false));
    // ADR 0024 ends U-16: a status change needs no ISSUE_UPDATE grant.
    it('P-133 (ADR 0024) changing status without ISSUE_UPDATE is allowed', () =>
      expect(R.canChangeIssueStatus(dev1, tree, issueOf(projT1), 'Fixed the layout')).toBe(true));
    // U-17: undecided, denied until decided
    it('P-134 Super Admin with no grant uses a tool', () =>
      expect(R.hasTool(sa, 'UPDATE_SHEET_CREATE') || R.canPostAnnouncement(sa)).toBe(false));
    // U-18: undecided, denied until decided
    it('P-135 Viewer holding ANNOUNCEMENT_CREATE posts', () =>
      expect(R.canPostAnnouncement(withTool(viewer, 'ANNOUNCEMENT_CREATE'))).toBe(false));
  });
});

describe('Designations', () => {
  it('P-136 Super Admin creates or edits a designation', () => expect(R.canEditDesignations(sa)).toBe(true));
  it('P-137 department Heads may not', () =>
    expect(R.canEditDesignations(salesLead) || R.canEditDesignations(opsHead)).toBe(false));
  it('P-138 SL Manager may not', () => expect(R.canEditDesignations(fsdMgr)).toBe(false));
  it('P-139 team Heads and Deputies may not', () => expect([tl1, co1, stl1].some(R.canEditDesignations)).toBe(false));
  it('P-140 members may not', () => expect([sm1, dev1].some(R.canEditDesignations)).toBe(false));
  it('P-141 Viewer may not', () => expect(R.canEditDesignations(viewer)).toBe(false));
});

describe("Month's sheet tab", () => {
  it('P-142 Super Admin registers it', () => expect(R.canRegisterSheetTab(sa, tree)).toBe(true));
  it('P-143 Sales Lead registers it', () => expect(R.canRegisterSheetTab(salesLead, tree)).toBe(true));
  it('P-144 Sales Team Lead may not', () => expect(R.canRegisterSheetTab(stl1, tree)).toBe(false));
  it('P-145 Ops Head may not', () => expect(R.canRegisterSheetTab(opsHead, tree)).toBe(false));
  it('P-146 SL Manager may not', () => expect(R.canRegisterSheetTab(fsdMgr, tree)).toBe(false));
  it('P-147 members may not', () =>
    expect(R.canRegisterSheetTab(sm1, tree) || R.canRegisterSheetTab(dev1, tree)).toBe(false));
  it('P-148 Viewer may not', () => expect(R.canRegisterSheetTab(viewer, tree)).toBe(false));
});

describe('Sheet team names', () => {
  it('P-149 Super Admin maps to any team', () =>
    expect(R.canMapTeamAlias(sa, tree, 'T1') && R.canMapTeamAlias(sa, tree, 'T3')).toBe(true));
  it('P-150 Ops Head maps to any team under Operation', () =>
    expect(R.canMapTeamAlias(opsHead, tree, 'T1') && R.canMapTeamAlias(opsHead, tree, 'T3')).toBe(true));
  it('P-151 SL Manager maps to a team in own line', () => expect(R.canMapTeamAlias(fsdMgr, tree, 'T1')).toBe(true));
  it('P-152 SL Manager may not map to another line', () => expect(R.canMapTeamAlias(fsdMgr, tree, 'T3')).toBe(false));
  it('P-153 Sales Lead may not map', () =>
    expect(R.canMapTeamAlias(salesLead, tree, 'T1') || R.canMapTeamAlias(salesLead, tree, 'ST1')).toBe(false));
  it('P-154 Team Leader and Co-leader may not map', () =>
    expect(R.canMapTeamAlias(tl1, tree, 'T1') || R.canMapTeamAlias(co1, tree, 'T1')).toBe(false));
  it('P-155 Sales Team Lead and members may not map', () =>
    expect([stl1, sm1, dev1].some((a) => R.canMapTeamAlias(a, tree, 'T1') || R.canMapTeamAlias(a, tree, 'ST1'))).toBe(
      false,
    ));
  it('P-156 Viewer may not map', () => expect(R.canMapTeamAlias(viewer, tree, 'T1')).toBe(false));
});

describe('Sync now', () => {
  it('P-157 department and SL Heads run it', () =>
    expect([salesLead, opsHead, fsdMgr].every((a) => R.canSyncNow(a, tree))).toBe(true));
  it('P-160 members may not', () => expect(R.canSyncNow(sm1, tree) || R.canSyncNow(dev1, tree)).toBe(false));
  it('P-161 Viewer may not', () => expect(R.canSyncNow(viewer, tree)).toBe(false));
  describe('undecided — denied', () => {
    // U-19: undecided, denied until decided
    it('P-158 team Heads and Co-leaders run it', () =>
      expect([tl1, stl1, co1].some((a) => R.canSyncNow(a, tree))).toBe(false));
    // U-20: undecided, denied until decided
    it('P-159 Super Admin runs it', () => expect(R.canSyncNow(sa, tree)).toBe(false));
  });
});

describe('Project assignment', () => {
  it('P-162 Super Admin assigns on any project', () => expect(R.canAssign(sa, tree, projT3)).toBe(true));
  it('P-163 Ops Head assigns on any ops project', () => expect(R.canAssign(opsHead, tree, projT3)).toBe(true));
  it('P-164 SL Manager assigns in own line', () => expect(R.canAssign(fsdMgr, tree, projT1)).toBe(true));
  it('P-165 SL Manager may not assign in another line', () => expect(R.canAssign(fsdMgr, tree, projT3)).toBe(false));
  it('P-166 Team Leader assigns on own team project', () => expect(R.canAssign(tl1, tree, projT1)).toBe(true));
  it('P-167 Co-leader assigns on own team project', () => expect(R.canAssign(co1, tree, projT1)).toBe(true));
  it('P-168 Team Leader and Co-leader may not assign on another team', () =>
    expect(R.canAssign(tl1, tree, projT2) || R.canAssign(co1, tree, projT2)).toBe(false));
  it('P-169 Sales Lead may not assign', () => expect(R.canAssign(salesLead, tree, projT1)).toBe(false));
  it('P-170 Sales Team Lead may not assign', () => expect(R.canAssign(stl1, tree, projT1)).toBe(false));
  it('P-171 members may not assign', () =>
    expect(R.canAssign(sm1, tree, projT1) || R.canAssign(dev1, tree, projT1)).toBe(false));
  it('P-172 Viewer may not assign', () => expect(R.canAssign(viewer, tree, projT1)).toBe(false));
  it('P-173 a person outside the team may not be assigned', () =>
    expect(R.canAssign(tl1, tree, projT1, dev2)).toBe(false));
});

describe('Seeing projects', () => {
  it('P-174 Super Admin sees any project', () => expect(R.canSeeProject(sa, tree, projT3)).toBe(true));
  it('P-175 Viewer sees any project', () => expect(R.canSeeProject(viewer, tree, projT3)).toBe(true));
  it('P-176 Sales Lead sees any project', () => expect(R.canSeeProject(salesLead, tree, projT3)).toBe(true));
  // ADR 0025: Sales sees a project only through its profile's sales team.
  it('P-177 Sales Team Lead sees own team profile projects only', () =>
    expect([R.canSeeProject(stl1, tree, projT1), R.canSeeProject(stl1, tree, projT3)]).toEqual([true, false]));
  // T-334 / ADR 0071 §6: a plain Sales member only while holding the profile.
  it('P-178 Sales member sees own team profile projects only, and only held ones', () =>
    expect([
      R.canSeeProject(sm1, tree, { ...projT1, holderIds: ['sm1'] }),
      R.canSeeProject(sm1, tree, projT1),
      R.canSeeProject(sm1, tree, { ...projT3, holderIds: ['sm1'] }),
    ]).toEqual([true, false, false]));
  it('P-179 Ops Head sees any ops project', () => expect(R.canSeeProject(opsHead, tree, projT3)).toBe(true));
  // ADR 0025: a Head position no longer opens projects outside the person's own scope.
  it('P-180 SL Manager sees own line, not another line', () =>
    expect([R.canSeeProject(fsdMgr, tree, projT1), R.canSeeProject(fsdMgr, tree, projT3)]).toEqual([true, false]));
  it('P-181 Team Leader sees own team, not another team', () =>
    expect([R.canSeeProject(tl1, tree, projT1), R.canSeeProject(tl1, tree, projT2)]).toEqual([true, false]));
  it('a Sales member sees nothing on a profile with no team; the Sales Head does', () => {
    const unclaimed = project('T1', 'sm1', [], null);
    expect(R.canSeeProject(sm1, tree, unclaimed)).toBe(false);
    expect(R.canSeeProject(stl1, tree, unclaimed)).toBe(false);
    expect(R.canSeeProject(salesLead, tree, unclaimed)).toBe(true);
  });
  it('moving the profile to another team moves visibility with it', () => {
    const moved = { ...projT1, salesTeamId: 'ST2' };
    expect([R.canSeeProject(sm1, tree, { ...moved, holderIds: ['sm1'] }), R.canSeeProject(sm2, tree, { ...moved, holderIds: ['sm2'] })]).toEqual([false, true]);
  });
  it('P-182 Ops member sees own team project not assigned to them', () =>
    expect(R.canSeeProject(dev1, tree, projT1Unassigned)).toBe(true));
  it('P-183 Ops member may not see another team project', () =>
    expect(R.canSeeProject(dev1, tree, projT2)).toBe(false));
  it('P-185 Ops member may not ask AI about another team project', () =>
    expect(R.canAskAi(dev1, tree, projT2)).toBe(false));
  it('P-186 Ops member asks AI about own team project', () => expect(R.canAskAi(dev1, tree, projT1)).toBe(true));
  describe('undecided — denied', () => {
    // U-21: undecided, denied until decided
    it('P-184 Co-leader sees another team project', () => expect(R.canSeeProject(co1, tree, projT2)).toBe(false));
  });
});

// These cases test the `canRaiseIssue` rule itself, as the spec assumes U-15 in its favour.
// The route-level check `canCreateIssue` also needs ISSUE_CREATE while U-15 is undecided (see P-132).
describe('Raising issues', () => {
  it('P-187 Super Admin raises an issue', () => expect(R.canRaiseIssue(sa, tree, projT3)).toBe(true));
  it('P-188 department Heads raise an issue', () =>
    expect(R.canRaiseIssue(salesLead, tree, projT3) && R.canRaiseIssue(opsHead, tree, projT3)).toBe(true));
  it('P-189 SL Manager raises an issue', () => expect(R.canRaiseIssue(fsdMgr, tree, projT1)).toBe(true));
  it('P-190 team Heads raise an issue', () =>
    expect(R.canRaiseIssue(tl1, tree, projT1) && R.canRaiseIssue(stl1, tree, projT1)).toBe(true));
  // T-334 / ADR 0071 §6: on a profile they hold now.
  it('P-191 Sales member raises an issue', () =>
    expect([R.canRaiseIssue(sm1, tree, { ...projT1, holderIds: ['sm1'] }), R.canRaiseIssue(sm1, tree, projT1)]).toEqual([true, false]));
  it('a Sales member may not raise an issue on another team profile', () =>
    expect(R.canRaiseIssue(sm1, tree, projT3)).toBe(false));
  it('P-192 Ops member raises an issue on own team project', () =>
    expect(R.canRaiseIssue(dev1, tree, projT1)).toBe(true));
  it('P-193 Viewer may not raise an issue', () =>
    expect(R.canRaiseIssue(viewer, tree, projT1) || R.canCreateIssue(withTool(viewer, 'ISSUE_CREATE'), tree, projT1)).toBe(
      false,
    ));
});

describe('Changing issue status', () => {
  const soldBySm2 = project('T1', 'sm2', ['dev1']);
  const movedToT2 = project('T2', 'sm1', []);
  it('P-194 Super Admin resolves any issue', () => expect(R.canResolveIssue(sa, tree, issueOf(projT3))).toBe(true));
  it('P-195 Sales Lead resolves any issue', () =>
    expect(R.canResolveIssue(salesLead, tree, issueOf(projT3))).toBe(true));
  it('P-196 Ops Head resolves on any ops project', () =>
    expect(R.canResolveIssue(opsHead, tree, issueOf(projT3))).toBe(true));
  it('P-197 SL Manager resolves in own line', () => expect(R.canResolveIssue(fsdMgr, tree, issueOf(projT1))).toBe(true));
  it('P-198 SL Manager may not resolve in another line', () =>
    expect(R.canResolveIssue(fsdMgr, tree, issueOf(projT3))).toBe(false));
  it('P-199 Team Leader resolves on own team project', () =>
    expect(R.canResolveIssue(tl1, tree, issueOf(projT1))).toBe(true));
  it('P-200 Co-leader resolves on own team project', () =>
    expect(R.canResolveIssue(co1, tree, issueOf(projT1))).toBe(true));
  it('P-201 Team Leader and Co-leader may not resolve on another team', () =>
    expect(R.canResolveIssue(tl1, tree, issueOf(projT2)) || R.canResolveIssue(co1, tree, issueOf(projT2))).toBe(false));
  it('P-202 Sales member resolves where they are the sales person (T-334: while holding the profile)', () =>
    expect(R.canResolveIssue(sm1, tree, issueOf({ ...projT1, holderIds: ['sm1'] }))).toBe(true));
  it('P-203 Sales member may not resolve on a project sold by someone else', () =>
    expect(R.canResolveIssue(sm1, tree, issueOf(soldBySm2))).toBe(false));
  it('P-204 Ops member resolves on a project they are assigned to', () =>
    expect(R.canResolveIssue(dev1, tree, issueOf(projT1))).toBe(true));
  it('P-205 (ADR 0019) an Ops member resolves on their own team project even when not assigned', () =>
    expect(R.canResolveIssue(dev1, tree, issueOf(projT1Unassigned))).toBe(true));
  it('P-206 Ops member may not resolve after the project moved to another team', () =>
    expect(R.canResolveIssue(dev1, tree, issueOf(movedToT2))).toBe(false));
  it('P-208 Viewer may not resolve', () => expect(R.canResolveIssue(viewer, tree, issueOf(projT1))).toBe(false));
  it('P-211 status change without a note is refused', () => {
    const lead = withTool(tl1, 'ISSUE_UPDATE');
    expect(R.canChangeIssueStatus(lead, tree, issueOf(projT1), 'Checked with client')).toBe(true);
    expect(R.canChangeIssueStatus(lead, tree, issueOf(projT1), '')).toBe(false);
    expect(R.canChangeIssueStatus(lead, tree, issueOf(projT1), '   ')).toBe(false);
    expect(R.canChangeIssueStatus(lead, tree, issueOf(projT1), null)).toBe(false);
  });
  describe('ADR 0024: whoever sees the issue and writes may resolve (U-22, U-23 end)', () => {
    const noProject: IssueRef = { teamId: null, serviceLineId: 'FSD', project: null };
    it('P-207 Sales Team Lead resolves on a project their sales team sees', () =>
      expect(R.canResolveIssue(stl2, tree, issueOf(projT3))).toBe(R.canSeeProjectIssue(stl2, tree, projT3)));
    it('P-209 SL Manager resolves an issue saved with no project in own line', () =>
      expect(R.canResolveIssue(fsdMgr, tree, noProject)).toBe(true));
    it('P-210 the raiser resolves an issue saved with no project; someone else does not', () => {
      expect(R.canResolveIssue(dev1, tree, noProject, dev1.id)).toBe(true);
      expect(R.canResolveIssue(dev1, tree, noProject)).toBe(false);
    });
    it('resolving is exactly seeing plus writing', () => {
      for (const a of [sa, salesLead, opsHead, fsdMgr, tl1, co1, sm1, dev1, stl2]) {
        for (const p of [projT1, projT2, projT3]) {
          expect(R.canResolveIssue(a, tree, issueOf(p))).toBe(R.canSeeProjectIssue(a, tree, p));
        }
      }
      expect(R.canSeeProjectIssue(viewer, tree, projT1)).toBe(true);
      expect(R.canResolveIssue(viewer, tree, issueOf(projT1))).toBe(false);
    });
    it('canSeeProjectIssue matches canSeeProject (ADR 0025 rule from T-132)', () => {
      for (const a of [sa, viewer, salesLead, opsHead, fsdMgr, tl1, co1, sm1, dev1, stl2]) {
        for (const p of [projT1, projT2, projT3]) expect(R.canSeeProjectIssue(a, tree, p)).toBe(R.canSeeProject(a, tree, p));
      }
    });
  });
});

describe('Chat groups', () => {
  const projectGroup: ConversationRef = { ...group, type: 'PROJECT' };
  const afterRemoval: ConversationRef = { ...group, members: group.members.filter((x) => x.userId !== 'sm1') };
  it('P-212 any active user creates a group', () =>
    expect([dev1, opsHead, sa, sm1].every(R.canCreateConversation)).toBe(true));
  it('P-214 Owner adds a member', () => expect(R.canAddConversationMember(owner, group, outsider)).toBe(true));
  it('P-215 Admin adds a member', () => expect(R.canAddConversationMember(admin, group, outsider)).toBe(true));
  it('P-216 Member may not add', () => expect(R.canAddConversationMember(member, group, outsider)).toBe(false));
  it('P-217 blocked, deleted or existing members may not be added', () =>
    expect(
      R.canAddConversationMember(owner, group, blockedUser) ||
        R.canAddConversationMember(owner, group, deletedUser) ||
        R.canAddConversationMember(admin, group, member),
    ).toBe(false));
  it('P-218 Owner removes a Member', () => expect(R.canRemoveConversationMember(owner, group, 'sm1')).toBe(true));
  it('P-219 Admin removes a Member', () => expect(R.canRemoveConversationMember(admin, group, 'sm1')).toBe(true));
  it('P-220 Member may not remove another member', () =>
    expect(R.canRemoveConversationMember(member, group, 'dev2')).toBe(false));
  it('P-221 Owner and Admin rename the group', () =>
    expect(R.canRenameConversation(owner, group) && R.canRenameConversation(admin, group)).toBe(true));
  it('P-222 Member may not rename', () => expect(R.canRenameConversation(member, group)).toBe(false));
  it('P-223 Owner and Admin promote a Member', () =>
    expect(R.canPromoteToAdmin(owner, group, 'sm1') && R.canPromoteToAdmin(admin, group, 'sm1')).toBe(true));
  it('P-224 Member may not promote', () => expect(R.canPromoteToAdmin(member, group, 'sm1')).toBe(false));
  // U-26, U-27, U-28 decided 2026-11-28 (WhatsApp way).
  it('P-227 nobody removes or demotes the Owner', () =>
    expect(R.canRemoveConversationMember(admin, group, 'dev1') || R.canDemoteAdmin(admin, group, 'dev1')).toBe(false));
  it('P-228 Admin removes or demotes another Admin', () =>
    expect(R.canRemoveConversationMember(admin, group, 'co1') && R.canDemoteAdmin(admin, group, 'co1')).toBe(true));
  it('P-229 Owner demotes or removes an Admin', () =>
    expect(R.canDemoteAdmin(owner, group, 'co1') && R.canRemoveConversationMember(owner, group, 'co1')).toBe(true));
  it('nobody dismisses or removes themselves; a Member cannot be dismissed; a Member cannot act', () =>
    expect(
      R.canDemoteAdmin(admin, group, 'dev2') ||
        R.canRemoveConversationMember(admin, group, 'dev2') ||
        R.canDemoteAdmin(owner, group, 'sm1') ||
        R.canDemoteAdmin(member, group, 'co1') ||
        R.canRemoveConversationMember(member, group, 'co1'),
    ).toBe(false));
  it('P-225 Member and Admin leave', () =>
    expect(R.canLeaveConversation(member, group) && R.canLeaveConversation(admin, group)).toBe(true));
  it('P-230 every member reads and sends', () =>
    expect([owner, admin, member].every((a) => R.canReadConversation(a, group) && R.canSendMessage(a, group))).toBe(
      true,
    ));
  it('P-231 Super Admin not in the group may not read it', () =>
    expect(R.canReadConversation(sa, group)).toBe(false));
  it('P-232 Viewer not in the group may not read it', () => expect(R.canReadConversation(viewer, group)).toBe(false));
  it('P-233 Heads not in the group may not read it', () =>
    expect([tl1, fsdMgr, opsHead].some((a) => R.canReadConversation(a, group))).toBe(false));
  it('P-234 non-members may not send', () =>
    expect(R.canSendMessage(outsider, group) || R.canSendMessage(sa, group)).toBe(false));
  it('P-235 a removed member may not read', () => expect(R.canReadConversation(member, afterRemoval)).toBe(false));
  it('P-236 a blocked member may not read or receive', () =>
    expect(R.canReadConversation({ ...member, accountStatus: 'BLOCKED' }, group)).toBe(false));
  it('P-238 a member edits or deletes own message', () =>
    expect(R.canEditMessage(member, group, { senderId: 'sm1' }) && R.canDeleteMessage(member, group, { senderId: 'sm1' })).toBe(
      true,
    ));
  it("P-239 a Member may not edit or delete another's message", () =>
    expect(R.canEditMessage(member, group, { senderId: 'dev1' }) || R.canDeleteMessage(member, group, { senderId: 'dev1' })).toBe(
      false,
    ));
  describe('undecided — denied', () => {
    // U-24: undecided, denied until decided
    it('P-213 Viewer creates a group', () => expect(R.canCreateConversation(viewer)).toBe(false));
    // U-25: undecided, denied until decided
    it('P-226 Owner leaves', () => expect(R.canLeaveConversation(owner, group)).toBe(false));
  });
  // ADR 0032 (decided U-29, 2026-11-28): any project group member adds; only hand-added people are removed or leave.
  describe('project groups by hand (ADR 0032)', () => {
    const handGroup: ConversationRef = {
      type: 'PROJECT',
      members: [...projectGroup.members, { userId: outsider.id, role: 'MEMBER', addedById: 'sm1' }],
    };
    it('P-237 any member, not only an Owner or Admin, adds someone to a project group', () =>
      expect(R.canAddConversationMember(member, projectGroup, outsider)).toBe(true));
    it('P-237b a non-member adds nobody to a project group', () =>
      expect(R.canAddConversationMember(outsider, projectGroup, dev1)).toBe(false));
    it('P-237c any member removes a hand-added person, never a system-added one or themselves', () => {
      expect(R.canRemoveConversationMember(member, handGroup, outsider.id)).toBe(true);
      expect(R.canRemoveConversationMember(admin, handGroup, 'sm1')).toBe(false);
      expect(R.canRemoveConversationMember(outsider, handGroup, outsider.id)).toBe(false);
    });
    it('P-237d a hand-added person may leave; a system-added one may not', () => {
      expect(R.canLeaveConversation(outsider, handGroup)).toBe(true);
      expect(R.canLeaveConversation(member, handGroup)).toBe(false);
    });
  });
});

describe('Audit log', () => {
  // P-241 (not logged in) is covered by the requireActor middleware tests.
  it('P-242 Super Admin reads all entries', () => expect(R.canReadAuditLog(sa)).toBe(true));
  // U-31: undecided, T-015 allows a Viewer to read until decided
  it('P-243 Viewer reads the audit log', () => expect(R.canReadAuditLog(viewer)).toBe(true));
  it('P-246 members with no Head or Deputy position may not read', () =>
    expect(R.canReadAuditLog(sm1) || R.canReadAuditLog(dev1)).toBe(false));
  describe('undecided — denied', () => {
    // U-32: undecided, denied until decided
    it('P-244 department and SL Heads read their scope', () =>
      expect([salesLead, opsHead, fsdMgr].some(R.canReadAuditLog)).toBe(false));
    // U-33: undecided, denied until decided
    it('P-245 team Heads and Co-leaders read their team', () =>
      expect([tl1, co1, stl1].some(R.canReadAuditLog)).toBe(false));
  });
});

describe('Other carried-over modules', () => {
  const manager = { ...dev1, isComplaintManager: true };
  it('P-247 complaint manager lists, reads and changes status', () =>
    expect(R.canReadComplaints(manager) && R.canChangeComplaintStatus(manager)).toBe(true));
  it('P-248 anyone else may not', () =>
    expect([tl1, co1, dev1, opsHead].some((a) => R.canReadComplaints(a) || R.canChangeComplaintStatus(a))).toBe(false));
  it('P-250 Super Admin makes someone a complaint manager', () =>
    expect(R.canAppointComplaintManager(sa)).toBe(true));
  it('P-251 nobody else may', () =>
    expect([salesLead, opsHead, fsdMgr, tl1, dev1, viewer].some(R.canAppointComplaintManager)).toBe(false));
  it('P-252 Super Admin runs a database tool', () => expect(R.canRunDatabaseTool(sa)).toBe(true));
  it('P-253 nobody else may, Viewer included', () =>
    expect([viewer, salesLead, opsHead, fsdMgr, tl1, dev1].some(R.canRunDatabaseTool)).toBe(false));
  it('P-254 Super Admin changes the daily AI limit', () => expect(R.canChangeAiLimit(sa)).toBe(true));
  describe('undecided — denied', () => {
    // U-34: undecided, denied until decided
    it('P-249 Super Admin or Viewer not a complaint manager reads complaints', () =>
      expect(R.canReadComplaints(sa) || R.canReadComplaints(viewer)).toBe(false));
  });
});

describe('Inactive callers', () => {
  it('a blocked or deleted Super Admin passes no rule', () => {
    const blockedSa = { ...sa, accountStatus: 'BLOCKED' as const };
    const deletedSa = { ...sa, deleted: true };
    expect([blockedSa, deletedSa].some((a) => R.manages(a, tree, 'T1') || R.canEditDesignations(a))).toBe(false);
  });
});
