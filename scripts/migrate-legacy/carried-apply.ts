import type { CarriedPlan, PlannedActivity } from './carried-types';

// The few Prisma calls the writer uses, so tests can pass a fake and the CLI passes the real client.
type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Delegate = {
  findMany(args: Row): Promise<Row[]>;
  create(args: Row): Promise<Row>;
  createMany(args: Row): Promise<unknown>;
};
export interface CarriedDb {
  user: Delegate;
  orgUnit: Delegate;
  profile: Delegate;
  updateSheetEntry: Delegate;
  updateActivity: Delegate;
  issueEntry: Delegate;
  issueActivity: Delegate;
  queue: Delegate;
  queueLink: Delegate;
  complaint: Delegate;
  complaintManager: Delegate;
  auditLog: Delegate;
  $transaction<T>(fn: (tx: CarriedDb) => Promise<T>, options?: { timeout?: number; maxWait?: number }): Promise<T>;
}

export type TableCount = { planned: number; created: number; existing: number; skipped: number };
export type CarriedCounts = Record<
  | 'updateEntries'
  | 'updateActivities'
  | 'issues'
  | 'issueActivities'
  | 'queues'
  | 'queueLinks'
  | 'complaints'
  | 'complaintManagers'
  | 'auditLogs',
  TableCount
>;
export type CarriedResult = { counts: CarriedCounts; notes: string[] };

const DRY = 'dry:';
const CHUNK = 1000;
const withLegacy = { where: { legacyId: { not: null } } };

const chunks = <T>(rows: T[]): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < rows.length; i += CHUNK) out.push(rows.slice(i, i + CHUNK));
  return out;
};

/**
 * Writes the part-2 plan. Parents are looked up first (by old id, queue key, complaint number), so
 * a second run finds them and creates nothing. Children (activities, links) are only written for
 * a parent this run created. With `apply` false nothing is written.
 */
