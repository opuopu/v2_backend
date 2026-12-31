import { describe, expect, it } from 'vitest';
import { effectiveDcAccess } from '../../src/modules/DirectClient/dc.access';
import { dcRoles } from '../../src/modules/DirectClient/dc.roles';
import { dcBadge, dcClientView, dcSearchWhere, type DcClientInput, dcSafeBody } from '../../src/modules/DirectClient/dc.view';
import { actor, tree } from './fixtures';

const now = new Date('2026-12-29T12:00:00Z');
const client: DcClientInput = {
  id: 'c1',
  name: 'Hannah Whitfield',
  whatsappNumber: '+14155552201',
  countryCode: 'US',
  projectName: 'Bakery website refresh',
  opsManagerId: 'om',
  teamId: 'crafters',
  salesTeamId: 'falcon',
  createdById: 'sl',
  status: 'ACTIVE',
  reachability: 'VERIFIED',
  optedOut: false,
  lastClientMessageAt: new Date('2026-12-29T10:00:00Z'),
  lastMessageAt: new Date('2026-12-29T10:00:00Z'),
  createdAt: new Date('2026-12-20T08:00:00Z'),
  opsManager: { id: 'om', fullName: 'Opu Rahman' },
  team: { id: 'crafters', name: 'Code Crafters' },
  salesTeam: { id: 'falcon', name: 'Falcon' },
  createdBy: { id: 'sl', fullName: 'Nadia Karim', team: 'Falcon' },
  viewerIsMember: true,
};

const viewer = (...args: Parameters<typeof actor>) => {
  const roles = dcRoles(actor(...args), tree);
  return { roles, access: effectiveDcAccess(roles, null) };
};

describe('ADR 0140 §5: dcClientView hides name and number', () => {
  it.each([
    ['Super Admin', viewer('sa', [], 'SUPER_ADMIN')],
    ['Ops Manager', viewer('om', [['web', 'HEAD']])],
    ['Sales Leader', viewer('sl', [['falcon', 'HEAD']])],
  ])('%s sees them', (_label, v) => {
    const row = dcClientView(v, client, { now });
    expect(row).toMatchObject({ name: 'Hannah Whitfield', whatsappNumber: '+14155552201', maskedNumber: '+1 415 •••• 2201', clientLabel: 'Hannah Whitfield' });
  });

  it.each([
    ['Team Leader', viewer('tl', [['crafters', 'HEAD']])],
    ['Ops member', viewer('m', [['crafters', 'MEMBER']])],
    ['Sales member', viewer('s', [['falcon', 'MEMBER']])],
    ['BDT', viewer('b', [['bdt', 'MEMBER']])],
    ['Viewer', viewer('v', [], 'VIEWER')],
  ])('%s never gets them, in the row or the detail', (_label, v) => {
    const detail = dcClientView(v, client, { detail: true, now });
    expect(detail).toMatchObject({ name: null, whatsappNumber: null, maskedNumber: null, clientLabel: 'Client', countryCode: null, projectName: 'Bakery website refresh' });
    const text = JSON.stringify(detail);
    expect(text).not.toContain('Hannah');
    expect(text).not.toContain('4155552201');
    expect(text).not.toContain('2201');
  });

  it('search for hidden roles matches the project name only', () => {
    expect(dcSearchWhere(viewer('m', [['crafters', 'MEMBER']]).roles, 'Hannah')).toEqual({ projectName: { contains: 'Hannah', mode: 'insensitive' } });
    expect(JSON.stringify(dcSearchWhere(viewer('sl', [['falcon', 'HEAD']]).roles, '415 555'))).toContain('whatsappNumber');
  });

  it('gives refs, window and detail fields', () => {
    const d = dcClientView(viewer('sa', [], 'SUPER_ADMIN'), client, { detail: true, now });
    expect(d).toMatchObject({
      opsManager: { id: 'om', name: 'Opu Rahman' },
      team: { id: 'crafters', name: 'Code Crafters' },
      salesTeam: { id: 'falcon', name: 'Falcon' },
      windowClosesAt: '2026-12-30T10:00:00.000Z',
      badge: 'ACTIVE',
      createdBy: { id: 'sl', name: 'Nadia Karim', team: 'Falcon' },
      can: { editFields: true, archive: true, people: true, chat: true },
    });
  });

  it('can: only the Super Admin archives; Team Leader opens the panel of their team; a Viewer changes nothing', () => {
    expect(dcClientView(viewer('sl', [['falcon', 'HEAD']]), client, { detail: true, now }).can).toEqual({ editFields: true, archive: false, people: true, chat: true });
    expect(dcClientView(viewer('tl', [['crafters', 'HEAD']]), client, { detail: true, now }).can).toEqual({ editFields: false, archive: false, people: true, chat: true });
    expect(dcClientView(viewer('m', [['crafters', 'MEMBER']]), { ...client, viewerIsMember: false }, { detail: true, now }).can).toEqual({ editFields: false, archive: false, people: false, chat: false });
    expect(dcClientView(viewer('v', [], 'VIEWER'), client, { detail: true, now }).can.people).toBe(false);
  });
});

