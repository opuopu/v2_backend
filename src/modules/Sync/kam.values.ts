// Pure readers for the text cells of the KAM sheet. Each returns null when the cell cannot be read.
// Assumptions are listed in docs/04-architecture/kam-sync-spec.md (questions K-2 and K-3).

export const PROJECT_STATUSES = ['NRA', 'WIP', 'DELIVERED', 'REVISION', 'ISSUES', 'CANCELLED', 'MAINTENANCE'] as const;
export type ProjectStatusValue = (typeof PROJECT_STATUSES)[number];

export const readStatus = (text: string): ProjectStatusValue | null => {
  const key = text.trim().toUpperCase().replace('CANCELED', 'CANCELLED');
  return (PROJECT_STATUSES as readonly string[]).includes(key) ? (key as ProjectStatusValue) : null;
};

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

type Ymd = { y: number; m: number; d: number };

const validYmd = ({ y, m, d }: Ymd): Ymd | null => {
  if (m < 1 || m > 12 || d < 1 || d > 31 || y < 1900 || y > 2200) return null;
  const check = new Date(Date.UTC(y, m - 1, d));
  return check.getUTCMonth() === m - 1 && check.getUTCDate() === d ? { y, m, d } : null;
};

const fullYear = (text: string): number => (text.length === 2 ? 2000 + Number(text) : Number(text));

/** Reads 2026-11-26, 11/26/2026 (month first; 26/11/2026 also works), 26-Nov-2026 and "26 November 2026". */
const readYmd = (text: string): Ymd | null => {
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(text);
  if (m) return validYmd({ y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) });
  m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4}|\d{2})$/.exec(text);
  if (m) {
    // The sheet uses US-style dates (11/26/2026). A number above 12 settles which one is the day;
    // an ambiguous pair such as 5/1/2026 is read month first, as in the sheet.
    const a = Number(m[1]);
    const b = Number(m[2]);
    return a > 12 ? validYmd({ y: fullYear(m[3]), m: b, d: a }) : validYmd({ y: fullYear(m[3]), m: a, d: b });
  }
  m = /^(\d{1,2})[ -]([A-Za-z]{3})[a-z]*[ ,-]+(\d{4})$/.exec(text);
  if (m) {
    const month = MONTHS.indexOf(m[2].toLowerCase()) + 1;
    return month ? validYmd({ y: Number(m[3]), m: month, d: Number(m[1]) }) : null;
  }
  return null;
};

/** A calendar date as a UTC midnight, for a date-only column. */
export const readDate = (text: string): Date | null => {
  const ymd = readYmd(text.trim());
  return ymd ? new Date(Date.UTC(ymd.y, ymd.m - 1, ymd.d)) : null;
};

const DHAKA_OFFSET_HOURS = 6;

/** A date with an optional time ("26 November 2026 at 06:30:00 PM", "26/11/2026 18:30"), read as Asia/Dhaka (UTC+6, no daylight saving) and returned as a UTC instant. */
export const readDhakaDateTime = (text: string): Date | null => {
  const match = /^(.*?)(?:(?:[ T]+|\s+at\s+)(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AaPp][Mm])?)?$/i.exec(text.trim());
  if (!match) return null;
  const ymd = readYmd(match[1].trim());
  if (!ymd) return null;
  let hour = match[2] ? Number(match[2]) : 0;
  const minute = match[3] ? Number(match[3]) : 0;
  const second = match[4] ? Number(match[4]) : 0;
  const meridiem = match[5]?.toLowerCase();
  if (meridiem) {
    if (hour < 1 || hour > 12) return null;
    hour = (hour % 12) + (meridiem === 'pm' ? 12 : 0);
  }
  if (hour > 23 || minute > 59 || second > 59) return null;
  return new Date(Date.UTC(ymd.y, ymd.m - 1, ymd.d, hour - DHAKA_OFFSET_HOURS, minute, second));
};

/** "$1,250.50", "1250" and "USD 1,250" all give cents. Negative or unreadable values give null. */
export const readCents = (text: string): bigint | null => {
  const cleaned = text.replace(/[^0-9.-]/g, '');
  if (!/^\d+(\.\d+)?$/.test(cleaned)) return null;
  return BigInt(Math.round(Number(cleaned) * 100));
};
