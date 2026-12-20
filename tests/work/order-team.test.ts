import { describe, expect, it, vi } from 'vitest';
import { betterLink } from '../../src/lib/webUrl';
import { orderTeamId } from '../../src/modules/Work/work.orderTeam';
import { newOrderTeamId } from '../../src/modules/Work/work.assign';
import { opsTeamOf } from '../../src/modules/Ticket/ticket.owner';

vi.mock('../../src/lib/prisma', () => ({ prisma: {} }));

const project = { teamId: 'meta' };

describe('the team of an order', () => {
  it('is its own, else the project’s, and none when Delivered By names an unknown team', () => {
    expect(orderTeamId({ deliveredByTeamId: 'google', deliveredBy: 'x', project })).toBe('google');
    expect(orderTeamId({ deliveredByTeamId: null, deliveredBy: null, project })).toBe('meta');
    expect(orderTeamId({ deliveredByTeamId: null, deliveredBy: 'Team Google Ads | Joynul', project })).toBeNull();
  });

  it('an action on the order agrees, while a thread or an issue keeps the project’s team', () => {
    expect(opsTeamOf({ order: { deliveredByTeamId: null, deliveredBy: 'Unknown' }, project })).toBeNull();
    expect(opsTeamOf({ order: { deliveredByTeamId: null }, project })).toBe('meta');
  });

  it('a new order takes the profile’s default team only when Delivered By is blank', async () => {
    const db = { profile: { findUnique: async () => ({ defaultOpsTeamId: 'default' }) } } as never;
    expect(await newOrderTeamId(db, 'p', null, null)).toBe('default');
    expect(await newOrderTeamId(db, 'p', null, 'Unknown team')).toBeNull();
    expect(await newOrderTeamId(db, 'p', 'google', 'Team Google Ads')).toBe('google');
  });
});

describe('the stored instruction sheet', () => {
  it('gives way to a real address only when it is empty or words', () => {
    expect(betterLink(null, 'Tip')).toBe(true);
    expect(betterLink('file name', 'https://a.test/x')).toBe(true);
    expect(betterLink('https://a.test/x', 'https://b.test/y')).toBe(false);
    expect(betterLink('Tip', 'No need')).toBe(false);
    expect(betterLink('Tip', null)).toBe(false);
  });
});
