import { z } from 'zod';

// ADR 0141 §4-5: pure helpers for the meeting summary (no imports from the app, so they are easy to test):
// the Zoom link key, VTT parsing, splitting a long transcript, the model's JSON, quote checks, masking and the
// red-flag word check that gives the model hints and catches a plain personal request the model left out.

/** The failure reasons a FAILED meeting summary stores as `{"reason": ...}`. */
export const SUMMARY_REASONS = ['NOT_ZOOM', 'NO_TRANSCRIPT', 'TOO_SHORT', 'AI_BUSY', 'FAILED'] as const;
export type SummaryReason = (typeof SUMMARY_REASONS)[number];
export const isSummaryReason = (v: unknown): v is SummaryReason => typeof v === 'string' && (SUMMARY_REASONS as readonly string[]).includes(v);

/** Reads the reason back from a FAILED row's text; anything else is the plain FAILED. */
export const reasonOf = (text: string | null): SummaryReason => {
  if (!text) return 'FAILED';
  try {
    const r = (JSON.parse(text) as { reason?: unknown }).reason;
    return isSummaryReason(r) ? r : 'FAILED';
  } catch {
    return 'FAILED';
  }
};

// ───────────── Zoom link ─────────────

const ZOOM_HOST = /^(?:[a-z0-9-]+\.)*zoom\.(?:us|com)$/i;

/**
 * The part of a Zoom recording link that names the recording: `share/<token>` or `play/<token>`. Host prefixes
 * (us06web.zoom.us vs zoom.us) and query strings (?pwd=, ?startTime=) are ignored. Null when it is not a Zoom
 * recording link.
 */
