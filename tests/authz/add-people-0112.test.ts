import { describe, expect, it } from 'vitest';
import * as r from '../../src/authz/rules';
import type { OrgTree } from '../../src/authz/types';
import { actor, dev1, fsdMgr, mem, opsHead, person, sa, salesMember, smmMgr, stl1, tl1, tree, viewer } from './fixtures';

// ADR 0112: who may bring a new person into a team.
const add = (a: Parameters<typeof r.canAddMember>[0], unitId: string, position: 'HEAD' | 'MEMBER' | 'MANAGER' = 'MEMBER') =>
  r.canAddMember(a, tree, { unitId, target: null, position, designationValid: true });

describe('canAddPeopleTo (ADR 0112)', () => {
  it('the Super Admin adds anywhere', () => {
    for (const u of tree.keys()) expect(r.canAddPeopleTo(sa, tree, u)).toBe(true);
  });
  it('a team Leader adds only to their own team', () => {
    expect(r.canAddPeopleTo(tl1, tree, 'T1')).toBe(true);
    expect(r.canAddPeopleTo(tl1, tree, 'T2')).toBe(false);
    expect(r.canAddPeopleTo(tl1, tree, 'FSD')).toBe(false);
    expect(r.canAddPeopleTo(stl1, tree, 'ST1')).toBe(true);
    expect(r.canAddPeopleTo(stl1, tree, 'ST2')).toBe(false);
  });
  it('an Operation Manager adds to the teams of their own service line only', () => {
    expect(r.canAddPeopleTo(fsdMgr, tree, 'T1')).toBe(true);
    expect(r.canAddPeopleTo(fsdMgr, tree, 'T2')).toBe(true);
    expect(r.canAddPeopleTo(fsdMgr, tree, 'T3')).toBe(false);
    expect(r.canAddPeopleTo(smmMgr, tree, 'T3')).toBe(true);
    expect(r.canAddPeopleTo(fsdMgr, tree, 'FSD')).toBe(false);
  });
  it('a Sales Manager adds to the teams of the Sales department', () => {
    const salesMgr = actor('salesMgr', [mem('S', 'MANAGER')]);
    expect(r.canAddPeopleTo(salesMgr, tree, 'ST1')).toBe(true);
    expect(r.canAddPeopleTo(salesMgr, tree, 'T1')).toBe(false);
  });
  it('members, Viewers, blocked Leaders and closed teams are refused', () => {
    expect(r.canAddPeopleTo(dev1, tree, 'T1')).toBe(false);
    expect(r.canAddPeopleTo(salesMember, tree, 'ST1')).toBe(false);
    expect(r.canAddPeopleTo(viewer, tree, 'T1')).toBe(false);
    expect(r.canAddPeopleTo({ ...tl1, accountStatus: 'BLOCKED' }, tree, 'T1')).toBe(false);
    expect(r.canAddPeopleTo(opsHead, tree, 'nope')).toBe(false);
    const closed: OrgTree = new Map(tree);
    closed.set('T1', { ...tree.get('T1')!, isActive: false });
    expect(r.canAddPeopleTo(tl1, closed, 'T1')).toBe(false);
  });
  it('canAddPeopleSomewhere follows the same rule', () => {
    expect(r.canAddPeopleSomewhere(sa, tree)).toBe(true);
    expect(r.canAddPeopleSomewhere(tl1, tree)).toBe(true);
    expect(r.canAddPeopleSomewhere(fsdMgr, tree)).toBe(true);
    expect(r.canAddPeopleSomewhere(dev1, tree)).toBe(false);
    expect(r.canAddPeopleSomewhere(viewer, tree)).toBe(false);
  });
});

describe('canAddMember positions (ADR 0112)', () => {
  it('a Leader adds a plain member, never a Leader', () => {
    expect(add(tl1, 'T1')).toBe(true);
    expect(add(tl1, 'T1', 'HEAD')).toBe(false);
    expect(add(tl1, 'T2')).toBe(false);
  });
  it('an Operation Manager adds a Leader or a member to a team of their line', () => {
    expect(add(fsdMgr, 'T1', 'HEAD')).toBe(true);
    expect(add(fsdMgr, 'T2')).toBe(true);
    expect(add(fsdMgr, 'T3', 'HEAD')).toBe(false);
  });
  it('a Leader adds someone already in the portal only when they are in no team', () => {
    const free = person('free', []);
    expect(r.canAddMember(tl1, tree, { unitId: 'T1', target: free, position: 'MEMBER', designationValid: true })).toBe(true);
    expect(r.canAddMember(tl1, tree, { unitId: 'T1', target: dev1, position: 'MEMBER', designationValid: true })).toBe(false);
  });
  it('only the Super Admin adds a Manager, on the Sales or BDT department', () => {
    expect(add(sa, 'S', 'MANAGER')).toBe(true);
    expect(add(stl1, 'S', 'MANAGER')).toBe(false);
    expect(add(sa, 'O', 'MANAGER')).toBe(false);
  });
});

describe('positionProblem (ADR 0112: Sales has Managers again)', () => {
  it('allows a Manager on the Sales department, not on Operation or a team', () => {
    expect(r.positionProblem(tree, 'S', 'MANAGER')).toBeNull();
    expect(r.positionProblem(tree, 'O', 'MANAGER')).not.toBeNull();
    expect(r.positionProblem(tree, 'ST1', 'MANAGER')).not.toBeNull();
  });
});

describe('canDeleteUser (ADR 0112)', () => {
  it('a Leader soft deletes their own plain member, not someone in another team', () => {
    const dev2 = person('dev2', [mem('T2', 'MEMBER')]);
    expect(r.canDeleteUser(tl1, tree, dev1)).toBe(true);
    expect(r.canDeleteUser(tl1, tree, dev2)).toBe(false);
    expect(r.canDeleteUser(tl1, tree, tl1)).toBe(false);
    expect(r.canDeleteUser(dev1, tree, dev1)).toBe(false);
  });
});
