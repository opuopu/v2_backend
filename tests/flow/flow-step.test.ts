import { describe, expect, it } from 'vitest';
import { flowOf, isDueSoon, isOverdue, NEXT, statusOf, stepOf, type FlowInput } from '../../src/modules/Flow/flow.step';

// ADR 0102: the step rules table of the version 2 specification, row by row. Pure; no database.

const manager = { id: 'm', name: 'Mina Manager' };
const leader = { id: 'l', name: 'Lina Leader' };
const assignee = { id: 'a', name: 'Arif Member' };
const sales = { id: 's', name: 'Sara Sales' };
const order = (over: Partial<FlowInput> = {}): FlowInput => ({
  kamStatus: 'WIP',
  opsStage: 'TODO',
  teamId: 't',
  assigneeId: 'a',
  checklistConfirmedAt: null,
  tasks: [],
  openIssue: false,
  people: { manager, leader, assignee, sales },
  ...over,
});
const confirmed = new Date('2026-12-01T00:00:00Z');

describe('the step of an order', () => {
  it('TEAM: no Operation team', () => {
    const f = flowOf(order({ teamId: null, assigneeId: null, people: { manager, leader: null, assignee: null, sales } }));
    expect(f).toMatchObject({ step: 'TEAM', status: 'needsTeam', stepLabel: 'Team', withPerson: manager, nextStep: 'Assign a team' });
  });
  it('MEMBER: a team, nobody assigned, stage To do', () => {
    const f = flowOf(order({ assigneeId: null, people: { manager, leader, assignee: null, sales } }));
    expect(f).toMatchObject({ step: 'MEMBER', status: 'needsMember', withPerson: leader, nextStep: 'Assign a team member' });
  });
  it.each(['IN_PROGRESS', 'WAITING_ON_SALES', 'QC_FAILED', 'REVISION'] as const)('MEMBER: stage %s with nobody on it, after a team change (ADR 0102 §18)', (opsStage) => {
    expect(flowOf(order({ opsStage, assigneeId: null, checklistConfirmedAt: confirmed, people: { manager, leader, assignee: null, sales } }))).toMatchObject({ step: 'MEMBER', status: 'needsMember', withPerson: leader });
  });
  it('CHECKLIST: assigned, stage To do, checklist not confirmed', () => {
    expect(flowOf(order())).toMatchObject({ step: 'CHECKLIST', status: 'readyToStart', stepLabel: 'Checklist', withPerson: assignee, nextStep: 'Confirm the checklist and start' });
  });
  it('WORK: To do with a confirmed checklist, and the next task with its date', () => {
    const tasks = [
      { task: 'Wireframe', dueDate: new Date('2026-12-10'), doneAt: new Date() },
      { task: 'Home page', dueDate: new Date('2026-12-18'), doneAt: null },
      { task: 'Handover', dueDate: null, doneAt: null },
    ];
    const f = flowOf(order({ checklistConfirmedAt: confirmed, tasks }));
    expect(f).toMatchObject({ step: 'WORK', status: 'inProgress', stepLabel: '33% done', progress: { done: 1, total: 3 }, withPerson: assignee, nextStep: 'Next: Home page, 18 Dec' });
  });
  it.each(['IN_PROGRESS', 'REVISION'] as const)('WORK: stage %s, also with no checklist confirmed', (opsStage) => {
    expect(flowOf(order({ opsStage }))).toMatchObject({ step: 'WORK', status: 'inProgress', withPerson: assignee });
  });
  it('WORK: every task done', () => {
    const f = flowOf(order({ opsStage: 'IN_PROGRESS', checklistConfirmedAt: confirmed, tasks: [{ task: 'A', dueDate: null, doneAt: new Date() }] }));
    expect(f).toMatchObject({ step: 'WORK', stepLabel: '100% done', nextStep: 'All tasks done, submit the delivery' });
  });
  it('WORK with no checklist rows: add the checklist first, submit once one was confirmed', () => {
    expect(flowOf(order({ opsStage: 'IN_PROGRESS' })).nextStep).toBe('Add the checklist');
    expect(flowOf(order({ opsStage: 'IN_PROGRESS', checklistConfirmedAt: confirmed })).nextStep).toBe('Submit the delivery');
  });
  it('WORK: QC failed', () => {
    expect(flowOf(order({ opsStage: 'QC_FAILED' }))).toMatchObject({ step: 'WORK', status: 'inProgress', withPerson: assignee, nextStep: 'Fix what QC sent back' });
  });
  it('WORK: Waiting on Sales is with the Sales person', () => {
    expect(flowOf(order({ opsStage: 'WAITING_ON_SALES' }))).toMatchObject({ step: 'WORK', status: 'inProgress', withPerson: sales, nextStep: 'Waiting for Sales' });
  });
  it('QC: stage QC', () => {
    expect(flowOf(order({ opsStage: 'QC' }))).toMatchObject({ step: 'QC', status: 'inQc', withPerson: leader, nextStep: 'Check the delivery' });
  });
  it('SEND: stage Delivery requested', () => {
    expect(flowOf(order({ opsStage: 'DELIVERY_REQUESTED' }))).toMatchObject({ step: 'SEND', status: 'readyToSend', withPerson: sales, nextStep: 'Send the delivery to the client' });
  });
  it('SEND: already marked as sent to the client, so it is with nobody', () => {
    expect(flowOf(order({ opsStage: 'DELIVERY_REQUESTED', sent: true }))).toMatchObject({ step: 'SEND', status: 'readyToSend', stepLabel: 'Sent to client', withPerson: null, nextStep: 'Waiting for Delivered in the KAM sheet' });
  });
  it.each([
    ['stage Delivered', { opsStage: 'DELIVERED' }],
    ['stage Done', { opsStage: 'DONE' }],
    ['KAM status Delivered', { kamStatus: 'DELIVERED', opsStage: 'IN_PROGRESS' }],
    ['KAM status Delivered with no team', { kamStatus: 'DELIVERED', teamId: null }],
  ] as const)('DELIVERED: %s', (_name, over) => {
    expect(flowOf(order(over))).toMatchObject({ step: 'DELIVERED', status: 'delivered', withPerson: null, nextStep: NEXT.delivered });
  });
  it('a Cancelled order has its own status and is nobody’s turn', () => {
    expect(flowOf(order({ kamStatus: 'CANCELLED', opsStage: 'DONE', openIssue: true }))).toMatchObject({ status: 'cancelled', withPerson: null, urgent: false });
  });

  it('an order past To do never goes back to CHECKLIST', () => {
    for (const opsStage of ['IN_PROGRESS', 'WAITING_ON_SALES', 'QC', 'QC_FAILED', 'DELIVERY_REQUESTED', 'DELIVERED', 'REVISION', 'DONE'] as const) {
      expect(stepOf(order({ opsStage, checklistConfirmedAt: null }))).not.toBe('CHECKLIST');
    }
  });
  it('one order is in exactly one status', () => {
    for (const opsStage of ['TODO', 'IN_PROGRESS', 'WAITING_ON_SALES', 'QC', 'QC_FAILED', 'DELIVERY_REQUESTED', 'DELIVERED', 'REVISION', 'DONE'] as const)
      for (const teamId of ['t', null]) for (const assigneeId of ['a', null]) for (const checklistConfirmedAt of [confirmed, null]) expect(typeof statusOf(order({ opsStage, teamId, assigneeId, checklistConfirmedAt }))).toBe('string');
  });

  it('an open issue comes first and is urgent, for the person doing the work; the own step stays', () => {
    expect(flowOf(order({ opsStage: 'QC', openIssue: true }))).toMatchObject({ step: 'QC', status: 'inQc', withPerson: assignee, nextStep: 'Start work on the issue', urgent: true, own: { withPerson: leader } });
    expect(flowOf(order({ opsStage: 'QC', openIssue: true, issueStarted: true })).nextStep).toBe('Fix the issue');
    expect(flowOf(order({ assigneeId: null, openIssue: true, people: { manager, leader, assignee: null, sales } })).withPerson).toEqual(leader);
  });

  it('due in 3 days never holds an overdue order, and a delivered order is neither', () => {
    const now = new Date('2026-12-18T06:00:00Z');
    const at = (h: number) => new Date(now.getTime() + h * 3600_000);
    const o = (deadlineAt: Date | null, opsStage: FlowInput['opsStage'] = 'IN_PROGRESS') => ({ kamStatus: 'WIP' as const, opsStage, deadlineAt });
    expect([isOverdue(o(at(-1)), now), isDueSoon(o(at(-1)), now)]).toEqual([true, false]);
    expect([isOverdue(o(at(48)), now), isDueSoon(o(at(48)), now)]).toEqual([false, true]);
    expect([isOverdue(o(at(100)), now), isDueSoon(o(at(100)), now)]).toEqual([false, false]);
    expect([isOverdue(o(at(-1), 'DONE'), now), isDueSoon(o(at(1), 'DELIVERED'), now)]).toEqual([false, false]);
    expect([isOverdue(o(null), now), isDueSoon(o(null), now)]).toEqual([false, false]);
  });
});
