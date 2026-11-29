import { describe, expect, it } from 'vitest';
import { menuFor } from '../../src/authz/menu';
import { canSeeTeamPage, teamScope } from '../../src/authz/rules';
import type { OrgNode, OrgTree } from '../../src/authz/types';
import { actor, co1, dev1, fsdMgr, mem, opsHead, sa, salesLead, salesMember, stl1, tl1, tree as base, viewer } from './fixtures';

// T-130 (client decision 2026-11-28): who sees which part of the Team page.
const node = (id: string, type: OrgNode['type'], parentId: string | null, isActive = true): OrgNode => ({
  id,
  type,
  parentId,
  departmentKind: null,
  isActive,
});

const tree: OrgTree = new Map([
  ...base,
  ...[
    node('TX', 'TEAM', 'FSD', false), // closed team under FSD
    node('CL', 'SERVICE_LINE', 'O', false), // closed sub-department
    node('TY', 'TEAM', 'CL'), // open team below a closed sub-department
  ].map((n) => [n.id, n] as const),
]);

const ids = (a: Parameters<typeof teamScope>[0]) => [...teamScope(a, tree).unitIds].sort();

describe('teamScope', () => {
  it('gives Super Admin and Viewer everything', () => {
    expect(teamScope(sa, tree)).toEqual({ all: true, unitIds: new Set() });
    expect(teamScope(viewer, tree).all).toBe(true);
  });

  it('gives a department Head the department and every open unit below it', () => {
    expect(ids(opsHead)).toEqual(['FSD', 'O', 'SMM', 'T1', 'T2', 'T3']);
    expect(ids(salesLead)).toEqual(['S', 'ST1', 'ST2']);
    expect(teamScope(opsHead, tree).all).toBe(false);
  });

  it('gives a sub-department Manager it and its open teams, not the parent or other sub-departments', () => {
    expect(ids(fsdMgr)).toEqual(['FSD', 'T1', 'T2']);
  });

  it('gives a Team Leader only their own team', () => {
    expect(ids(tl1)).toEqual(['T1']);
    expect(ids(stl1)).toEqual(['ST1']);
  });

  it('treats a legacy Deputy like the Head of the unit', () => {
    expect(ids(co1)).toEqual(['T1']);
  });

  it('gives a plain member nothing', () => {
    expect(ids(dev1)).toEqual([]);
    expect(ids(salesMember)).toEqual([]);
    expect(canSeeTeamPage(dev1, tree)).toBe(false);
    expect(canSeeTeamPage(actor('nobody'), tree)).toBe(false);
  });

  it('gives a blocked or deleted actor nothing, Super Admin included', () => {
    expect(teamScope({ ...opsHead, accountStatus: 'BLOCKED' }, tree)).toEqual({ all: false, unitIds: new Set() });
    expect(teamScope({ ...sa, deleted: true }, tree).all).toBe(false);
    expect(canSeeTeamPage({ ...viewer, accountStatus: 'INVITED' }, tree)).toBe(false);
  });

  it('unions the scopes of someone leading several units', () => {
    const both = actor('both', [mem('FSD', 'HEAD'), mem('ST1', 'HEAD'), mem('T3', 'MEMBER')]);
    expect(ids(both)).toEqual(['FSD', 'ST1', 'T1', 'T2']);
  });

  it('skips inactive units and units below them, and an inactive led unit gives nothing', () => {
    expect(ids(opsHead)).not.toContain('TX');
    expect(ids(opsHead)).not.toContain('CL');
    expect(ids(opsHead)).not.toContain('TY');
    expect(ids(actor('closedMgr', [mem('CL', 'HEAD')]))).toEqual([]);
    expect(ids(actor('closedTl', [mem('TX', 'HEAD')]))).toEqual([]);
  });

  it('canSeeTeamPage is true for every leader', () => {
    for (const a of [sa, viewer, opsHead, fsdMgr, tl1, salesLead]) expect(canSeeTeamPage(a, tree)).toBe(true);
  });
});

describe('the team menu item', () => {
  const has = (a: Parameters<typeof menuFor>[0]) => menuFor(a, tree).includes('team');

  it('shows for Super Admin, Viewer and leaders', () => {
    for (const a of [sa, viewer, opsHead, fsdMgr, tl1]) expect(has(a)).toBe(true);
  });

  it('is hidden from a plain member and a blocked leader', () => {
    expect(has(dev1)).toBe(false);
    expect(has(salesMember)).toBe(false);
    expect(has({ ...tl1, accountStatus: 'BLOCKED' })).toBe(false);
  });

  it('without a tree shows only for Super Admin and Viewer', () => {
    expect(menuFor(sa).includes('team')).toBe(true);
    expect(menuFor(viewer).includes('team')).toBe(true);
    expect(menuFor(tl1).includes('team')).toBe(false);
  });
});
