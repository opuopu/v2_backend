// ADR 0140 §8: WhatsApp Cloud API limits for what we send (Meta "Supported media types", checked 2026-12).
// T-418 reads the same table when it uploads media to Meta.

export const DC_TEXT_MAX = 4096;
export const DC_MAX_ATTACHMENTS = 10;

export type DcFileKind = 'image' | 'document' | 'audio' | 'video';
export type DcFileLimit = { mime: string; maxBytes: number; kind: DcFileKind };

const MB = 1024 * 1024;
const IMAGE = 5 * MB;
const DOCUMENT = 100 * MB;
const AUDIO = 16 * MB;
const VIDEO = 16 * MB;

export const DC_FILE_LIMITS: DcFileLimit[] = [
  { mime: 'image/jpeg', maxBytes: IMAGE, kind: 'image' },
  { mime: 'image/png', maxBytes: IMAGE, kind: 'image' },
  { mime: 'application/pdf', maxBytes: DOCUMENT, kind: 'document' },
  { mime: 'text/plain', maxBytes: DOCUMENT, kind: 'document' },
  { mime: 'application/msword', maxBytes: DOCUMENT, kind: 'document' },
  { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', maxBytes: DOCUMENT, kind: 'document' },
  { mime: 'application/vnd.ms-excel', maxBytes: DOCUMENT, kind: 'document' },
  { mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', maxBytes: DOCUMENT, kind: 'document' },
  { mime: 'application/vnd.ms-powerpoint', maxBytes: DOCUMENT, kind: 'document' },
  { mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', maxBytes: DOCUMENT, kind: 'document' },
  { mime: 'audio/aac', maxBytes: AUDIO, kind: 'audio' },
  { mime: 'audio/amr', maxBytes: AUDIO, kind: 'audio' },
  { mime: 'audio/mpeg', maxBytes: AUDIO, kind: 'audio' },
  { mime: 'audio/mp4', maxBytes: AUDIO, kind: 'audio' },
  { mime: 'audio/ogg', maxBytes: AUDIO, kind: 'audio' },
  { mime: 'video/mp4', maxBytes: VIDEO, kind: 'video' },
  { mime: 'video/3gpp', maxBytes: VIDEO, kind: 'video' },
];

const mb = (n: number) => `${Math.round(n / MB)} MB`;

/** Null when WhatsApp takes the file; otherwise the message that says which limit it breaks. */
export const dcFileProblem = (mimeType: string, size: number): string | null => {
  const limit = DC_FILE_LIMITS.find((l) => l.mime === mimeType);
  if (!limit) return 'WhatsApp does not take this file type';
  if (size <= 0) return 'The file is empty';
  if (size > limit.maxBytes) return `WhatsApp takes ${limit.kind} files up to ${mb(limit.maxBytes)}`;
  return null;
};
