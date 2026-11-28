import { beforeEach, describe, expect, it, vi } from 'vitest';

const { db, fake, notify } = vi.hoisted(() => {
  type Row = Record<string, any>;
  const db = {
    issues: [] as Row[],
    projects: [] as Row[],
    members: [] as Row[],
    activities: [] as Row[],
    audits: [] as Row[],
    sent: [] as Row[],
  };
  const notify = vi.fn(async (_tx: unknown, to: string[], type: string, payload: Row) => {
    db.sent.push({ to: [...to].sort(), type, payload });
    return { publish: async () => undefined };
  });
  const fake: Row = {
    $transaction: async (fn: (tx: Row) => unknown) => fn(fake),
    issueEntry: {
      findMany: async ({ where }: Row) => db.issues.filter((i) => i.projectId === where.projectId),
      updateMany: async ({ where, data }: Row) => {
        const i = db.issues.find((x) => x.id === where.id && x.projectId === where.projectId);
        if (!i) return { count: 0 };
        for (const [k, v] of Object.entries(data)) {
          if (k === 'version') i.version += (v as Row).increment;
          else i[k] = v;
        }
        return { count: 1 };
      },
    },
    project: {
      findMany: async ({ where }: Row) => db.projects.filter((p) => where.orderNumber.in.includes(p.orderNumber)),
    },
    membership: {
      findMany: async ({ where }: Row) =>
        db.members.filter((m) =>
          (where.OR as Row[]).some(
            (c) => c.unitId === m.unitId && (c.position === undefined || (typeof c.position === 'string' ? c.position === m.position : c.position.in.includes(m.position))),
          ),
        ),
    },
    issueActivity: {
      create: async ({ data }: Row) => {
        db.activities.push(data);
      },
    },
    auditLog: {
      create: async ({ data }: Row) => {
        db.audits.push(data);
        return { id: 1 };
      },
    },
  };
  return { db, fake, notify };
});

vi.mock('../../src/lib/prisma', () => ({ prisma: fake }));
vi.mock('../../src/modules/Notification/notification.service', () => ({ notify }));

import { linkIssues } from '../../src/modules/Issue/issue.link';

const issue = (id: string, orderNumber: string, extra = {}) => ({
  id,
  orderNumber,
  projectId: null as string | null,
  createdById: 'author',
  version: 0,
  teamId: null,
  serviceLineId: 'sl-picked',
  ...extra,
});

beforeEach(() => {
  notify.mockClear();
  db.activities = [];
  db.audits = [];
  db.sent = [];
  db.issues = [issue('i1', 'ORD-1'), issue('i2', 'GHOST')];
  db.projects = [
    {
      id: 'p1',
      orderNumber: 'ORD-1',
      teamId: 'team-1',
      serviceLineId: 'sl-1',
      valueCents: 9000n,
      deadlineAt: new Date('2026-12-01T00:00:00Z'),
      serviceLine: { name: 'FSD' },
      assignees: [{ userId: 'dev-1' }],
    },
  ];
  db.members = [
    { userId: 'mgr-1', unitId: 'sl-1', position: 'HEAD' },
    { userId: 'lead-1', unitId: 'team-1', position: 'HEAD' },
    { userId: 'co-1', unitId: 'team-1', position: 'DEPUTY' },
    { userId: 'dev-2', unitId: 'team-1', position: 'MEMBER' },
  ];
});

describe('linking issues when the project arrives (ISS-03)', () => {
  it('attaches a waiting issue to its project and refreshes the columns that follow the project', async () => {
    expect(await linkIssues()).toBe(1);
    expect(db.issues[0]).toMatchObject({
      projectId: 'p1',
      sbu: 'FSD',
      teamId: 'team-1',
      serviceLineId: 'sl-1',
      valueCents: 9000n,
      version: 1,
    });
  });

  it('leaves an issue alone when its Order ID is still not in the sheet', async () => {
    await linkIssues();
    expect(db.issues[1]).toMatchObject({ projectId: null, serviceLineId: 'sl-picked', version: 0 });
  });

  it('tells the Manager, Leader, Co-leader and assignees once, and writes an automatic history entry and audit row', async () => {
    await linkIssues();
    expect(db.sent).toHaveLength(1);
    expect(db.sent[0].type).toBe('ISSUE_LINKED');
    expect(db.sent[0].to).toEqual(['co-1', 'dev-1', 'dev-2', 'lead-1', 'mgr-1']); // the whole team (ADR 0019)
    expect(db.activities).toMatchObject([{ type: 'ISSUE_UPDATED', meta: { automatic: true, linkedProjectId: 'p1' } }]);
    expect(db.audits).toMatchObject([{ entity: 'ISSUE', action: 'UPDATE', actorId: null }]);
  });

  it('changes nothing and tells nobody when it runs again', async () => {
    await linkIssues();
    notify.mockClear();
    expect(await linkIssues()).toBe(0);
    expect(notify).not.toHaveBeenCalled();
    expect(db.issues[0].version).toBe(1);
  });

  it('does nothing when no issue is waiting', async () => {
    db.issues = [];
    expect(await linkIssues()).toBe(0);
  });
});
