import { describe, expect, it, vi } from 'vitest';
import { applyCarriedPlan, type CarriedDb } from '../../scripts/migrate-legacy/carried-apply';
import { buildCarriedPlan, mapAuditAction, mapAuditEntity, mapIssueStatus } from '../../scripts/migrate-legacy/carried-plan';
import type { CarriedLegacyData, LegacyActivity, LegacyIssue, LegacyQueue, LegacyUpdateEntry } from '../../scripts/migrate-legacy/carried-types';

const NOW = new Date('2026-11-26T12:00:00Z');
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3600_000);

const entry = (over: Partial<LegacyUpdateEntry> = {}): LegacyUpdateEntry => ({
  _id: 'e1',
  clientName: 'Client A',
  orderId: 'FO123',
  message: 'hello',
  attachments: null,
  commentFromOperation: 'ops says',
  commentFromSales: 'sales says',
  updateTo: 'DELIVERY',
  reference: null,
  profileId: 'pr1',
  teamId: 't1',
  serviceId: 's1',
  updateById: 'u1',
  updatedAt: new Date('2026-11-01T00:00:00Z'),
  tlId: null,
  tlCheckAt: null,
  doneById: null,
  sendAt: null,
  createdAt: new Date('2026-10-01T00:00:00Z'),
  ...over,
});
const issue = (over: Partial<LegacyIssue> = {}): LegacyIssue => ({
  _id: 'i1',
  clientName: 'Client B',
  orderId: 'FO9',
  specialNotes: 'Late delivery',
  orderPageUrl: 'https://x.test/order',
  inboxPageUrl: 'https://x.test/inbox',
  fileOrMeetingLink: 'https://x.test/file',
  noteForSales: 'call them',
  status: 'done',
  assignedPersons: null,
  statusChangedAt: null,
  statusChangedById: null,
  riskLevel: 'high',
  creatorId: 'u1',
  teamId: null,
  serviceId: 's1',
  profileId: 'pr1',
  createdAt: new Date('2026-10-02T00:00:00Z'),
  updatedAt: new Date('2026-10-03T00:00:00Z'),
  ...over,
});
const queue = (over: Partial<LegacyQueue> = {}): LegacyQueue => ({
  _id: 'q1',
  queueKey: 'k1',
  profileId: 'pr1',
  clientName: 'Client C',
  orderId: null,
  message: 'need link',
  status: 'REQUESTED',
  serviceId: 's1',
  requestedById: 'u1',
  assignedToId: null,
  createdAt: hoursAgo(100),
  updatedAt: hoursAgo(100),
  ...over,
});
const act = (over: Partial<LegacyActivity> = {}): LegacyActivity => ({
  _id: 'a1',
  parentId: 'e1',
  type: 'COMMENT',
  content: 'note',
  meta: null,
  actorId: 'u1',
  createdAt: new Date('2026-10-05T00:00:00Z'),
  ...over,
});