export const zoomRecordingKey = (link: string | null | undefined): string | null => {
  if (!link) return null;
  let u: URL;
  try {
    u = new URL(link.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || !ZOOM_HOST.test(u.hostname)) return null;
  const m = /^\/rec\/(share|play)\/([^/?#]+)/.exec(u.pathname);
  return m ? `${m[1]}/${m[2]}` : null;
};

export type ZoomRecordingFile = { file_type?: string; file_extension?: string; download_url?: string; play_url?: string; status?: string; recording_type?: string };
export type ZoomMeeting = { uuid?: string; id?: number | string; topic?: string; start_time?: string; duration?: number; share_url?: string; recording_files?: ZoomRecordingFile[] };

/** The listed meeting whose share link (or one of its files' play links) matches the saved link. */
export const matchZoomMeeting = (meetings: ZoomMeeting[], link: string): ZoomMeeting | null => {
  const key = zoomRecordingKey(link);
  if (!key) return null;
  for (const m of meetings) {
    if (zoomRecordingKey(m.share_url) === key) return m;
    if ((m.recording_files ?? []).some((f) => zoomRecordingKey(f.play_url) === key)) return m;
  }
  return null;
};

/** The finished transcript file of a recording, or null. */
export const transcriptFileOf = (m: ZoomMeeting): ZoomRecordingFile | null =>
  (m.recording_files ?? []).find((f) => (f.file_type ?? '').toUpperCase() === 'TRANSCRIPT' && !!f.download_url && (!f.status || f.status === 'completed')) ?? null;

// ───────────── VTT ─────────────

export type TranscriptLine = { speaker: string; time: string; seconds: number; text: string };

const CUE_TIME = /^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})(?:[.,]\d{1,3})?\s*-->/;

export const clock = (s: number): string => {
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.floor(s % 60);
  const mm = String(m).padStart(2, '0');
  const ss = String(sec).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
};

/**
 * Zoom's WEBVTT transcript to lines. A cue's text is "Name: words" (no name gives "Speaker"). Following cues of the
 * same speaker are joined, keeping the first time, so the model gets fewer, longer turns.
 */
export const parseVtt = (vtt: string): TranscriptLine[] => {
  const out: TranscriptLine[] = [];
  const blocks = vtt.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split(/\n{2,}/);
  for (const block of blocks) {
    const rows = block.split('\n').map((r) => r.trim());
    const at = rows.findIndex((r) => CUE_TIME.test(r));
    if (at < 0) continue;
    const t = CUE_TIME.exec(rows[at])!;
    const seconds = Number(t[1] ?? 0) * 3600 + Number(t[2]) * 60 + Number(t[3]);
    const body = rows
      .slice(at + 1)
      .join(' ')
      .replace(/<[^>]+>/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!body) continue;
    const named = /^([^:]{1,60}):\s+(.+)$/.exec(body);
    const speaker = named ? named[1].trim() : 'Speaker';
    const text = named ? named[2].trim() : body;
    const last = out[out.length - 1];
    if (last && last.speaker === speaker) last.text = `${last.text} ${text}`;
    else out.push({ speaker, time: clock(seconds), seconds, text });
  }
  return out;
};

export const lineText = (l: TranscriptLine): string => `${l.speaker} · ${l.time} · ${l.text}`;

/** Fewer words than this (or fewer than 2 turns) is "too short" to summarise. */
export const MIN_TRANSCRIPT_WORDS = 40;
export const isTooShort = (lines: TranscriptLine[]): boolean => lines.length < 2 || lines.reduce((n, l) => n + l.text.split(/\s+/).filter(Boolean).length, 0) < MIN_TRANSCRIPT_WORDS;

// ───────────── Splitting ─────────────

/** About 4 characters per token. */
export const estimateTokens = (s: string): number => Math.ceil(s.length / 4);

/**
 * Splits transcript lines into parts of at most `maxChars` characters each (one line longer than that is cut), so
 * every part's prompt fits the model's per-minute token limit.
 */
export const chunkLines = (lines: string[], maxChars: number): string[] => {
  const parts: string[] = [];
  let cur = '';
  for (const raw of lines) {
    const pieces: string[] = [];
    for (let i = 0; i < raw.length; i += maxChars) pieces.push(raw.slice(i, i + maxChars));
    for (const line of pieces) {
      if (cur && cur.length + 1 + line.length > maxChars) {
        parts.push(cur);
        cur = '';
      }
      cur = cur ? `${cur}\n${line}` : line;
    }
  }
  if (cur) parts.push(cur);
  return parts;
};

// ───────────── The model's answer ─────────────

export const RED_FLAG_TYPES = ['Payment outside Fiverr', 'Personal contact', 'Work off Fiverr'] as const;
export type RedFlagType = (typeof RED_FLAG_TYPES)[number];
export type SpeakerRole = 'Sales' | 'Ops' | 'Client';
export type RedFlag = { type: RedFlagType; time: string; speaker: string; role: SpeakerRole | null; quote: string; why: string };
export type NotFlagged = { time: string; what: string };
export type SummaryAnswer = { summary: string; redFlags: RedFlag[]; notFlagged: NotFlagged[] };

const short = (max: number) => z.string().transform((s) => s.replace(/\s+/g, ' ').trim().slice(0, max));
const flagType = z.string().transform((t): RedFlagType => {
  const s = t.toLowerCase();
  if (/contact|whatsapp|phone|telegram|email|social|number/.test(s)) return 'Personal contact';
  if (/off|outside|move|direct/.test(s) && !/pay/.test(s)) return 'Work off Fiverr';
  return 'Payment outside Fiverr';
});
const answerSchema = z.object({
  summary: z.union([z.string(), z.array(z.string()).transform((a) => a.join(' '))]),
  redFlags: z
    .array(z.object({ type: flagType, time: short(12).default(''), speaker: short(80).default(''), quote: short(400), why: short(240).default('') }).passthrough())
    .default([]),
  notFlagged: z.array(z.object({ time: short(12).default(''), what: short(240) }).passthrough()).default([]),
});

/** The model's JSON (code fences or text around it allowed), checked with zod. Throws when not usable. */
export const parseSummaryAnswer = (text: string): SummaryAnswer => {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('no JSON in the answer');
  const raw = answerSchema.parse(JSON.parse(text.slice(start, end + 1)));
  const summary = raw.summary.replace(/\s+/g, ' ').trim();
  if (!summary) throw new Error('empty summary');
  return {
    summary,
    redFlags: raw.redFlags.filter((f) => f.quote).map((f) => ({ type: f.type, time: f.time, speaker: f.speaker, role: null, quote: f.quote, why: f.why })),
    notFlagged: raw.notFlagged.filter((n) => n.what).map((n) => ({ time: n.time, what: n.what })),
  };
};

/** Lower case, letters and digits only (Bangla marks kept), single spaces. */
export const normalise = (s: string): string =>
  s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ')
    .trim();

const REMOVED = /\[(?:[a-z ]*removed|removed)\]/gi;

/**
 * True when the quote is in the transcript (after normalising). A redaction marker the model copied from the prompt
 * ("[email removed]") stands for any text, so the pieces around it must appear in order.
 */
export const quoteInTranscript = (quote: string, transcriptNorm: string): boolean => {
  const pieces = quote.split(REMOVED).map(normalise).filter(Boolean);
  if (pieces.length === 0) return false;
  let from = 0;
  for (const p of pieces) {
    const at = transcriptNorm.indexOf(p, from);
    if (at < 0) return false;
    from = at + p.length;
  }
  return true;
};

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
/** Digit runs of 6 or more (phone, account, card), spaces, dots, dashes and brackets between allowed. Bangla digits too. */
const LONG_DIGITS = /\+?[0-9০-৯](?:[\s().-]*[0-9০-৯]){5,}/g;

/** Masks emails and long digit runs in a quote; the last 2 digits stay so people can tell numbers apart. */
export const maskQuote = (q: string): string =>
  q
    .replace(EMAIL, (e) => {
      const [local, domain] = e.split('@');
      return `${local.slice(0, 1)}•••@${domain}`;
    })
    .replace(LONG_DIGITS, (run) => {
      const total = (run.match(/[0-9০-৯]/g) ?? []).length;
      let seen = 0;
      return run.replace(/[0-9০-৯]/g, (d) => (++seen > total - 2 ? d : '•'));
    });

// ───────────── Red-flag word check ─────────────

const PAYMENT = /\b(?:bkash|b-kash|nagad|paypal|payoneer|western union|bank|iban|swift|account number|crypto|usdt|bitcoin|btc|binance|zelle|venmo|cash ?app|skrill|stripe)\b|বিকাশ|নগদ|ব্যাংক|টাকা পাঠা|পেমেন্ট/i;
const CONTACT = /\b(?:whats ?app|telegram|viber|skype|discord|instagram|facebook|messenger|linkedin|phone|my number|your number|text me|email me|gmail)\b|হোয়াটস ?অ্যাপ|হোয়াটসঅ্যাপ|ফোন|নাম্বার|নম্বর|টেলিগ্রাম|ইমেইল|ফেসবুক/i;
const OFF_PLATFORM = /\b(?:outside (?:of )?fiverr|off fiverr|without fiverr|skip fiverr|avoid fiverr|fiverr fee|direct deal|work directly|pay directly|pay you directly|leave fiverr)\b|ফাইভারের বাইরে|ফাইবারের বাইরে/i;
const PERSONAL = /\b(?:my|me|personal|private|directly|outside|off fiverr|own account)\b|আমার|আমাকে|পার্সোনাল|ব্যক্তিগত|সরাসরি|বাইরে/i;
const PROJECT = /\b(?:website|site|store|shop|checkout|payment gateway|gateway|integrat\w*|plugin|hosting|cpanel|domain|wordpress|woocommerce|shopify|admin panel|dashboard|login|api|webhook|business email|your (?:site|store|app|website)|the (?:site|store|app|website))\b|ওয়েবসাইট|সাইটে|সাইটের|হোস্টিং|ডোমেইন/i;

export type FlagHint = { type: RedFlagType; context: 'PERSONAL' | 'PROJECT' | 'UNCLEAR' };

/**
 * A word check on one line: does it mention payment, contact or leaving Fiverr, and does it read as personal or as
 * project work? Used as hints for the model, and to catch a plain personal request the model left out.
 */
export const flagHint = (text: string): FlagHint | null => {
  const hasDigits = LONG_DIGITS.test(text);
  LONG_DIGITS.lastIndex = 0;
  const hasEmail = EMAIL.test(text);
  EMAIL.lastIndex = 0;
  const type: RedFlagType | null = OFF_PLATFORM.test(text)
    ? 'Work off Fiverr'
    : PAYMENT.test(text)
      ? 'Payment outside Fiverr'
      : CONTACT.test(text) || hasDigits || hasEmail
        ? 'Personal contact'
        : null;
  if (!type) return null;
  const project = PROJECT.test(text);
  const personal = PERSONAL.test(text) || OFF_PLATFORM.test(text);
  return { type, context: project && !OFF_PLATFORM.test(text) ? 'PROJECT' : personal ? 'PERSONAL' : 'UNCLEAR' };
};

// ───────────── Speakers ─────────────

export type Person = { name: string; role: SpeakerRole };

/** Best-effort: a Zoom display name to Sales / Ops / Client, by full name, then by first name. */
export const roleOf = (speaker: string, people: Person[]): SpeakerRole | null => {
  const s = normalise(speaker);
  if (!s) return null;
  const exact = people.find((p) => normalise(p.name) === s);
  if (exact) return exact.role;
  const first = s.split(' ')[0];
  const byFirst = people.filter((p) => normalise(p.name).split(' ')[0] === first);
  return byFirst.length === 1 ? byFirst[0].role : null;
};

/** Model speaker text ("Rahim (Sales)") back to the plain Zoom name. */
const plainSpeaker = (s: string) => s.replace(/\s*\((?:sales|ops|operation|client)\)\s*$/i, '').trim();

// ───────────── Final checks and joining parts ─────────────

/**
 * Keeps only red flags whose quote is in the transcript, masks them, sets the speaker's role, drops repeats, and adds
 * a plain personal request (word check) the model neither flagged nor listed as project work.
 */
export const checkAnswer = (parts: SummaryAnswer[], lines: TranscriptLine[], people: Person[]): { redFlags: RedFlag[]; notFlagged: NotFlagged[] } => {
  const transcriptNorm = normalise(lines.map((l) => l.text).join(' '));
  const seen = new Set<string>();
  const redFlags: RedFlag[] = [];
  const notFlagged: NotFlagged[] = [];
  const seenNot = new Set<string>();
  for (const p of parts) {
    for (const f of p.redFlags) {
      if (!quoteInTranscript(f.quote, transcriptNorm)) continue;
      const key = normalise(f.quote);
      if (seen.has(key)) continue;
      seen.add(key);
      const speaker = plainSpeaker(f.speaker);
      redFlags.push({ ...f, speaker, role: roleOf(speaker, people), quote: maskQuote(f.quote) });
    }
    for (const n of p.notFlagged) {
      const key = normalise(n.what);
      if (seenNot.has(key)) continue;
      seenNot.add(key);
      notFlagged.push({ time: n.time, what: maskQuote(n.what) });
    }
  }
  const covered = (l: TranscriptLine) => {
    const t = normalise(l.text);
    return [...seen].some((q) => t.includes(q) || q.includes(t)) || notFlagged.some((n) => n.time && n.time === l.time);
  };
  for (const l of lines) {
    const hint = flagHint(l.text);
    if (!hint || hint.context !== 'PERSONAL' || covered(l)) continue;
    const role = roleOf(l.speaker, people);
    redFlags.push({ type: hint.type, time: l.time, speaker: l.speaker, role, quote: maskQuote(l.text.slice(0, 400)), why: 'Found by the portal word check: asks for or shares this outside Fiverr.' });
    seen.add(normalise(l.text));
  }
  redFlags.sort((a, b) => a.time.localeCompare(b.time, 'en', { numeric: true }));
  return { redFlags, notFlagged };
};

export type StoredSummary = { summary: string; redFlags: RedFlag[]; notFlagged: NotFlagged[]; durationMin: number | null };

/** The stored text of an OK meeting summary, read back. Null when it is not one. */
export const readStoredSummary = (text: string | null): StoredSummary | null => {
  if (!text) return null;
  try {
    const v = JSON.parse(text) as StoredSummary;
    return typeof v.summary === 'string' && Array.isArray(v.redFlags) && Array.isArray(v.notFlagged) ? { ...v, durationMin: typeof v.durationMin === 'number' ? v.durationMin : null } : null;
  } catch {
    return null;
  }
};