describe('badge priority', () => {
  it.each([
    [{ status: 'ARCHIVED', optedOut: true }, 'ARCHIVED'],
    [{ optedOut: true, reachability: 'UNREACHABLE' }, 'OPTED_OUT'],
    [{ reachability: 'UNREACHABLE', status: 'UNASSIGNED' }, 'NOT_REACHABLE'],
    [{ status: 'UNASSIGNED', opsManagerId: null }, 'UNASSIGNED'],
    [{ opsManagerId: null, teamId: null }, 'NEEDS_OPS_MANAGER'],
    [{ teamId: null }, 'NEEDS_TEAM'],
    [{ lastClientMessageAt: new Date('2026-12-28T11:59:59Z') }, 'WINDOW_CLOSED'],
    [{ lastClientMessageAt: null }, 'WINDOW_CLOSED'],
    [{}, 'ACTIVE'],
  ] as const)('%j → %s', (patch, badge) => {
    expect(dcBadge({ ...client, ...patch } as DcClientInput, now)).toBe(badge);
  });
});

describe('dcSafeBody', () => {
  const hidden = { maySeeNames: false };
  it('hides the client name in our template messages from hidden roles', () => {
    expect(dcSafeBody(hidden, 'TEMPLATE', 'Hello Nusrat Karim, about your project. Thanks Nusrat.', 'Nusrat Karim')).toBe('Hello Client, about your project. Thanks Client.');
    expect(dcSafeBody(hidden, 'TEMPLATE', 'Annual plan for Ann', 'Ann')).toBe('Annual plan for Client');
  });
  it('leaves the body for people who see names, and typed messages', () => {
    expect(dcSafeBody({ maySeeNames: true }, 'TEMPLATE', 'Hello Nusrat', 'Nusrat')).toBe('Hello Nusrat');
    expect(dcSafeBody(hidden, 'TEXT', 'Hello Nusrat', 'Nusrat')).toBe('Hello Nusrat');
  });
  it('also hides the name filled in at send time (templateVars), after the client was renamed', () => {
    const vars = { name: 'Nusrat Karim', project: 'Website redesign', '1': 'Thursday' };
    expect(dcSafeBody(hidden, 'TEMPLATE', 'Hello Nusrat Karim, about Website redesign on Thursday. Thanks Nusrat.', 'Nusrat Jahan Rupa', vars)).toBe(
      'Hello Client, about Website redesign on Thursday. Thanks Client.',
    );
    expect(dcSafeBody(hidden, 'TEMPLATE', 'Dear Rahim', 'Karim Traders', { client_name: 'Rahim' })).toBe('Dear Client');
    expect(dcSafeBody({ maySeeNames: true }, 'TEMPLATE', 'Dear Rahim', 'Karim Traders', { client_name: 'Rahim' })).toBe('Dear Rahim');
    expect(dcSafeBody(hidden, 'TEMPLATE', 'Dear Rahim', 'Karim Traders', null)).toBe('Dear Rahim');
  });
});
