import type {
  CarriedLegacyData,
  CarriedPlan,
  EdgeStoreHit,
  LegacyActivity,
  PlannedActivity,
  PlannedAudit,
  PlannedIssue,
} from './carried-types';

const GIVEN_KEEP_MS = 48 * 60 * 60 * 1000;

const UPDATE_TO = new Set([
  'ORDER_PAGE_UPDATE',
  'INBOX_PAGE_UPDATE',
  'DELIVERY',
  'INBOX_AND_ORDER_PAGE_UPDATE',
  'UPWORK_INBOX',
  'REVIEW_RESPONSE',
  'FIVERR_SUPPORT_REPLY',
  'SPECIAL_ORDER_DELIVERY',
]);
const UPDATE_ACTIVITY = new Set([
  'COMMENT',
  'ENTRY_CREATED',
  'ENTRY_UPDATED',
  'TL_CHECKED',
  'TL_UNCHECKED',
  'MARKED_AS_SENT',
  'SALES_NOTE_ADDED',
  'OP_COMMENT_ADDED',
]);
const ISSUE_ACTIVITY = new Set(['COMMENT', 'STATUS_CHANGE', 'TEAM_ASSIGNED', 'ISSUE_UPDATED', 'ISSUE_CREATED']);
const PRIORITY = new Set(['LOW', 'MEDIUM', 'HIGH']);
const COMPLAINT_STATUS = new Set(['OPEN', 'IN_PROGRESS', 'RESOLVED', 'REJECTED']);
const RISK = new Set(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']);

/** Old status is lower case and `done` is now RESOLVED. */
export const mapIssueStatus = (s: string): PlannedIssue['status'] | null => {
  const u = s.toUpperCase();
  if (u === 'DONE') return 'RESOLVED';
  return u === 'OPEN' || u === 'WIP' || u === 'CANCELLED' || u === 'DISPUTE' ? u : null;
};

export const mapRisk = (s: string): PlannedIssue['riskLevel'] | null => {
  const u = s.toUpperCase();
  return RISK.has(u) ? (u as PlannedIssue['riskLevel']) : null;
};

/** Old audit entity names map to the new enum. Projects are not copied, so their rows are dropped. */
export const mapAuditEntity = (e: string): PlannedAudit['entity'] | null =>
  e === 'updateSheet' ? 'UPDATE_SHEET' : e === 'issueSheet' ? 'ISSUE' : null;

/** The new enum has fewer actions. The three old send and comment actions become UPDATE and keep the old name in meta. */
export const mapAuditAction = (a: string): { action: PlannedAudit['action']; legacy: string | null } | null => {
  if (a === 'CREATE' || a === 'UPDATE' || a === 'DELETE' || a === 'STATUS_CHANGE') return { action: a, legacy: null };
  if (a === 'DELIVERY_SENT' || a === 'UPDATE_SENT' || a === 'COMMENT_ADDED') return { action: 'UPDATE', legacy: a };
  return null;
};

const URL_RE = /https?:\/\/[^\s,"'<>)\]]+/g;
const EDGE_RE = /edgestore/i;
const urlsIn = (text: string | null): string[] => (text ? (text.match(URL_RE) ?? []).filter((u) => EDGE_RE.test(u)) : []);

const byTime = <T extends { createdAt: Date }>(rows: T[]): T[] => [...rows].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());

/** Turns part-2 collections into rows to write. Pure: no database, nothing logged. */
export const buildCarriedPlan = (data: CarriedLegacyData, now: Date = new Date()): CarriedPlan => {
  const warnings: string[] = [];
  const edgeStore: EdgeStoreHit[] = [];
  const hit = (table: string, legacyId: string, field: string, url: string) => edgeStore.push({ table, legacyId, field, url });

  // ── Update Sheet ──
  const updateEntries: CarriedPlan['updateEntries'] = [];
  const updateIds = new Set<string>();
  let badUpdateTo = 0;
  for (const e of data.updateEntries) {
    if (!UPDATE_TO.has(e.updateTo)) {
      badUpdateTo += 1;
      continue;
    }
    updateIds.add(e._id);
    updateEntries.push({
      legacyId: e._id,
      clientName: e.clientName,
      orderNumber: e.orderId,
      message: e.message,
      attachments: e.attachments,
      opsComment: e.commentFromOperation,
      salesComment: e.commentFromSales,
      updateTo: e.updateTo,
      reference: e.reference,
      profile: e.profileId,
      team: e.teamId,
      serviceLine: e.serviceId,
      createdBy: e.updateById,
      editedAt: e.updatedAt,
      tlCheckedBy: e.tlId,
      tlCheckedAt: e.tlCheckAt,
      doneBy: e.doneById,
      sentAt: e.sendAt,
      createdAt: e.createdAt,
    });
    for (const u of urlsIn(e.attachments)) hit('update_sheet_entries', e._id, 'attachments', u);
    for (const u of urlsIn(e.message)) hit('update_sheet_entries', e._id, 'message', u);
  }
  if (badUpdateTo > 0) warnings.push(`${badUpdateTo} Update Sheet entr(ies) had an unknown "update to" value. Not copied.`);

  const toActivities = (rows: LegacyActivity[], parents: Set<string>, allowed: Set<string>, label: string): PlannedActivity[] => {
    let dropped = 0;
    const out: PlannedActivity[] = [];
    for (const a of byTime(rows.map((r) => ({ ...r })))) {
      if (!parents.has(a.parentId) || !allowed.has(a.type)) {
        dropped += 1;
        continue;
      }
      out.push({ parentLegacyId: a.parentId, type: a.type, note: a.content, meta: a.meta, actor: a.actorId, createdAt: a.createdAt });
    }
    if (dropped > 0) warnings.push(`${dropped} ${label} activit(ies) had no copied parent or an unknown type. Not copied.`);
    return out;
  };
  const updateActivities = toActivities(data.updateActivities, updateIds, UPDATE_ACTIVITY, 'Update Sheet');

  // ── Issue Sheet ──
  const issues: PlannedIssue[] = [];
  const issueIds = new Set<string>();
  let noOrder = 0;
  let noNotes = 0;
  let folded = 0;
  for (const i of data.issues) {
    const status = mapIssueStatus(i.status);
    if (!status) {
      warnings.push(`An issue has an unknown status "${i.status}". Not copied.`);
      continue;
    }
    const risk = mapRisk(i.riskLevel) ?? 'LOW';
    if (!i.orderId) noOrder += 1;
    if (!i.specialNotes) noNotes += 1;
    // `assignedPersons` was free text with no new column, so it is kept inside the summary.
    let summary = i.specialNotes?.trim() || 'Migrated issue (no notes)';
    if (i.assignedPersons?.trim()) {
      summary += `\nAssigned: ${i.assignedPersons.trim()}`;
      folded += 1;
    }
    issueIds.add(i._id);
    issues.push({
      legacyId: i._id,
      orderNumber: i.orderId ?? '',
      clientName: i.clientName,
      summary,
      pmAction: i.noteForSales,
      screenshotUrl: i.inboxPageUrl,
      instructionUrl: i.orderPageUrl,
      documentUrl: i.fileOrMeetingLink,
      status,
      riskLevel: risk,
      profile: i.profileId,
      serviceLine: i.serviceId,
      team: i.teamId,
      createdBy: i.creatorId,
      statusChangedAt: i.statusChangedAt,
      statusChangedBy: i.statusChangedById,
      createdAt: i.createdAt,
      updatedAt: i.updatedAt,
    });
    for (const [field, url] of [
      ['inboxPageUrl', i.inboxPageUrl],
      ['orderPageUrl', i.orderPageUrl],
      ['fileOrMeetingLink', i.fileOrMeetingLink],
    ] as const) {
      for (const u of urlsIn(url)) hit('issue_entries', i._id, field, u);
    }
  }
  if (noOrder > 0) warnings.push(`${noOrder} issue(s) had no order ID. Order number left empty.`);
  if (noNotes > 0) warnings.push(`${noNotes} issue(s) had no notes. A placeholder summary was used.`);
  if (folded > 0) warnings.push(`${folded} issue(s) had assigned persons text. It was added to the end of the summary.`);
  const issueActivities = toActivities(data.issueActivities, issueIds, ISSUE_ACTIVITY, 'Issue');

  // ── Queues ──
  const queues: CarriedPlan['queues'] = [];
  const keptQueueIds = new Map<string, string>(); // legacy id -> queueKey
  let oldGiven = 0;
  for (const q of data.queues) {
    if (q.status !== 'REQUESTED' && q.status !== 'GIVEN') {
      warnings.push(`A queue has an unknown status "${q.status}". Not copied.`);
      continue;
    }
    if (q.status === 'GIVEN' && now.getTime() - q.updatedAt.getTime() > GIVEN_KEEP_MS) {
      oldGiven += 1;
      continue;
    }
    keptQueueIds.set(q._id, q.queueKey);
    queues.push({
      legacyId: q._id,
      queueKey: q.queueKey,
      clientName: q.clientName,
      orderNumber: q.orderId,
      message: q.message,
      status: q.status,
      profile: q.profileId,
      serviceLine: q.serviceId,
      requestedBy: q.requestedById,
      assignedTo: q.assignedToId,
      createdAt: q.createdAt,
      updatedAt: q.updatedAt,
    });
  }
  if (oldGiven > 0) warnings.push(`${oldGiven} GIVEN queue(s) older than 48 hours were skipped.`);
  const queueLinks = byTime(data.queueLinks)
    .filter((l) => keptQueueIds.has(l.queueId))
    .map((l) => ({ queueKey: keptQueueIds.get(l.queueId)!, title: l.title, url: l.url, createdAt: l.createdAt }));

  // ── Complaints ──
  const complaints: CarriedPlan['complaints'] = [];
  for (const c of data.complaints) {
    if (!PRIORITY.has(c.priority) || !COMPLAINT_STATUS.has(c.status)) {
      warnings.push(`Complaint ${c.uniqueId} has an unknown priority or status. Not copied.`);
      continue;
    }
    complaints.push({
      legacyId: c._id,
      uniqueId: c.uniqueId,
      subject: c.subject,
      message: c.message,
      priority: c.priority,
      status: c.status,
      supportingDocs: c.supportingDocs,
      creator: c.creatorId,
      resolvedBy: c.resolvedById,
      resolvedAt: c.resolvedAt,
      createdAt: c.createdAt,
      updatedAt: c.updatedAt,
    });
    for (const d of c.supportingDocs) if (EDGE_RE.test(d)) hit('complaints', c._id, 'supportingDocs', d);
  }
  const complaintManagerUsers = [...new Set(data.complaintManagers.map((m) => m.userId))];

  // ── Audit log ──
  const audits: PlannedAudit[] = [];
  let projectRows = 0;
  let badAudit = 0;
  for (const a of byTime(data.audits)) {
    const entity = mapAuditEntity(a.entity);
    if (!entity) {
      if (a.entity === 'project') projectRows += 1;
      else badAudit += 1;
      continue;
    }
    const mapped = mapAuditAction(a.action);
    if (!mapped) {
      badAudit += 1;
      continue;
    }
    const meta =
      mapped.legacy === null
        ? a.meta
        : { ...(a.meta && typeof a.meta === 'object' && !Array.isArray(a.meta) ? (a.meta as Record<string, unknown>) : {}), legacyAction: mapped.legacy };
    audits.push({
      entity,
      targetLegacyId: a.entityId,
      action: mapped.action,
      actor: a.actorId,
      changes: a.changes,
      meta,
      createdAt: a.createdAt,
    });
  }
  if (projectRows > 0) warnings.push(`${projectRows} audit row(s) about old projects were not copied.`);
  if (badAudit > 0) warnings.push(`${badAudit} audit row(s) had an unknown entity or action. Not copied.`);

  return {
    updateEntries: byTime(updateEntries),
    updateActivities,
    issues: byTime(issues),
    issueActivities,
    queues: byTime(queues),
    queueLinks,
    complaints: byTime(complaints),
    complaintManagerUsers,
    audits,
    edgeStore,
    warnings,
  };
};