const fixture = (): CarriedLegacyData => ({
  updateEntries: [entry(), entry({ _id: 'e2', attachments: 'https://files.edgestore.dev/a/b.png', message: 'see https://files.edgestore.dev/m/c.pdf ok' })],
  updateActivities: [act(), act({ _id: 'a2', parentId: 'e2', createdAt: new Date('2026-10-06T00:00:00Z') })],
  issues: [issue(), issue({ _id: 'i2', status: 'open', assignedPersons: 'Ann, Bob', inboxPageUrl: 'https://files.edgestore.dev/i.png', specialNotes: 'Bad review' })],
  issueActivities: [act({ _id: 'ia1', parentId: 'i1', type: 'ISSUE_CREATED' })],
  queues: [
    queue({ _id: 'q1', queueKey: 'k1', status: 'REQUESTED' }),
    queue({ _id: 'q2', queueKey: 'k2', status: 'GIVEN', updatedAt: hoursAgo(72) }),
    queue({ _id: 'q3', queueKey: 'k3', status: 'GIVEN', updatedAt: hoursAgo(5) }),
  ],
  queueLinks: [
    { _id: 'l1', queueId: 'q1', title: 'A', url: 'https://a.test', createdAt: hoursAgo(90) },
    { _id: 'l2', queueId: 'q2', title: 'B', url: 'https://b.test', createdAt: hoursAgo(90) },
    { _id: 'l3', queueId: 'q3', title: 'C', url: 'https://c.test', createdAt: hoursAgo(90) },
  ],
  complaints: [
    {
      _id: 'c1',
      uniqueId: 'CMP-1',
      subject: 'S',
      priority: 'HIGH',
      status: 'OPEN',
      message: 'm',
      supportingDocs: ['https://files.edgestore.dev/doc.pdf', 'https://other.test/x.pdf'],
      creatorId: 'u1',
      resolvedById: null,
      resolvedAt: null,
      createdAt: new Date('2026-10-10T00:00:00Z'),
      updatedAt: new Date('2026-10-10T00:00:00Z'),
    },
  ],
  complaintManagers: [{ _id: 'm1', userId: 'u1', createdAt: new Date('2026-10-01T00:00:00Z') }],
  audits: [
    { _id: 'x1', entity: 'updateSheet', entityId: 'e1', action: 'CREATE', actorId: 'u1', changes: { a: 1 }, meta: null, createdAt: new Date('2026-10-01T01:00:00Z') },
    { _id: 'x2', entity: 'issueSheet', entityId: 'i1', action: 'STATUS_CHANGE', actorId: 'u1', changes: null, meta: { k: 1 }, createdAt: new Date('2026-10-02T01:00:00Z') },
    { _id: 'x3', entity: 'project', entityId: 'p1', action: 'CREATE', actorId: 'u1', changes: null, meta: null, createdAt: new Date('2026-10-03T01:00:00Z') },
    { _id: 'x4', entity: 'updateSheet', entityId: 'e1', action: 'DELIVERY_SENT', actorId: 'u1', changes: null, meta: { z: 2 }, createdAt: new Date('2026-10-04T01:00:00Z') },
    { _id: 'x5', entity: 'updateSheet', entityId: 'e2', action: 'COMMENT_ADDED', actorId: null, changes: null, meta: null, createdAt: new Date('2026-10-04T02:00:00Z') },
  ],
});

