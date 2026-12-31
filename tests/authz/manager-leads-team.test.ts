import { describe, expect, it, vi } from 'vitest';

vi.mock('../../src/lib/prisma', () => ({ prisma: {} }));

import * as r from '../../src/authz/rules';
import { workScope } from '../../src/modules/Work/work.access';
import { actor, co1, dev1, dev2, fsdMgr, mem, person, sa, salesMember, smmMgr, stl1, tl1, tree } from './fixtures';

// An Operations Manager (Head or Deputy of an Operation service line) may also be the Lead (HEAD) of Operation teams.
const addTo = (target: ReturnType<typeof person>, unitId: string, position: 'HEAD' | 'MEMBER' | 'DEPUTY' = 'HEAD') =>
  r.canAddMember(sa, tree, { unitId, target, position, designationValid: true });

describe('managesAnotherLine: a Manager who also leads a team', () => {
  it('lets a Manager (Head or Deputy of an Operation line) become HEAD of an Operation team', () => {
    expect(addTo(fsdMgr, 'T1')).toBe(true);
    expect(addTo(fsdMgr, 'T3')).toBe(true);
    expect(addTo(person('fsdDeputy', [mem('FSD', 'DEPUTY')]), 'T1')).toBe(true);
    // Already Lead of another Operation team.
    expect(addTo(person('both', [mem('FSD', 'HEAD'), mem('T2', 'HEAD')]), 'T1')).toBe(true);
  });

  it('refuses a Manager as Member or Deputy of a team, and Sales teams', () => {
    expect(addTo(fsdMgr, 'T1', 'MEMBER')).toBe(false);
    expect(addTo(fsdMgr, 'T1', 'DEPUTY')).toBe(false);
    expect(addTo(fsdMgr, 'ST1')).toBe(false);
  });

  it('refuses plain members, team Leads without a line post, and Sales people', () => {
    expect(addTo(dev2, 'T1')).toBe(false);
    expect(addTo(tl1, 'T2')).toBe(false);
    expect(addTo(salesMember, 'T1')).toBe(false);
    expect(addTo(person('mix', [mem('FSD', 'HEAD'), mem('T2', 'MEMBER')]), 'T1')).toBe(false);
    expect(addTo(person('dept', [mem('O', 'HEAD')]), 'T1')).toBe(false);
  });

  it('keeps the old rule for service lines, now also for a Manager who leads a team', () => {
    expect(addTo(fsdMgr, 'SMM')).toBe(true);
    expect(addTo(person('both', [mem('FSD', 'HEAD'), mem('T1', 'HEAD')]), 'SMM')).toBe(true);
    // A team Lead may now be made a Manager and keep the team post (see below).
    expect(addTo(tl1, 'SMM')).toBe(true);
  });
});

describe('position and removal of the second post', () => {
  const roni = person('roni', [mem('SMM', 'HEAD'), mem('T1', 'HEAD')]);

  it('the team post stays HEAD: no change to Member or Deputy', () => {
    expect(r.canChangePosition(sa, tree, roni, mem('T1', 'HEAD'), 'MEMBER')).toBe(false);
    expect(r.canChangePosition(fsdMgr, tree, roni, mem('T1', 'HEAD'), 'MEMBER')).toBe(false);
  });

  it('a single-post member is still made Lead as before', () => {
    expect(r.canChangePosition(fsdMgr, tree, dev1, mem('T1', 'MEMBER'), 'HEAD')).toBe(true);
  });

  it('the team post can be removed by the Super Admin and the team\'s line Manager', () => {
    expect(r.canRemoveMember(sa, tree, roni, mem('T1', 'HEAD'))).toBe(true);
    expect(r.canRemoveMember(fsdMgr, tree, roni, mem('T1', 'HEAD'))).toBe(true);
    expect(r.canRemoveMember(smmMgr, tree, roni, mem('T1', 'HEAD'))).toBe(false);
  });
});

describe('flowRoleOf and workScope for a Manager who leads a team', () => {
  const own = actor('roni', [mem('FSD', 'HEAD'), mem('T1', 'HEAD')]);
  const other = actor('roni2', [mem('SMM', 'HEAD'), mem('T1', 'HEAD')]);

  it('stays an Operations Manager', () => {
    expect(r.flowRoleOf(own, tree)).toBe('OPS_MANAGER');
    expect(r.flowRoleOf(other, tree)).toBe('OPS_MANAGER');
  });

  it('leads the team: it is in leads, never in opsMemberTeams', () => {
    for (const a of [own, other]) {
      const s = workScope(a, tree);
      expect(s.opsManager).toBe(true);
      expect(s.opsTeams.has('T1')).toBe(true);
      expect(s.leads.has('T1')).toBe(true);
      expect(s.opsMemberTeams.has('T1')).toBe(false);
    }
    expect(workScope(other, tree).opsTeams.has('T3')).toBe(true);
  });
});

describe('the line post cannot go while team Lead posts hang on it', () => {
  const roni = person('roni', [mem('FSD', 'HEAD'), mem('T1', 'HEAD')]);

  it('refuses removing or demoting the only line post', () => {
    expect(r.leavesTeamLeadOrphaned(tree, roni, mem('FSD', 'HEAD'), null)).toBe(true);
    expect(r.canRemoveMember(sa, tree, roni, mem('FSD', 'HEAD'))).toBe(false);
    expect(r.canChangePosition(sa, tree, roni, mem('FSD', 'HEAD'), 'MEMBER')).toBe(false);
    expect(r.canRemoveMember(sa, tree, r.withoutTeamLeadPosts(tree, roni), mem('FSD', 'HEAD'))).toBe(true);
  });

  it('allows it when another line post stays', () => {
    const two = person('two', [mem('FSD', 'HEAD'), mem('SMM', 'DEPUTY'), mem('T1', 'HEAD')]);
    expect(r.leavesTeamLeadOrphaned(tree, two, mem('FSD', 'HEAD'), null)).toBe(false);
    expect(r.canRemoveMember(sa, tree, two, mem('FSD', 'HEAD'))).toBe(true);
  });
});

describe('a team Lead made Operations Manager', () => {
  it('a team Lead (HEAD of an Operation team) may be added as Head of an Operation line', () => {
    expect(addTo(tl1, 'FSD')).toBe(true);
    expect(addTo(tl1, 'SMM')).toBe(true);
    expect(addTo(person('twoTeams', [mem('T1', 'HEAD'), mem('T3', 'HEAD')]), 'SMM')).toBe(true);
  });

  it('a team Member or Deputy, and Sales people, are still refused', () => {
    expect(addTo(dev1, 'FSD')).toBe(false);
    expect(addTo(co1, 'FSD')).toBe(false);
    expect(addTo(stl1, 'FSD')).toBe(false);
    expect(addTo(tl1, 'FSD', 'DEPUTY')).toBe(false);
  });

  it('with both posts the person is an Operations Manager who leads the team', () => {
    const both = actor('both', [mem('T1', 'HEAD'), mem('FSD', 'HEAD')]);
    expect(r.flowRoleOf(both, tree)).toBe('OPS_MANAGER');
    expect(workScope(both, tree).leads.has('T1')).toBe(true);
  });
});
