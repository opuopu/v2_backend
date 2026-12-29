import { describe, expect, it } from 'vitest';
import { canSeeDcClient, dcChatScopeWhere, dcClientScopeWhere, defaultDcAccess, effectiveDcAccess, memberUsesChats } from '../../src/modules/DirectClient/dc.access';
import { dcRoles } from '../../src/modules/DirectClient/dc.roles';
import { actor, tree } from './fixtures';

const roles = (...args: Parameters<typeof actor>) => dcRoles(actor(...args), tree);

describe('ADR 0140 §2: roles from the org tree', () => {
  it('Super Admin', () => {
    const r = roles('sa', [], 'SUPER_ADMIN');
    expect(r.roleTags).toEqual(['SUPER_ADMIN']);
    expect(r.maySeeNames).toBe(true);
  });

  it('Head or Deputy of a service line is Ops Manager of that line; only a Head is listed', () => {
    const head = roles('u', [['web', 'HEAD']]);
    expect(head.roleTags).toEqual(['OPS_MANAGER']);
    expect(head.opsManagerLines).toEqual(['web']);
    expect(head.opsHeadLines).toEqual(['web']);
    expect(head.opsManagedTeams.sort()).toEqual(['crafters', 'pixels']);
    const deputy = roles('u', [['web', 'DEPUTY']]);
    expect(deputy.isOpsManager).toBe(true);
    expect(deputy.opsHeadLines).toEqual([]);
  });

  it('the Operation department head manages every line', () => {
    const r = roles('u', [['ops', 'HEAD']]);
    expect(r.opsManagerLines.sort()).toEqual(['app', 'web']);
    expect(r.opsManagedTeams.sort()).toEqual(['crafters', 'mobile', 'pixels']);
  });

  it('Head of an Operation team is Team Leader; Deputy and Member are Ops members', () => {
    expect(roles('u', [['crafters', 'HEAD']])).toMatchObject({ roleTags: ['TEAM_LEADER'], ledTeams: ['crafters'], maySeeNames: false });
    expect(roles('u', [['crafters', 'DEPUTY']])).toMatchObject({ roleTags: ['OPS_MEMBER'], opsMemberTeams: ['crafters'], maySeeNames: false });
    expect(roles('u', [['crafters', 'MEMBER']]).roleTags).toEqual(['OPS_MEMBER']);
  });

  it('Sales Leader: Head or Deputy of a Sales team, or a Sales department leader for all teams', () => {
    expect(roles('u', [['falcon', 'DEPUTY']])).toMatchObject({ roleTags: ['SALES_LEADER'], salesLeaderTeams: ['falcon'], maySeeNames: true });
    expect(roles('u', [['sales', 'MANAGER']]).salesLeaderTeams.sort()).toEqual(['eagle', 'falcon']);
    expect(roles('u', [['falcon', 'MEMBER']])).toMatchObject({ roleTags: ['SALES_MEMBER'], maySeeNames: false });
  });

  it('BDT, Viewers and people with no team get no role', () => {
    expect(roles('u', [['bdt', 'MEMBER']]).roleTags).toEqual([]);
    expect(roles('u', [], 'VIEWER')).toMatchObject({ roleTags: [], writer: false });
  });

  it('a blocked person has nothing', () => {
    const a = { ...actor('u', [['web', 'HEAD']]), accountStatus: 'BLOCKED' as const };
    expect(dcRoles(a, tree)).toMatchObject({ live: false, roleTags: [], maySeeNames: false });
  });
});

describe('ADR 0140 §3: access defaults', () => {
  it('follows the role when there is no row', () => {
    expect(defaultDcAccess(roles('u', [['falcon', 'HEAD']]))).toEqual({ useChats: true, manageClients: true, automation: false });
    for (const m of [['web', 'HEAD'], ['crafters', 'HEAD'], ['crafters', 'MEMBER']] as const) {
      expect(defaultDcAccess(roles('u', [m]))).toEqual({ useChats: true, manageClients: false, automation: false });
    }
    for (const r of [roles('u', [['falcon', 'MEMBER']]), roles('u', [['bdt', 'MEMBER']]), roles('u', [], 'VIEWER')]) {
      expect(defaultDcAccess(r)).toEqual({ useChats: false, manageClients: false, automation: false });
    }
  });

  it('a saved row wins over the default', () => {
    const member = roles('u', [['falcon', 'MEMBER']]);
    expect(effectiveDcAccess(member, { useChats: true, manageClients: false, automation: true })).toEqual({ useChats: true, manageClients: false, automation: true });
    expect(effectiveDcAccess(roles('u', [['falcon', 'HEAD']]), { useChats: false, manageClients: false, automation: false }).useChats).toBe(false);
  });

  it('the Super Admin always has everything, whatever a row says', () => {
    expect(effectiveDcAccess(roles('sa', [], 'SUPER_ADMIN'), { useChats: false, manageClients: false, automation: false })).toEqual({ useChats: true, manageClients: true, automation: true });
  });

  it('who is added to a chat', () => {
    expect(memberUsesChats({ systemRole: 'USER' }, null)).toBe(true);
    expect(memberUsesChats({ systemRole: 'USER' }, { useChats: false, manageClients: true, automation: false })).toBe(false);
    expect(memberUsesChats({ systemRole: 'SUPER_ADMIN' }, null)).toBe(false);
    expect(memberUsesChats({ systemRole: 'VIEWER' }, null)).toBe(false);
  });
});

describe('ADR 0140 §5: which clients', () => {
  const base = { opsManagerId: null, teamId: null, salesTeamId: null, createdById: null, status: 'ACTIVE' };

  it('Sales Leader: own Sales teams, own clients and UNASSIGNED ones', () => {
    const r = roles('sl', [['falcon', 'HEAD']]);
    expect(canSeeDcClient(r, { ...base, salesTeamId: 'falcon' })).toBe(true);
    expect(canSeeDcClient(r, { ...base, salesTeamId: 'eagle' })).toBe(false);
    expect(canSeeDcClient(r, { ...base, createdById: 'sl' })).toBe(true);
    expect(canSeeDcClient(r, { ...base, status: 'UNASSIGNED' })).toBe(true);
  });

  it('Ops Manager: their clients and teams under their line', () => {
    const r = roles('om', [['web', 'HEAD']]);
    expect(canSeeDcClient(r, { ...base, opsManagerId: 'om' })).toBe(true);
    expect(canSeeDcClient(r, { ...base, teamId: 'pixels' })).toBe(true);
    expect(canSeeDcClient(r, { ...base, teamId: 'mobile' })).toBe(false);
    expect(canSeeDcClient(r, { ...base, status: 'UNASSIGNED' })).toBe(false);
  });

  it('members never see the Clients page', () => {
    expect(canSeeDcClient(roles('u', [['crafters', 'HEAD']]), { ...base, teamId: 'crafters' })).toBe(false);
    expect(dcClientScopeWhere(roles('u', [['falcon', 'MEMBER']]))).toEqual({ id: { in: [] } });
  });

  it('chats: active member with useChats; Super Admin sees all', () => {
    expect(dcChatScopeWhere(roles('sa', [], 'SUPER_ADMIN'), { useChats: true, manageClients: true, automation: true })).toEqual({});
    const m = roles('u', [['crafters', 'MEMBER']]);
    expect(dcChatScopeWhere(m, { useChats: true, manageClients: false, automation: false })).toEqual({ members: { some: { userId: 'u', leftAt: null } } });
    expect(dcChatScopeWhere(m, { useChats: false, manageClients: false, automation: false })).toEqual({ id: { in: [] } });
  });
});
