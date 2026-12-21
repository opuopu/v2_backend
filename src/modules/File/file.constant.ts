export const MAX_FILE_BYTES = 25 * 1024 * 1024;

/** ADR 0103: the proof of Sent to client is one screenshot or PDF. */
export const SENT_PROOF_MAX_BYTES = 3 * 1024 * 1024;
/** Profile and group photos are small; they are also resized on upload (ADR 0028). */
export const AVATAR_MAX_BYTES = 2 * 1024 * 1024;

const IMAGES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'] as const;
const DOCUMENTS = [
  'application/pdf',
  'text/plain',
  'text/csv',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
] as const;

/** What each upload is for, and the file types it accepts. Later tasks add purposes here. */
export const FILE_PURPOSES = {
  CHAT_ATTACHMENT: [...IMAGES, ...DOCUMENTS],
  AVATAR: [...IMAGES],
  COMPLAINT_DOC: [...IMAGES, ...DOCUMENTS],
  UPDATE_SHEET_ATTACHMENT: [...IMAGES, ...DOCUMENTS],
  ISSUE_SCREENSHOT: [...IMAGES],
  // ADR 0033: My Work items take images and PDFs only.
  WORK_ATTACHMENT: [...IMAGES, 'application/pdf'],
  // ADR 0080: files on an issue and the proof given when it is resolved.
  ISSUE_ATTACHMENT: [...IMAGES, ...DOCUMENTS],
  // ADR 0102: a file an order's project type asks for before a Delivery (source code, design file, report).
  ORDER_FILE: [...IMAGES, ...DOCUMENTS, 'application/zip', 'application/x-zip-compressed'],
  // ADR 0103: the screenshot Sales adds when it marks a message or delivery as sent to the client.
  SENT_PROOF: [...IMAGES, 'application/pdf'],
} as const satisfies Record<string, readonly string[]>;

export type FilePurpose = keyof typeof FILE_PURPOSES;
export const PURPOSE_NAMES = Object.keys(FILE_PURPOSES) as [FilePurpose, ...FilePurpose[]];
