import type { Request } from 'express';
import { z } from 'zod';
import type { Prisma } from '../../../generated/prisma/client';
import { isLive } from '../../authz/rules';
import type { Actor } from '../../authz/types';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import catchAsync from '../../utils/catchAsync';
import { buildMeta, getPagination } from '../../utils/pagination';
import sendResponse from '../../utils/sendResponse';

// ADR 0103: the Proof log. One page where the Super Admin (and a Viewer, read-only everywhere) checks the record
// behind every claim: each message and delivery Sales marked as sent with its proof, and each client issue with the
// screenshot it was raised with and the files it was resolved with. Read only; it changes nothing.

export const PROOF_LOG_KINDS = ['sent', 'issues'] as const;
export type ProofLogKind = (typeof PROOF_LOG_KINDS)[number];

export const proofLogQuerySchema = z.object({
  kind: z.enum(PROOF_LOG_KINDS).default('sent'),
  q: z.string().trim().max(200).optional().default(''),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
export type ProofLogQuery = z.infer<typeof proofLogQuerySchema>;

export const PROOF_LOG_ONLY =
  'Only the Super Admin and a Viewer can open the Proof log';

export const canSeeProofLog = (actor: Actor): boolean =>
  isLive(actor) &&
  (actor.systemRole === 'SUPER_ADMIN' || actor.systemRole === 'VIEWER');

type FileView = {
  key: string;
  name: string;
  contentType: string;
  size: number;
};
const person = {
  select: { id: true, fullName: true, employeeId: true },
} as const;
const fileSelect = {
  select: { key: true, name: true, contentType: true, size: true },
} as const;

const asProof = (meta: Prisma.JsonValue | null): FileView | null => {
  const p = (meta as { proof?: FileView } | null)?.proof;
  return p && typeof p.key === 'string'
    ? { key: p.key, name: p.name, contentType: p.contentType, size: p.size }
    : null;
};

/** Messages and deliveries Sales marked as sent. Only events written with proof are listed. */
const sentList = async (q: string, skip: number, take: number) => {
  const where: Prisma.WorkEventWhereInput = {
    type: 'TURN_CLEARED',
    AND: [
      { meta: { path: ['how'], equals: 'SENT_TO_CLIENT' } },
      { meta: { path: ['proof', 'key'], string_starts_with: 'SENT_PROOF/' } },
    ],
    ...(q
      ? {
          OR: [
            { project: { name: { contains: q, mode: 'insensitive' } } },
            { project: { clientUserId: { contains: q, mode: 'insensitive' } } },
            { order: { orderNumber: { contains: q, mode: 'insensitive' } } },
            { item: { body: { contains: q, mode: 'insensitive' } } },
            { actor: { fullName: { contains: q, mode: 'insensitive' } } },
          ],
        }
      : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.workEvent.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip,
      take,
      select: {
        id: true,
        meta: true,
        createdAt: true,
        actor: person,
        project: {
          select: {
            id: true,
            name: true,
            clientUserId: true,
            profileName: true,
          },
        },
        order: { select: { id: true, orderNumber: true } },
        item: {
          select: {
            id: true,
            kind: true,
            updateType: true,
            body: true,
            createdAt: true,
            createdBy: person,
            qcBy: person,
            qcAt: true,
            attachments: fileSelect,
          },
        },
      },
    }),
    prisma.workEvent.count({ where }),
  ]);
  return {
    total,
    items: rows.map((r) => ({
      id: r.id.toString(),
      sentAt: r.createdAt,
      sentBy: r.actor,
      proof: asProof(r.meta),
      project: r.project,
      orderNumber: r.order?.orderNumber ?? null,
      message: r.item
        ? {
            id: r.item.id,
            kind: r.item.kind,
            delivery: r.item.updateType === 'DELIVERY',
            body: r.item.body.slice(0, 400),
            writtenBy: r.item.createdBy,
            writtenAt: r.item.createdAt,
            qcBy: r.item.qcBy,
            qcAt: r.item.qcAt,
            files: r.item.attachments,
          }
        : null,
    })),
  };
};

/** Client issues: the screenshot and files they were raised with, and the proof they were resolved with. */
const issueList = async (q: string, skip: number, take: number) => {
  const where: Prisma.IssueEntryWhereInput = q
    ? {
        OR: [
          { clientName: { contains: q, mode: 'insensitive' } },
          { orderNumber: { contains: q, mode: 'insensitive' } },
          { summary: { contains: q, mode: 'insensitive' } },
          { profileName: { contains: q, mode: 'insensitive' } },
        ],
      }
    : {};
  const [rows, total] = await Promise.all([
    prisma.issueEntry.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip,
      take,
      select: {
        id: true,
        orderNumber: true,
        clientName: true,
        profileName: true,
        summary: true,
        status: true,
        screenshotUrl: true,
        createdAt: true,
        createdBy: person,
        statusChangedAt: true,
        statusChangedBy: person,
        project: { select: { id: true, name: true } },
        attachments: {
          orderBy: { createdAt: 'asc' },
          select: {
            key: true,
            name: true,
            contentType: true,
            size: true,
            activityId: true,
          },
        },
        activities: {
          where: {
            type: 'STATUS_CHANGE',
            meta: { path: ['to'], equals: 'RESOLVED' },
          },
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: { id: true, note: true, createdAt: true, actor: person },
        },
      },
    }),
    prisma.issueEntry.count({ where }),
  ]);
  return {
    total,
    items: rows.map((r) => {
      const resolved = r.activities[0] ?? null;
      const strip = ({
        key,
        name,
        contentType,
        size,
      }: FileView & { activityId: bigint | null }) => ({
        key,
        name,
        contentType,
        size,
      });
      return {
        id: r.id,
        orderNumber: r.orderNumber,
        clientName: r.clientName,
        profileName: r.profileName,
        summary: r.summary,
        status: r.status,
        project: r.project,
        raisedBy: r.createdBy,
        raisedAt: r.createdAt,
        screenshotUrl: r.screenshotUrl,
        raisedFiles: r.attachments
          .filter((a) => a.activityId === null)
          .map(strip),
        resolved: resolved
          ? {
              by: resolved.actor,
              at: resolved.createdAt,
              note: resolved.note,
              proof: r.attachments
                .filter(
                  (a) => a.activityId !== null && a.activityId === resolved.id,
                )
                .map(strip),
            }
          : null,
      };
    }),
  };
};

export const proofLog = async (actor: Actor, query: ProofLogQuery) => {
  if (!canSeeProofLog(actor)) throw new AppError(403, PROOF_LOG_ONLY);
  const { page, limit, skip, take } = getPagination(query);
  const list =
    query.kind === 'sent'
      ? await sentList(query.q, skip, take)
      : await issueList(query.q, skip, take);
  return {
    kind: query.kind,
    items: list.items,
    meta: buildMeta(page, limit, list.total),
  };
};

/** GET /work/proof-log?kind=sent|issues&q=&page=&limit= */
export const proofLogHandler = catchAsync(async (req: Request, res) => {
  if (!req.actor) throw new AppError(401, 'You are not logged in');
  const query = proofLogQuerySchema.safeParse(req.query);
  if (!query.success) throw new AppError(400, 'Choose sent or issues');
  const { items, meta, kind } = await proofLog(req.actor, query.data);
  sendResponse(res, {
    statusCode: 200,
    success: true,
    message: 'Proof log retrieved',
    data: { kind, items },
    meta,
  });
});