describe('buildCarriedPlan rules', () => {
  const plan = buildCarriedPlan(fixture(), NOW);

  it('renames Update Sheet fields', () => {
    const e = plan.updateEntries.find((x) => x.legacyId === 'e1')!;
    expect(e.orderNumber).toBe('FO123');
    expect(e.opsComment).toBe('ops says');
    expect(e.salesComment).toBe('sales says');
    expect(e.createdBy).toBe('u1');
    expect(e.editedAt).toEqual(new Date('2026-11-01T00:00:00Z'));
    expect(e).not.toHaveProperty('orderId');
    expect(e).not.toHaveProperty('updateById');
  });

  it('upper-cases issue status, maps done to RESOLVED, and does not link a project', () => {
    expect(mapIssueStatus('done')).toBe('RESOLVED');
    expect(mapIssueStatus('open')).toBe('OPEN');
    expect(mapIssueStatus('weird')).toBeNull();
    const i1 = plan.issues.find((x) => x.legacyId === 'i1')!;
    expect(i1.status).toBe('RESOLVED');
    expect(i1.riskLevel).toBe('HIGH');
    expect(plan.issues.find((x) => x.legacyId === 'i2')!.status).toBe('OPEN');
    expect(plan.issues.every((i) => !('projectId' in i))).toBe(true);
  });

  it('maps issue fields and folds assignedPersons into the summary', () => {
    const i1 = plan.issues.find((x) => x.legacyId === 'i1')!;
    expect(i1).toMatchObject({ summary: 'Late delivery', pmAction: 'call them', screenshotUrl: 'https://x.test/inbox', instructionUrl: 'https://x.test/order', documentUrl: 'https://x.test/file' });
    const i2 = plan.issues.find((x) => x.legacyId === 'i2')!;
    expect(i2.summary).toBe('Bad review\nAssigned: Ann, Bob');
  });

  it('skips GIVEN queues older than 48h, keeps REQUESTED and fresh GIVEN, and drops links of skipped queues', () => {
    expect(plan.queues.map((q) => q.queueKey).sort()).toEqual(['k1', 'k3']);
    expect(plan.queueLinks.map((l) => l.queueKey).sort()).toEqual(['k1', 'k3']);
    expect(plan.warnings.join()).toContain('older than 48 hours');
  });

  it('maps audit entities and actions, drops project rows', () => {
    expect(mapAuditEntity('updateSheet')).toBe('UPDATE_SHEET');
    expect(mapAuditEntity('issueSheet')).toBe('ISSUE');
    expect(mapAuditEntity('project')).toBeNull();
    expect(mapAuditAction('UPDATE_SENT')).toEqual({ action: 'UPDATE', legacy: 'UPDATE_SENT' });
    expect(plan.audits).toHaveLength(4);
    expect(plan.audits.some((a) => a.targetLegacyId === 'p1')).toBe(false);
    expect(plan.warnings.join()).toContain('old projects');
  });

  it('turns DELIVERY_SENT, UPDATE_SENT and COMMENT_ADDED into UPDATE with meta.legacyAction', () => {
    const sent = plan.audits.find((a) => a.createdAt.toISOString() === '2026-10-04T01:00:00.000Z')!;
    expect(sent.action).toBe('UPDATE');
    expect(sent.meta).toEqual({ z: 2, legacyAction: 'DELIVERY_SENT' });
    const added = plan.audits.find((a) => a.createdAt.toISOString() === '2026-10-04T02:00:00.000Z')!;
    expect(added.action).toBe('UPDATE');
    expect(added.meta).toEqual({ legacyAction: 'COMMENT_ADDED' });
    expect(plan.audits.find((a) => a.action === 'CREATE')!.meta).toBeNull();
  });

  it('does not read or plan stations, sessions or old projects', () => {
    const keys = Object.keys(plan);
    expect(keys.join()).not.toMatch(/station|session|project/i);
    expect(JSON.stringify(plan)).not.toMatch(/station|session/i);
  });

  it('lists EdgeStore URLs from attachments, message, issue urls and complaint docs', () => {
    const urls = plan.edgeStore.map((h) => `${h.table}:${h.field}:${h.url}`);
    expect(urls).toContain('update_sheet_entries:attachments:https://files.edgestore.dev/a/b.png');
    expect(urls).toContain('update_sheet_entries:message:https://files.edgestore.dev/m/c.pdf');
    expect(urls).toContain('issue_entries:inboxPageUrl:https://files.edgestore.dev/i.png');
    expect(urls).toContain('complaints:supportingDocs:https://files.edgestore.dev/doc.pdf');
    expect(plan.edgeStore).toHaveLength(4);
  });
});

// ── An in-memory database with the few calls the writer uses ──
const memoryDb = () => {
  type Row = Record<string, any>;
  const names = ['user', 'orgUnit', 'profile', 'updateSheetEntry', 'updateActivity', 'issueEntry', 'issueActivity', 'queue', 'queueLink', 'complaint', 'complaintManager', 'auditLog'];
  const t: Record<string, Row[]> = Object.fromEntries(names.map((n) => [n, []]));
  let n = 0;
  const delegate = (name: string) => ({
    findMany: async ({ where }: Row = {}) => t[name].filter((r) => !where?.legacyId || r.legacyId != null).map((r) => ({ ...r })),
    create: async ({ data }: Row) => {
      const row = { id: `id-${++n}`, legacyId: null, ...data };
      t[name].push(row);
      return row;
    },
    createMany: async ({ data }: Row) => {
      for (const d of data) t[name].push({ id: `id-${++n}`, legacyId: null, ...d });
    },
  });
  const db: any = Object.fromEntries(names.map((k) => [k, delegate(k)]));
  db.$transaction = async (fn: (tx: any) => Promise<unknown>) => {
    const snap = JSON.stringify(t);
    try {
      return await fn(db);
    } catch (e) {
      Object.assign(t, JSON.parse(snap));
      throw e;
    }
  };
  // People, units and profiles as part 1 would have left them.
  t.user.push({ id: 'U1', legacyId: 'u1' });
  t.orgUnit.push({ id: 'T1', legacyId: 't1' }, { id: 'S1', legacyId: 's1' });
  t.profile.push({ id: 'P1', legacyId: 'pr1', name: 'app_one' });
  return { db: db as CarriedDb, t };
};

