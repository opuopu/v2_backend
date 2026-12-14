import { describe, expect, it } from 'vitest';
import { opsTeamOf } from '../../src/modules/Ticket/ticket.owner';

// ADR 0097: once the current order is delivered or done, the project's own team owns the thread, so a team change
// after delivery moves the Operation side to the new team. An open order stays with the team delivering it.
describe('opsTeamOf', () => {
  const project = { teamId: 'new' };
  it('an open order belongs to the team delivering it', () => {
    expect(opsTeamOf({ order: { deliveredByTeamId: 'old', opsStage: 'IN_PROGRESS' }, project })).toBe('old');
  });
  it('a delivered or done order hands the thread to the project team', () => {
    expect(opsTeamOf({ order: { deliveredByTeamId: 'old', opsStage: 'DELIVERED' }, project })).toBe('new');
    expect(opsTeamOf({ order: { deliveredByTeamId: 'old', opsStage: 'DONE' }, project })).toBe('new');
  });
  it('falls back when one side is missing', () => {
    expect(opsTeamOf({ order: { deliveredByTeamId: 'old', opsStage: 'DONE' }, project: { teamId: null } })).toBe('old');
    expect(opsTeamOf({ order: null, project })).toBe('new');
  });
});
