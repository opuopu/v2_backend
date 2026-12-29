import { describe, expect, it } from 'vitest';
import { routingDiff, type DcActiveMember, type DcRouting } from '../../src/modules/DirectClient/dc.membership';

const none: DcRouting = { opsManagerId: null, teamId: null, salesTeamId: null };
const routed: DcRouting = { opsManagerId: 'om1', teamId: 'crafters', salesTeamId: 'falcon' };
const people = { opsManager: 'om1', teamLeaders: ['tl1'], salesLeaders: ['sl1', 'sd1'] };
const active: DcActiveMember[] = [
  { userId: 'om1', side: 'OPERATION', source: 'AUTO', reason: 'OPS_MANAGER' },
  { userId: 'tl1', side: 'OPERATION', source: 'AUTO', reason: 'TEAM_LEADER' },
  { userId: 'm1', side: 'OPERATION', source: 'MANUAL', reason: 'TEAM_MEMBER' },
  { userId: 'h1', side: 'OPERATION', source: 'MANUAL', reason: 'OTHER_TEAM' },
  { userId: 'sl1', side: 'SALES', source: 'AUTO', reason: 'SALES_LEADER' },
  { userId: 'sd1', side: 'SALES', source: 'AUTO', reason: 'SALES_LEADER' },
  { userId: 's1', side: 'SALES', source: 'MANUAL', reason: 'SALES_MEMBER' },
];
const ids = (d: ReturnType<typeof routingDiff>) => ({ end: [...d.end].sort(), add: d.add.map((a) => `${a.userId}:${a.reason}`).sort() });

describe('ADR 0140 §6: who joins automatically', () => {
  it('nothing changes when the routing is the same', () => {
    expect(routingDiff(routed, routed, active, people)).toEqual({ changed: [], end: [], add: [] });
  });

  it('setting the fields later adds the Ops Manager, the team Head and the Sales Heads and Deputies', () => {
    const d = routingDiff(none, routed, [], people);
    expect(d.changed).toEqual(['opsManagerId', 'teamId', 'salesTeamId']);
    expect(ids(d)).toEqual({ end: [], add: ['om1:OPS_MANAGER', 'sd1:SALES_LEADER', 'sl1:SALES_LEADER', 'tl1:TEAM_LEADER'] });
    expect(d.add.find((a) => a.userId === 'sl1')).toMatchObject({ side: 'SALES', source: 'AUTO' });
  });

  it('only the field set now brings people', () => {
    const d = routingDiff({ ...routed, teamId: null }, routed, active.filter((m) => m.userId !== 'tl1'), people);
    expect(ids(d)).toEqual({ end: [], add: ['tl1:TEAM_LEADER'] });
  });

  it('changing the Ops Manager ends the old one and adds the new one', () => {
    const d = routingDiff(routed, { ...routed, opsManagerId: 'om2' }, active, { ...people, opsManager: 'om2' });
    expect(ids(d)).toEqual({ end: ['om1'], add: ['om2:OPS_MANAGER'] });
  });

  it('changing the team ends the old Head and the hand-picked members of the old team, keeps helpers', () => {
    const d = routingDiff(routed, { ...routed, teamId: 'pixels' }, active, { ...people, teamLeaders: ['tl2'] });
    expect(ids(d)).toEqual({ end: ['m1', 'tl1'], add: ['tl2:TEAM_LEADER'] });
    expect(d.end).not.toContain('h1');
  });

  it('changing the Sales team ends the old leaders and the old Sales members', () => {
    const d = routingDiff(routed, { ...routed, salesTeamId: 'eagle' }, active, { ...people, salesLeaders: ['sl2'] });
    expect(ids(d)).toEqual({ end: ['s1', 'sd1', 'sl1'], add: ['sl2:SALES_LEADER'] });
  });

  it('removing a field ends its people and adds nobody', () => {
    const d = routingDiff(routed, { ...routed, teamId: null }, active, { ...people, teamLeaders: [] });
    expect(ids(d)).toEqual({ end: ['m1', 'tl1'], add: [] });
  });

  it('someone the new routing still brings keeps their row with the new reason', () => {
    // The old Ops Manager is also Head of the (unchanged) team.
    const a: DcActiveMember[] = [{ userId: 'om1', side: 'OPERATION', source: 'AUTO', reason: 'OPS_MANAGER' }];
    const d = routingDiff(routed, { ...routed, opsManagerId: 'om2' }, a, { opsManager: 'om2', teamLeaders: ['om1'], salesLeaders: [] });
    expect(ids(d)).toEqual({ end: [], add: ['om1:TEAM_LEADER', 'om2:OPS_MANAGER'] });
  });

  it('a helper who becomes the new team Head turns into an automatic member', () => {
    const d = routingDiff(routed, { ...routed, teamId: 'pixels' }, active, { ...people, teamLeaders: ['h1'] });
    expect(ids(d)).toEqual({ end: ['m1', 'tl1'], add: ['h1:TEAM_LEADER'] });
  });

  it('people without useChats are not in `people`, so they are not added', () => {
    const d = routingDiff(none, routed, [], { opsManager: null, teamLeaders: [], salesLeaders: ['sl1'] });
    expect(ids(d)).toEqual({ end: [], add: ['sl1:SALES_LEADER'] });
  });
});
