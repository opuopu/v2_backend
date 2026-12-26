/** ADR 0113: every upload is an image or a PDF of 3 MB at most. Images are made smaller in the browser first. */
export const MAX_FILE_BYTES = 3 * 1024 * 1024;
export const MAX_FILE_TEXT = 'Files can be 3 MB at most';

/** ADR 0103: the proof of Sent to client is one screenshot or PDF. */
export const SENT_PROOF_MAX_BYTES = MAX_FILE_BYTES;
/** Profile and group photos are small; they are also resized on upload (ADR 0028). */
export const AVATAR_MAX_BYTES = 2 * 1024 * 1024;

const IMAGES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'] as const;
/** ADR 0113: images and PDFs only. Word, Excel, CSV, text and zip files are shared as a link instead. */
const IMAGES_AND_PDF = [...IMAGES, 'application/pdf'] as const;

/** What each upload is for, and the file types it accepts. */
export const FILE_PURPOSES = {
  CHAT_ATTACHMENT: IMAGES_AND_PDF,
  AVATAR: [...IMAGES],
  COMPLAINT_DOC: IMAGES_AND_PDF,
  UPDATE_SHEET_ATTACHMENT: IMAGES_AND_PDF,
  ISSUE_SCREENSHOT: [...IMAGES],
  // ADR 0033: My Work items take images and PDFs only.
  WORK_ATTACHMENT: IMAGES_AND_PDF,
  // ADR 0080: files on an issue and the proof given when it is resolved.
  ISSUE_ATTACHMENT: IMAGES_AND_PDF,
  // ADR 0102: a file an order's project type asks for before a Delivery (ADR 0113: a link for source code or zips).
  ORDER_FILE: IMAGES_AND_PDF,
  // ADR 0103: the screenshot Sales adds when it marks a message or delivery as sent to the client.
  SENT_PROOF: IMAGES_AND_PDF,
  // ADR 0123: the file BDT sends with an update, and the proof the holder adds when it is sent.
  BDT_UPDATE_FILE: IMAGES_AND_PDF,
} as const satisfies Record<string, readonly string[]>;

export type FilePurpose = keyof typeof FILE_PURPOSES;
export const PURPOSE_NAMES = Object.keys(FILE_PURPOSES) as [FilePurpose, ...FilePurpose[]];
