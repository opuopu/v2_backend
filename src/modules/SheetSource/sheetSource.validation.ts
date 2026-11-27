import { z } from 'zod';

const SHEET_ID = /^[A-Za-z0-9_-]{20,100}$/;

// Accepts a Google Sheets link or the bare spreadsheet id and returns the id.
export const spreadsheetIdFrom = (value: string): string | null => {
  const text = value.trim();
  if (SHEET_ID.test(text)) return text;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.hostname !== 'docs.google.com') return null;
  const match = /^\/spreadsheets\/d\/([A-Za-z0-9_-]{20,100})(?:\/|$)/.exec(url.pathname);
  return match ? match[1] : null;
};

export const createSheetSourceBodySchema = z.object({
  // "2026-12"
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use the format YYYY-MM'),
  // Left out when the same spreadsheet is used again: only the tab changes each month.
  sheetLink: z
    .string()
    .trim()
    .max(500)
    .refine((v) => v === '' || spreadsheetIdFrom(v) !== null, { message: 'Use a Google Sheets link' })
    .optional(),
  tabName: z.string().trim().min(1).max(200),
});

export type CreateSheetSourceInput = z.infer<typeof createSheetSourceBodySchema>;
