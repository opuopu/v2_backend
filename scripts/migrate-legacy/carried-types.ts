// Part 2 of the migration: Update Sheet, Issue Sheet, Queue, Complaint and Audit Log.
// Records keep old ids as legacy references; the writer resolves them against rows part 1 created.

export type LegacyUpdateEntry = {
  _id: string;
  clientName: string;
  orderId: string;
  message: string;
  attachments: string | null;
  commentFromOperation: string | null;
  commentFromSales: string | null;
  updateTo: string;
  reference: string | null;
  profileId: string;
  teamId: string | null;
  serviceId: string | null;
  updateById: string;
  updatedAt: Date | null;
  tlId: string | null;
  tlCheckAt: Date | null;
  doneById: string | null;
  sendAt: Date | null;
  createdAt: Date;
};

export type LegacyActivity = {
  _id: string;
  parentId: string; // updateSheetId or issueSheetId
  type: string;
  content: string | null;
  meta: unknown;
  actorId: string;
  createdAt: Date;
};

export type LegacyIssue = {
  _id: string;
  clientName: string;
  orderId: string | null;
  specialNotes: string | null;
  orderPageUrl: string | null;
  inboxPageUrl: string | null;
  fileOrMeetingLink: string | null;
  noteForSales: string | null;
  status: string;
  assignedPersons: string | null;
  statusChangedAt: Date | null;
  statusChangedById: string | null;
  riskLevel: string;
  creatorId: string;
  teamId: string | null;
  serviceId: string;
  profileId: string;
  createdAt: Date;
  updatedAt: Date;
};

export type LegacyQueue = {
  _id: string;
  queueKey: string;
  profileId: string;
  clientName: string;
  orderId: string | null;
  message: string;
  status: string;
  serviceId: string | null;
  requestedById: string;
  assignedToId: string | null;
  createdAt: Date;
  updatedAt: Date;
};
export type LegacyQueueLink = { _id: string; queueId: string; title: string; url: string; createdAt: Date };

export type LegacyComplaint = {
  _id: string;
  uniqueId: string;
  subject: string;
  priority: string;
  status: string;
  message: string;
  supportingDocs: string[];
  creatorId: string;
  resolvedById: string | null;
  resolvedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};
export type LegacyComplaintManager = { _id: string; userId: string; createdAt: Date };

export type LegacyAudit = {
  _id: string;
  entity: string;
  entityId: string;
  action: string;
  actorId: string | null;
  changes: unknown;
  meta: unknown;
  createdAt: Date;
};

export type CarriedLegacyData = {
  updateEntries: LegacyUpdateEntry[];
  updateActivities: LegacyActivity[];
  issues: LegacyIssue[];
  issueActivities: LegacyActivity[];
  queues: LegacyQueue[];
  queueLinks: LegacyQueueLink[];
  complaints: LegacyComplaint[];
  complaintManagers: LegacyComplaintManager[];
  audits: LegacyAudit[];
};

// ── Planned rows (new field names; references are still legacy ids) ──

export type PlannedUpdateEntry = {
  legacyId: string;
  clientName: string;
  orderNumber: string;
  message: string;
  attachments: string | null;
  opsComment: string | null;
  salesComment: string | null;
  updateTo: string;
  reference: string | null;
  profile: string;
  team: string | null;
  serviceLine: string | null;
  createdBy: string;
  editedAt: Date | null;
  tlCheckedBy: string | null;
  tlCheckedAt: Date | null;
  doneBy: string | null;
  sentAt: Date | null;
  createdAt: Date;
};

export type PlannedActivity = {
  parentLegacyId: string;
  type: string;
  note: string | null;
  meta: unknown;
  actor: string;
  createdAt: Date;
};

export type PlannedIssue = {
  legacyId: string;
  orderNumber: string;
  clientName: string;
  summary: string;
  pmAction: string | null;
  screenshotUrl: string | null;
  instructionUrl: string | null;
  documentUrl: string | null;
  status: 'OPEN' | 'WIP' | 'RESOLVED' | 'CANCELLED' | 'DISPUTE';
  riskLevel: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
  profile: string;
  serviceLine: string;
  team: string | null;
  createdBy: string;
  statusChangedAt: Date | null;
  statusChangedBy: string | null;
  createdAt: Date;
  updatedAt: Date;
};

export type PlannedQueue = {
  legacyId: string;
  queueKey: string;
  clientName: string;
  orderNumber: string | null;
  message: string;
  status: 'REQUESTED' | 'GIVEN';
  profile: string;
  serviceLine: string | null;
  requestedBy: string;
  assignedTo: string | null;
  createdAt: Date;
  updatedAt: Date;
};
export type PlannedQueueLink = { queueKey: string; title: string; url: string; createdAt: Date };

export type PlannedComplaint = {
  legacyId: string;
  uniqueId: string;
  subject: string;
  message: string;
  priority: string;
  status: string;
  supportingDocs: string[];
  creator: string;
  resolvedBy: string | null;
  resolvedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

export type PlannedAudit = {
  entity: 'UPDATE_SHEET' | 'ISSUE';
  targetLegacyId: string;
  action: 'CREATE' | 'UPDATE' | 'DELETE' | 'STATUS_CHANGE';
  actor: string | null;
  changes: unknown;
  meta: unknown;
  createdAt: Date;
};

export type EdgeStoreHit = { table: string; legacyId: string; field: string; url: string };

export type CarriedPlan = {
  updateEntries: PlannedUpdateEntry[];
  updateActivities: PlannedActivity[];
  issues: PlannedIssue[];
  issueActivities: PlannedActivity[];
  queues: PlannedQueue[];
  queueLinks: PlannedQueueLink[];
  complaints: PlannedComplaint[];
  complaintManagerUsers: string[];
  audits: PlannedAudit[];
  /** Every file URL still pointing at EdgeStore. Moving the files to S3 is a later job. */
  edgeStore: EdgeStoreHit[];
  warnings: string[];
};