export const applyCarriedPlan = async (db: CarriedDb, plan: CarriedPlan, apply: boolean): Promise<CarriedResult> => {
  const empty = (planned: number): TableCount => ({ planned, created: 0, existing: 0, skipped: 0 });
  const counts: CarriedCounts = {
    updateEntries: empty(plan.updateEntries.length),
    updateActivities: empty(plan.updateActivities.length),
    issues: empty(plan.issues.length),
    issueActivities: empty(plan.issueActivities.length),
    queues: empty(plan.queues.length),
    queueLinks: empty(plan.queueLinks.length),
    complaints: empty(plan.complaints.length),
    complaintManagers: empty(plan.complaintManagerUsers.length),
    auditLogs: empty(plan.audits.length),
  };
  const notes: string[] = [];

  const run = async (tx: CarriedDb) => {
    // People, units and profiles come from part 1, matched by old id.
    const users = new Map<string, string>();
    for (const u of await tx.user.findMany({ ...withLegacy, select: { id: true, legacyId: true } })) users.set(u.legacyId, u.id);
    const units = new Map<string, string>();
    for (const u of await tx.orgUnit.findMany({ ...withLegacy, select: { id: true, legacyId: true } })) units.set(u.legacyId, u.id);
    const profiles = new Map<string, { id: string; name: string }>();
    for (const p of await tx.profile.findMany({ ...withLegacy, select: { id: true, legacyId: true, name: true } })) {
      profiles.set(p.legacyId, { id: p.id, name: p.name });
    }
    const anyWork = plan.updateEntries.length + plan.issues.length + plan.queues.length + plan.complaints.length > 0;
    if (anyWork && users.size === 0) throw new Error('No migrated users found. Run "npm run migrate:people -- --apply" first.');

    let missingOptional = 0;
    const opt = (map: Map<string, string>, legacy: string | null): string | null => {
      if (!legacy) return null;
      const found = map.get(legacy);
      if (!found) missingOptional += 1;
      return found ?? null;
    };

    const skip = (c: TableCount, why: string, n = 1) => {
      c.skipped += n;
      notes.push(`${n} row(s) skipped: ${why}`);
    };

    // Children are written in time order so the rising ids keep history in order.
    const writeActivities = async (
      rows: PlannedActivity[],
      c: TableCount,
      newParents: Map<string, string>,
      known: Set<string>,
      delegate: Delegate,
      parentColumn: 'entryId' | 'issueId',
      noteColumn: 'content' | 'note',
      label: string,
    ) => {
      const out: Row[] = [];
      for (const a of rows) {
        if (!newParents.has(a.parentLegacyId)) {
          if (known.has(a.parentLegacyId)) c.existing += 1;
          else c.skipped += 1;
          continue;
        }
        const actor = users.get(a.actor);
        if (!actor) {
          skip(c, `${label} activity by a person that was not migrated`);
          continue;
        }
        c.created += 1;
        out.push({
          [parentColumn]: newParents.get(a.parentLegacyId),
          type: a.type,
          [noteColumn]: a.note,
          meta: a.meta ?? undefined,
          actorId: actor,
          createdAt: a.createdAt,
        });
      }
      if (apply) for (const part of chunks(out)) await delegate.createMany({ data: part });
    };

    // ── Update Sheet ──
    const knownUpdates = new Map<string, string>();
    for (const r of await tx.updateSheetEntry.findMany({ ...withLegacy, select: { id: true, legacyId: true } })) knownUpdates.set(r.legacyId, r.id);
    const newUpdates = new Map<string, string>();
    for (const e of plan.updateEntries) {
      if (knownUpdates.has(e.legacyId)) {
        counts.updateEntries.existing += 1;
        continue;
      }
      const profile = profiles.get(e.profile);
      const createdBy = users.get(e.createdBy);
      if (!profile || !createdBy) {
        skip(counts.updateEntries, 'Update Sheet entry with a profile or author that was not migrated');
        continue;
      }
      counts.updateEntries.created += 1;
      if (!apply) {
        newUpdates.set(e.legacyId, `${DRY}u:${e.legacyId}`);
        continue;
      }
      const row = await tx.updateSheetEntry.create({
        data: {
          legacyId: e.legacyId,
          clientName: e.clientName,
          orderNumber: e.orderNumber,
          message: e.message,
          attachments: e.attachments,
          opsComment: e.opsComment,
          salesComment: e.salesComment,
          updateTo: e.updateTo,
          reference: e.reference,
          profileId: profile.id,
          teamId: opt(units, e.team),
          serviceLineId: opt(units, e.serviceLine),
          createdById: createdBy,
          editedAt: e.editedAt,
          tlCheckedById: opt(users, e.tlCheckedBy),
          tlCheckedAt: e.tlCheckedAt,
          doneById: opt(users, e.doneBy),
          sentAt: e.sentAt,
          createdAt: e.createdAt,
        },
        select: { id: true },
      });
      newUpdates.set(e.legacyId, row.id);
    }
    await writeActivities(plan.updateActivities, counts.updateActivities, newUpdates, new Set(knownUpdates.keys()), tx.updateActivity, 'entryId', 'content', 'Update Sheet');

    // ── Issue Sheet ──
    const knownIssues = new Map<string, string>();
    for (const r of await tx.issueEntry.findMany({ ...withLegacy, select: { id: true, legacyId: true } })) knownIssues.set(r.legacyId, r.id);
    const newIssues = new Map<string, string>();
    for (const i of plan.issues) {
      if (knownIssues.has(i.legacyId)) {
        counts.issues.existing += 1;
        continue;
      }
      const profile = profiles.get(i.profile);
      const line = units.get(i.serviceLine);
      const createdBy = users.get(i.createdBy);
      if (!profile || !line || !createdBy) {
        skip(counts.issues, 'issue with a profile, service line or author that was not migrated');
        continue;
      }
      counts.issues.created += 1;
      if (!apply) {
        newIssues.set(i.legacyId, `${DRY}i:${i.legacyId}`);
        continue;
      }
      const row = await tx.issueEntry.create({
        data: {
          legacyId: i.legacyId,
          orderNumber: i.orderNumber,
          projectId: null, // linked by order number after the first sheet sync
          profileName: profile.name,
          clientName: i.clientName,
          summary: i.summary,
          pmAction: i.pmAction,
          screenshotUrl: i.screenshotUrl,
          instructionUrl: i.instructionUrl,
          documentUrl: i.documentUrl,
          status: i.status,
          riskLevel: i.riskLevel,
          serviceLineId: line,
          teamId: opt(units, i.team),
          createdById: createdBy,
          statusChangedAt: i.statusChangedAt,
          statusChangedById: opt(users, i.statusChangedBy),
          createdAt: i.createdAt,
          updatedAt: i.updatedAt,
        },
        select: { id: true },
      });
      newIssues.set(i.legacyId, row.id);
    }
    await writeActivities(plan.issueActivities, counts.issueActivities, newIssues, new Set(knownIssues.keys()), tx.issueActivity, 'issueId', 'note', 'Issue');

    // ── Queues and their links ──
    const knownQueues = new Set<string>();
    for (const r of await tx.queue.findMany({ select: { queueKey: true } })) knownQueues.add(r.queueKey);
    const preQueues = new Set(knownQueues);
    const newQueues = new Map<string, string>(); // queueKey -> id
    for (const q of plan.queues) {
      if (knownQueues.has(q.queueKey)) {
        counts.queues.existing += 1;
        continue;
      }
      const profile = profiles.get(q.profile);
      const requestedBy = users.get(q.requestedBy);
      if (!profile || !requestedBy) {
        skip(counts.queues, 'queue with a profile or requester that was not migrated');
        continue;
      }
      counts.queues.created += 1;
      knownQueues.add(q.queueKey);
      if (!apply) {
        newQueues.set(q.queueKey, `${DRY}q:${q.queueKey}`);
        continue;
      }
      const row = await tx.queue.create({
        data: {
          queueKey: q.queueKey,
          clientName: q.clientName,
          orderNumber: q.orderNumber,
          message: q.message,
          status: q.status,
          profileId: profile.id,
          serviceLineId: opt(units, q.serviceLine),
          requestedById: requestedBy,
          assignedToId: opt(users, q.assignedTo),
          createdAt: q.createdAt,
          updatedAt: q.updatedAt,
        },
        select: { id: true },
      });
      newQueues.set(q.queueKey, row.id);
    }
    const linkRows: Row[] = [];
    for (const l of plan.queueLinks) {
      const queueId = newQueues.get(l.queueKey);
      if (!queueId) {
        // Its queue already existed (links were written then) or was skipped.
        if (preQueues.has(l.queueKey)) counts.queueLinks.existing += 1;
        else counts.queueLinks.skipped += 1;
        continue;
      }
      counts.queueLinks.created += 1;
      linkRows.push({ queueId, title: l.title, url: l.url, createdAt: l.createdAt });
    }
    if (apply) for (const part of chunks(linkRows)) await tx.queueLink.createMany({ data: part });

    // ── Complaints and managers ──
    const knownComplaints = new Set<string>();
    for (const r of await tx.complaint.findMany({ select: { legacyId: true, uniqueId: true } })) {
      knownComplaints.add(r.uniqueId);
      if (r.legacyId) knownComplaints.add(r.legacyId);
    }
    for (const c of plan.complaints) {
      if (knownComplaints.has(c.legacyId) || knownComplaints.has(c.uniqueId)) {
        counts.complaints.existing += 1;
        continue;
      }
      const creator = users.get(c.creator);
      if (!creator) {
        skip(counts.complaints, 'complaint by a person that was not migrated');
        continue;
      }
      counts.complaints.created += 1;
      knownComplaints.add(c.uniqueId);
      if (!apply) continue;
      await tx.complaint.create({
        data: {
          legacyId: c.legacyId,
          uniqueId: c.uniqueId,
          subject: c.subject,
          message: c.message,
          priority: c.priority,
          status: c.status,
          supportingDocs: c.supportingDocs,
          creatorId: creator,
          resolvedById: opt(users, c.resolvedBy),
          resolvedAt: c.resolvedAt,
          createdAt: c.createdAt,
          updatedAt: c.updatedAt,
        },
        select: { id: true },
      });
    }
    const knownManagers = new Set<string>();
    for (const r of await tx.complaintManager.findMany({ select: { userId: true } })) knownManagers.add(r.userId);
    for (const legacyUser of plan.complaintManagerUsers) {
      const userId = users.get(legacyUser);
      if (!userId) {
        skip(counts.complaintManagers, 'complaint manager that was not migrated');
        continue;
      }
      if (knownManagers.has(userId)) {
        counts.complaintManagers.existing += 1;
        continue;
      }
      counts.complaintManagers.created += 1;
      if (apply) await tx.complaintManager.create({ data: { userId }, select: { id: true } });
    }

    // ── Audit log ──
    // No old id is kept, so a row counts as existing when the same entity, target, action, actor and time are already there.
    const auditKey = (entity: string, entityId: string, action: string, actor: string | null, at: Date) =>
      `${entity}|${entityId}|${action}|${actor ?? ''}|${at.getTime()}`;
    const knownAudits = new Set<string>();
    for (const r of await tx.auditLog.findMany({ select: { entity: true, entityId: true, action: true, actorId: true, createdAt: true } })) {
      knownAudits.add(auditKey(r.entity, r.entityId, r.action, r.actorId, new Date(r.createdAt)));
    }
    const auditRows: Row[] = [];
    for (const a of plan.audits) {
      const map = a.entity === 'UPDATE_SHEET' ? knownUpdates : knownIssues;
      const fresh = a.entity === 'UPDATE_SHEET' ? newUpdates : newIssues;
      // The row the log is about; if that entry was never copied the old id stays as the text id.
      const entityId = fresh.get(a.targetLegacyId) ?? map.get(a.targetLegacyId) ?? a.targetLegacyId;
      const actorId = a.actor ? (users.get(a.actor) ?? null) : null;
      const key = auditKey(a.entity, entityId, a.action, actorId, a.createdAt);
      if (knownAudits.has(key)) {
        counts.auditLogs.existing += 1;
        continue;
      }
      knownAudits.add(key);
      counts.auditLogs.created += 1;
      auditRows.push({
        entity: a.entity,
        entityId,
        action: a.action,
        actorId,
        changes: a.changes ?? undefined,
        meta: a.meta ?? undefined,
        createdAt: a.createdAt,
      });
    }
    if (apply) for (const part of chunks(auditRows)) await tx.auditLog.createMany({ data: part });

    if (missingOptional > 0) notes.push(`${missingOptional} optional link(s) pointed at a person or unit that was not migrated. Left empty.`);
  };

  // One transaction: if anything fails nothing is written. Long timeout because the tables are large.
  if (apply) await db.$transaction(run, { timeout: 30 * 60_000, maxWait: 60_000 });
  else await run(db);
  return { counts, notes };
};

export const formatCarriedCounts = (counts: CarriedCounts): string => {
  const pad = (s: string, n: number) => s.padEnd(n);
  const lines = [`${pad('table', 20)}${pad('planned', 10)}${pad('created', 10)}${pad('existing', 10)}skipped`];
  for (const [name, c] of Object.entries(counts)) {
    lines.push(`${pad(name, 20)}${pad(String(c.planned), 10)}${pad(String(c.created), 10)}${pad(String(c.existing), 10)}${c.skipped}`);
  }
  return lines.join('\n');
};