const sizes = (t: Record<string, unknown[]>) => Object.fromEntries(Object.entries(t).map(([k, v]) => [k, v.length]));

describe('applyCarriedPlan', () => {
  const plan = buildCarriedPlan(fixture(), NOW);

  it('a dry run writes nothing and counts what it would create', async () => {
    const { db, t } = memoryDb();
    const before = sizes(t);
    const { counts } = await applyCarriedPlan(db, plan, false);
    expect(sizes(t)).toEqual(before);
    expect(counts.updateEntries).toEqual({ planned: 2, created: 2, existing: 0, skipped: 0 });
    expect(counts.issues.created).toBe(2);
    expect(counts.queues.created).toBe(2);
    expect(counts.queueLinks.created).toBe(2);
  });

  it('apply creates the rows with new field names and kept old ids', async () => {
    const { db, t } = memoryDb();
    const { counts } = await applyCarriedPlan(db, plan, true);
    expect(t.updateSheetEntry).toHaveLength(2);
    expect(t.updateSheetEntry[0]).toMatchObject({ legacyId: 'e1', orderNumber: 'FO123', opsComment: 'ops says', createdById: 'U1', profileId: 'P1' });
    expect(t.updateActivity).toHaveLength(2);
    expect(t.issueEntry.find((r) => r.legacyId === 'i1')).toMatchObject({ status: 'RESOLVED', projectId: null, profileName: 'app_one' });
    expect(t.issueActivity).toHaveLength(1);
    expect(t.queue.map((q) => q.queueKey).sort()).toEqual(['k1', 'k3']);
    expect(t.queueLink).toHaveLength(2);
    expect(t.complaint).toHaveLength(1);
    expect(t.complaintManager).toHaveLength(1);
    expect(t.auditLog).toHaveLength(4);
    expect(counts.auditLogs.created).toBe(4);
  });

  it('a second apply creates 0 rows in every table', async () => {
    const { db, t } = memoryDb();
    await applyCarriedPlan(db, plan, true);
    const before = sizes(t);
    const again = await applyCarriedPlan(db, plan, true);
    expect(sizes(t)).toEqual(before);
    for (const [name, c] of Object.entries(again.counts)) {
      expect(c.created, name).toBe(0);
      expect(c.existing, name).toBe(c.planned);
    }
  });

  it('stops with the migrate:people message when no migrated user exists, and writes nothing', async () => {
    const { db, t } = memoryDb();
    t.user.length = 0;
    await expect(applyCarriedPlan(db, plan, true)).rejects.toThrow('migrate:people');
    expect(t.updateSheetEntry).toHaveLength(0);
  });

  it('counts rows whose person was not migrated as skipped instead of crashing', async () => {
    const { db, t } = memoryDb();
    t.user.push({ id: 'U2', legacyId: 'u2' });
    const data = fixture();
    data.updateEntries.push(entry({ _id: 'e3', updateById: 'ghost' }));
    data.complaints[0].creatorId = 'ghost';
    data.queues[0].requestedById = 'ghost';
    const { counts } = await applyCarriedPlan(db, buildCarriedPlan(data, NOW), true);
    expect(counts.updateEntries.skipped).toBe(1);
    expect(counts.updateEntries.created).toBe(2);
    expect(counts.complaints.skipped).toBe(1);
    expect(counts.queues.skipped).toBe(1);
    expect(t.updateSheetEntry.some((r) => r.legacyId === 'e3')).toBe(false);
  });

  it('rolls back everything when one write fails part way', async () => {
    const { db, t } = memoryDb();
    (db as any).complaint.create = vi.fn(async () => {
      throw new Error('boom');
    });
    await expect(applyCarriedPlan(db, plan, true)).rejects.toThrow('boom');
    expect(t.updateSheetEntry).toHaveLength(0);
    expect(t.issueEntry).toHaveLength(0);
  });
});
