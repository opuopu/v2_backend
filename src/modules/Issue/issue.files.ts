import { z } from 'zod';
import type { Prisma } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import { stripTags } from '../../lib/sanitize';
import { MAX_FILE_BYTES, MAX_FILE_TEXT } from '../File/file.constant';
import { parseKey } from '../File/file.service';

// ADR 0080: files on an issue. Raised with the issue (at least one), or given as proof when it is resolved (at least one
// image, with the note). Each file is uploaded first through POST /files/upload-url with purpose ISSUE_ATTACHMENT.

export const ISSUE_FILES_MAX = 10;
// ADR 0084: proof is at least one file of any allowed kind (image, PDF, Word, Excel, text).
export const PROOF_IMAGE_NEEDED = 'Add a screenshot or a file as proof to resolve this issue';
/** ADR 0103: whoever raises an issue shows it. */
export const ISSUE_FILE_NEEDED = 'Add a screenshot or a PDF of the issue';
export const NOT_AN_UPLOAD = 'The attachment is not a valid upload';

export const issueFileSchema = z.object({
  key: z.string().min(1).max(500),
  name: z.string().trim().min(1).max(200),
  contentType: z.string().max(150),
  size: z
    .number()
    .int()
    .positive()
    .max(MAX_FILE_BYTES, MAX_FILE_TEXT),
});
export const issueFilesSchema = z.array(issueFileSchema).max(ISSUE_FILES_MAX).optional().default([]);
export type IssueFile = z.infer<typeof issueFileSchema>;

export const isImage = (contentType: string): boolean => contentType.startsWith('image/');

/** Every file must be the caller's own ISSUE_ATTACHMENT upload. */
export const checkIssueFiles = (actorId: string, files: IssueFile[]): void => {
  for (const f of files) {
    const key = parseKey(f.key);
    if (!key || key.purpose !== 'ISSUE_ATTACHMENT' || key.uploaderId !== actorId) throw new AppError(400, NOT_AN_UPLOAD);
  }
};

export const saveIssueFiles = async (tx: Prisma.TransactionClient, issueId: string, actorId: string, files: IssueFile[], activityId?: bigint): Promise<void> => {
  if (files.length === 0) return;
  await tx.issueAttachment.createMany({
    data: files.map((f) => ({
      issueId,
      activityId: activityId ?? null,
      key: f.key,
      name: stripTags(f.name),
      contentType: f.contentType,
      size: f.size,
      uploadedById: actorId,
    })),
  });
};

/** For list and detail rows: the issue's files, the proof ones marked. */
export const issueFilesSelect = {
  orderBy: { createdAt: 'asc' },
  select: {
    key: true,
    name: true,
    contentType: true,
    size: true,
    activityId: true,
  },
} as const;

export const presentFiles = (
  rows: {
    key: string;
    name: string;
    contentType: string;
    size: number;
    activityId: bigint | null;
  }[],
) =>
  rows.map((r) => ({
    key: r.key,
    name: r.name,
    contentType: r.contentType,
    size: r.size,
    proof: r.activityId !== null,
  }));
