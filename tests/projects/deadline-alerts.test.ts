import { beforeEach, describe, expect, it, vi } from 'vitest';

const { db, fake, notify } = vi.hoisted(() => {
  type Row = Record<string, any>;
  const db = {
    projects: [] as Row[],
    members: [] as Row[],
    sent: [] as Row[],
  };
  const notify = vi.fn(async (_tx: unknown, to: string[], type: string, payload: Row) => {
    to.forEach((recipientId) => db.sent.push({ recipientId, type, payload }));
    return { publish: async () => undefined };
  });
  const fake: Row = {
    $transaction: async (fn: (tx: Row) => unknown) => fn(fake),
    project: {
      // The service asks for projects due within 24 hours; the fake applies that window and the status filter.
      findMany: async ({ where }: Row) =>
        db.projects.filter(
          (p) =>
            !where.status.notIn.includes(p.status) &&
            p.notInSheetAt === null &&
            p.deadlineAt > where.deadlineAt.gt &&
            p.deadlineAt <= where.deadlineAt.lte,
        ),
    },
    membership: {
      findMany: async ({ where }: Row) =>
        db.members.filter((m) => where.unitId.in.includes(m.unitId) && where.position.in.includes(m.position)),
    },
    notification: { findMany: async () => db.sent },
  };
  return { db, fake, notify };
});

vi.mock('../../src/lib/prisma', () => ({ prisma: fake }));
vi.mock('../../src/modules/Notification/notification.service', () => ({ notify }));

import { sendDeadlineAlerts } from '../../src/modules/Project/project.alerts';

const HOUR = 60 * 60 * 1000;
const NOW = new Date('2026-11-26T10:00:00.000Z');
const at = (hours: number) => new Date(NOW.getTime() + hours * HOUR);
const project = (id: string, hoursLeft: number, extra = {}) => ({
  id,
  orderNumber: `ORD-${id}`,
  teamId: 'team-1',
  status: 'WIP',
  notInSheetAt: null,
  deadlineAt: at(hoursLeft),
  assignees: [{ userId: 'dev-1' }],
  extraTeams: [],
  ...extra,
});
const typesFor = (userId: string) => db.sent.filter((s) => s.recipientId === userId).map((s) => s.type);

beforeEach(() => {
  notify.mockClear();
  db.sent = [];
  db.projects = [];
  db.members = [
    { userId: 'lead-1', unitId: 'team-1', position: 'HEAD' },
    { userId: 'co-1', unitId: 'team-1', position: 'DEPUTY' },
  ];
});

describe('deadline alerts (KAM-25)', () => {
  it('sends the 24 hour alert to the assignees, the Leader and the Co-leader', async () => {
    db.projects = [project('1', 20)];
    await sendDeadlineAlerts(NOW);
    for (const who of ['dev-1', 'lead-1', 'co-1']) expect(typesFor(who)).toEqual(['DEADLINE_24H']);
    expect(db.sent[0].payload).toMatchObject({ projectId: '1', orderNumber: 'ORD-1' });
  });

  it('sends the 2 hour alert when the deadline is that close, and not the 24 hour one as well', async () => {
    db.projects = [project('1', 1.5)];
    await sendDeadlineAlerts(NOW);
    expect(typesFor('dev-1')).toEqual(['DEADLINE_2H']);
  });

  it('sends each alert once, even when the job runs again', async () => {
    db.projects = [project('1', 20)];
    await sendDeadlineAlerts(NOW);
    expect(await sendDeadlineAlerts(new Date(NOW.getTime() + 10 * 60 * 1000))).toBe(0);
    expect(typesFor('dev-1')).toEqual(['DEADLINE_24H']);
  });

  it('sends the 2 hour alert later for a project that already had the 24 hour one', async () => {
    db.projects = [project('1', 20)];
    await sendDeadlineAlerts(NOW);
    await sendDeadlineAlerts(at(18.5));
    expect(typesFor('dev-1')).toEqual(['DEADLINE_24H', 'DEADLINE_2H']);
  });

  it('alerts again when the deadline moves to a new time', async () => {
    db.projects = [project('1', 20)];
    await sendDeadlineAlerts(NOW);
    db.projects[0].deadlineAt = at(22);
    await sendDeadlineAlerts(NOW);
    expect(typesFor('dev-1')).toEqual(['DEADLINE_24H', 'DEADLINE_24H']);
  });

  it('sends nothing for delivered, cancelled, dropped, far, past or deadline-less projects', async () => {
    db.projects = [
      project('1', 5, { status: 'DELIVERED' }),
      project('2', 5, { status: 'CANCELLED' }),
      project('3', 5, { notInSheetAt: NOW }),
      project('4', 40),
      project('5', -3),
      project('6', 5, { deadlineAt: null }),
    ].filter((p) => p.deadlineAt !== null);
    expect(await sendDeadlineAlerts(NOW)).toBe(0);
    expect(db.sent).toHaveLength(0);
  });

  it('does not alert people who are not assigned or leading the team', async () => {
    db.projects = [project('1', 20)];
    db.members.push({ userId: 'other-team-lead', unitId: 'team-2', position: 'HEAD' });
    db.members.push({ userId: 'dev-2', unitId: 'team-1', position: 'MEMBER' });
    await sendDeadlineAlerts(NOW);
    expect(typesFor('other-team-lead')).toEqual([]);
    expect(typesFor('dev-2')).toEqual([]);
  });

  it('ADR 0142: also tells the Leader and Co-leader of each extra team of the project', async () => {
    db.members.push({ userId: 'extra-lead', unitId: 'team-2', position: 'HEAD' }, { userId: 'extra-co', unitId: 'team-2', position: 'DEPUTY' }, { userId: 'extra-dev', unitId: 'team-2', position: 'MEMBER' });
    db.projects = [project('1', 20, { extraTeams: [{ teamId: 'team-2' }] })];
    await sendDeadlineAlerts(NOW);
    for (const who of ['dev-1', 'lead-1', 'co-1', 'extra-lead', 'extra-co']) expect(typesFor(who)).toEqual(['DEADLINE_24H']);
    expect(typesFor('extra-dev')).toEqual([]);
  });

  it('ADR 0142: an extra team counts only while the project has a main team', async () => {
    db.members.push({ userId: 'extra-lead', unitId: 'team-2', position: 'HEAD' });
    db.projects = [project('1', 20, { teamId: null, extraTeams: [{ teamId: 'team-2' }] })];
    await sendDeadlineAlerts(NOW);
    expect(typesFor('extra-lead')).toEqual([]);
    expect(typesFor('dev-1')).toEqual(['DEADLINE_24H']);
  });

  it('one failing project does not drop the alerts of the others (one transaction per project)', async () => {
    db.projects = [project('1', 20), project('2', 20)];
    notify.mockImplementationOnce(async () => {
      throw new Error('Transaction timeout');
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const created = await sendDeadlineAlerts(NOW);
    errors.mockRestore();
    expect(db.sent.length).toBeGreaterThan(0);
    expect(db.sent.every((s) => s.payload.projectId === '2')).toBe(true);
    expect(created).toBe(db.sent.length);
  });
});
