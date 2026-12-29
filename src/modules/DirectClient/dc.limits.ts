// ADR 0140 §8: WhatsApp Cloud API limits for what we send, and for what we download. One source for T-417 and T-418.
// Checked against Meta's docs on 2026-12-29:
//   Media types and sizes: https://developers.facebook.com/docs/whatsapp/cloud-api/reference/media
//   Text body, max 4096 characters: https://developers.facebook.com/docs/whatsapp/cloud-api/messages/text-messages
// Images 5 MB (JPEG, PNG, static WebP; 8-bit RGB/RGBA), audio 16 MB (OGG with the OPUS codec only), video 16 MB,
// documents 100 MB. Stickers (WebP, 100 KB static / 500 KB animated) are received only, never sent.

export const DC_TEXT_MAX = 4096;
export const DC_MAX_ATTACHMENTS = 10;
/** A media caption; Meta documents 1024 characters. A longer text goes out as its own message first. */
export const DC_CAPTION_MAX = 1024;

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
  { mime: 'image/webp', maxBytes: IMAGE, kind: 'image' },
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

/** Largest inbound file we download (documents, Meta's largest type). */
export const DC_INBOUND_MAX_BYTES = DOCUMENT;

/** Kinds that carry a caption (audio does not). */
export const DC_CAPTION_KINDS: ReadonlySet<DcFileKind> = new Set(['image', 'video', 'document']);

const mb = (n: number) => `${Math.round(n / MB)} MB`;

/** The limit for a MIME type ("; codecs=opus" and case ignored), or null when WhatsApp does not take it. */
export const dcFileLimit = (mimeType: string): DcFileLimit | null => {
  const m = mimeType.split(';')[0].trim().toLowerCase();
  return DC_FILE_LIMITS.find((l) => l.mime === m) ?? null;
};

/** Null when WhatsApp takes the file; otherwise the message that says which limit it breaks. */
export const dcFileProblem = (mimeType: string, size: number): string | null => {
  const limit = dcFileLimit(mimeType);
  if (!limit) return 'WhatsApp does not take this file type';
  if (size <= 0) return 'The file is empty';
  if (size > limit.maxBytes) return `WhatsApp takes ${limit.kind} files up to ${mb(limit.maxBytes)}`;
  return null;
};
