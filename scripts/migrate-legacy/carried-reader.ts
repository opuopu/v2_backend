import { MongoClient, type Document } from 'mongodb';
import type { CarriedLegacyData } from './carried-types';

const id = (v: unknown): string => String(v);
const optId = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const date = (v: unknown): Date => (v instanceof Date ? v : new Date(0));
const optDate = (v: unknown): Date | null => (v instanceof Date ? v : null);

/** Reads the collections part 2 needs. Collection names follow the old Prisma models. */
export const readCarried = async (url: string): Promise<CarriedLegacyData> => {
  const client = new MongoClient(url, { serverSelectionTimeoutMS: 10_000 });
  await client.connect();
  try {
    const db = client.db();
    const all = (name: string): Promise<Document[]> => db.collection(name).find({}).toArray();
    const [us, ua, is, ia, qs, ql, cs, cm, au] = await Promise.all([
      all('UpdateSheet'),
      all('UpdateActivity'),
      all('IssueSheet'),
      all('IssueActivity'),
      all('Queue'),
      all('QueueLink'),
      all('Complaint'),
      all('ComplaintManager'),
      all('AuditLog'),
    ]);
    return {
      updateEntries: us.map((r) => ({
        _id: id(r._id),
        clientName: String(r.clientName),
        orderId: String(r.orderId),
        message: String(r.message),
        attachments: str(r.attachments),
        commentFromOperation: str(r.commentFromOperation),
        commentFromSales: str(r.commentFromSales),
        updateTo: String(r.updateTo),
        reference: str(r.reference),
        profileId: id(r.profileId),
        teamId: optId(r.teamId),
        serviceId: optId(r.serviceId),
        updateById: id(r.updateById),
        updatedAt: optDate(r.updatedAt),
        tlId: optId(r.tlId),
        tlCheckAt: optDate(r.tlCheckAt),
        doneById: optId(r.doneById),
        sendAt: optDate(r.sendAt),
        createdAt: date(r.createdAt),
      })),
      updateActivities: ua.map((r) => ({
        _id: id(r._id),
        parentId: id(r.updateSheetId),
        type: String(r.type),
        content: str(r.content),
        meta: r.meta ?? null,
        actorId: id(r.actorId),
        createdAt: date(r.createdAt),
      })),
      issues: is.map((r) => ({
        _id: id(r._id),
        clientName: String(r.clientName),
        orderId: str(r.orderId),
        specialNotes: str(r.specialNotes),
        orderPageUrl: str(r.orderPageUrl),
        inboxPageUrl: str(r.inboxPageUrl),
        fileOrMeetingLink: str(r.fileOrMeetingLink),
        noteForSales: str(r.noteForSales),
        status: String(r.status),
        assignedPersons: str(r.assignedPersons),
        statusChangedAt: optDate(r.statusChangedAt),
        statusChangedById: optId(r.statusChangedById),
        riskLevel: String(r.riskLevel),
        creatorId: id(r.creatorId),
        teamId: optId(r.teamId),
        serviceId: id(r.serviceId),
        profileId: id(r.profileId),
        createdAt: date(r.createdAt),
        updatedAt: date(r.updatedAt),
      })),
      issueActivities: ia.map((r) => ({
        _id: id(r._id),
        parentId: id(r.issueSheetId),
        type: String(r.type),
        content: str(r.content),
        meta: r.meta ?? null,
        actorId: id(r.actorId),
        createdAt: date(r.createdAt),
      })),
      queues: qs.map((r) => ({
        _id: id(r._id),
        queueKey: String(r.queueKey),
        profileId: id(r.profileId),
        clientName: String(r.clientName),
        orderId: str(r.orderId),
        message: String(r.message),
        status: String(r.status),
        serviceId: optId(r.serviceId),
        requestedById: id(r.requestedById),
        assignedToId: optId(r.assignedToId),
        createdAt: date(r.createdAt),
        updatedAt: date(r.updatedAt),
      })),
      queueLinks: ql.map((r) => ({
        _id: id(r._id),
        queueId: id(r.queueId),
        title: String(r.title),
        url: String(r.url),
        createdAt: date(r.createdAt),
      })),
      complaints: cs.map((r) => ({
        _id: id(r._id),
        uniqueId: String(r.uniqueId),
        subject: String(r.subject),
        priority: String(r.priority),
        status: String(r.status),
        message: String(r.message),
        supportingDocs: Array.isArray(r.supportingDocs) ? r.supportingDocs.map(String) : [],
        creatorId: id(r.creatorId),
        resolvedById: optId(r.resolvedById),
        resolvedAt: optDate(r.resolvedAt),
        createdAt: date(r.createdAt),
        updatedAt: date(r.updatedAt),
      })),
      complaintManagers: cm.map((r) => ({ _id: id(r._id), userId: id(r.userId), createdAt: date(r.createdAt) })),
      audits: au.map((r) => ({
        _id: id(r._id),
        entity: String(r.entity),
        entityId: id(r.entityId),
        action: String(r.action),
        actorId: optId(r.actorId),
        changes: r.changes ?? null,
        meta: r.meta ?? null,
        createdAt: date(r.createdAt),
      })),
    };
  } finally {
    await client.close();
  }
};
