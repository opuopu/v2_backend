// Finds contact details (phone numbers, emails, contact links, messenger IDs, street addresses) in WhatsApp client
// messages, so people without confidential access see them masked. Pure functions, no imports.
// Every pattern is anchored at a token start (lookbehind) and uses bounded or non-overlapping repeats, so a run is
// linear in the text length. Regexes are built with new RegExp so the compile target does not limit their syntax.

export type DcContactKind = 'PHONE' | 'EMAIL' | 'ADDRESS' | 'LINK' | 'ID';
export type DcContactSpan = { start: number; end: number; kind: DcContactKind };

export const DC_CONTACT_LABEL: Record<DcContactKind, string> = {
  PHONE: 'Phone hidden',
  EMAIL: 'Email hidden',
  ADDRESS: 'Address hidden',
  LINK: 'Contact link hidden',
  ID: 'Contact ID hidden',
};

/** On equal spans the more specific label wins. */
const PRIORITY: Record<DcContactKind, number> = { EMAIL: 5, PHONE: 4, LINK: 3, ID: 2, ADDRESS: 1 };

const re = (source: string, flags = 'giu'): RegExp => new RegExp(source, flags);

/** Bangla digits ০-৯ become 0-9. Each is one UTF-16 unit, so positions stay the same. */
const asciiDigits = (s: string): string =>
  s.replace(/[\u09E6-\u09EF]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 0x09e6 + 48));

const WORD = String.raw`\p{L}\p{M}\p{N}_`;
const TRAILING_PUNCT = /[.,;:!?)\]}'"]/;

const trimEnd = (text: string, start: number, end: number): number => {
  let e = end;
  while (e > start && TRAILING_PUNCT.test(text[e - 1])) e--;
  return e;
};

// ---------- Links ----------
const LINK_HOST = re(
  String.raw`(?<![${WORD}.\/\-@])(?:https?:\/\/)?(?:www\.)?(?:wa\.me|(?:api|web)\.whatsapp\.com\/send|chat\.whatsapp\.com|whatsapp\.com\/send|t\.me|telegram\.(?:me|dog)|m\.me|join\.skype\.com|invite\.viber\.com)(?![${WORD}\-])[^\s<>"'\x60]*`,
);
const LINK_SCHEME = re(String.raw`(?<![${WORD}])(?:tel|mailto|skype|viber|whatsapp|sms|callto|facetime):(?:\/\/)?[^\s<>"'\x60]+`);

// ---------- Emails ----------
const EMAIL = re(String.raw`(?<![${WORD}.%+\-])(?:mailto:)?[A-Za-z0-9._%+\-]+@[A-Za-z0-9\-]+(?:\.[A-Za-z0-9\-]+)*\.[A-Za-z]{2,}`);
const TLD = 'com|net|org|io|co|bd|me|info|biz|edu|gov|in|uk|us|ca|au|de|xyz|app|dev|ai|live|online|pro';
const AT = String.raw`(?:\s*[\[({<]\s*at\s*[\])}>]\s*|\s+at\s+|\s*@\s*)`;
const DOT = String.raw`(?:\s*[\[({<]\s*dot\s*[\])}>]\s*|\s+dot\s+|\.)`;
const EMAIL_OBFUSCATED = re(
  String.raw`(?<![${WORD}.%+\-])[A-Za-z0-9._%+\-]+${AT}[A-Za-z0-9\-]+(?:${DOT}[A-Za-z0-9\-]+){0,3}${DOT}(?:${TLD})(?![${WORD}])`,
);
const OBFUSCATION_MARK = /[[({<]\s*(?:at|dot)\s*[\])}>]|\s(?:at|dot)\s/i;

// ---------- Labelled messenger IDs ----------
const ID_LABEL =
  String.raw`skype|telegram|tg|insta(?:gram)?|ig|imo|viber|whats\s?app|fb|facebook|messenger|wechat|signal|snapchat|discord|` +
  String.raw`ইমো|হোয়াটসঅ্যাপ|হোয়াটসঅ্যাপ|ফেসবুক|টেলিগ্রাম|স্কাইপ|ভাইবার|ইনস্টাগ্রাম`;
const ID = re(
  String.raw`(?<![${WORD}])(?:${ID_LABEL})(?:[ \t]*(?:id|no|number|username|handle|user|নম্বর))?[ \t]*[:=][ \t]*(\+?\(?\d[\d \t().\-]{4,20}\d|[^\s,;]+)`,
);

// ---------- Phones (run on the ASCII-digit copy) ----------
const PHONE = re(
  String.raw`(?<![${WORD}+#@\/=])(?:\(\s?)?\+?\(?\d[\d \t\u00A0().\-]{6,24}\d(?![${WORD}])`,
);
const PHONE_BD_INNER = /(?<!\d)(?:\+?(?:00)?88[\s.-]?0{0,2}|0)[\s.-]?1[3-9](?:[\s.-]?\d){8}(?!\d)/g;
const BD_MOBILE = /^(?:(?:00)?88)?0{0,2}1[3-9]\d{8}$/;
const DATE_LIKE = /^\d{1,4}[-. /]\d{1,2}[-. /]\d{1,4}$/;
const CURRENCY_BEFORE = /(?:৳|\$|€|£|\btk\.?|\bbdt|\busd|\btaka|\brs\.?)\s*$/i;

const isPhone = (raw: string, before: string): boolean => {
  const digits = raw.replace(/\D/g, '');
  const plus = /^\(?\s?\+/.test(raw);
  const glued = /[\p{L}\p{N}][-.]$/u.test(before); // "INV-2026...", "v1.0..."
  if (digits.length <= 8 && DATE_LIKE.test(raw.trim())) return false;
  if (BD_MOBILE.test(digits) && (plus || !digits.startsWith('1'))) return true;
  if (plus && digits.length >= 8 && digits.length <= 15) return true;
  if (!plus && !glued && digits.startsWith('00') && digits.length - 2 >= 8 && digits.length - 2 <= 15) return true;
  // BD landlines and hotlines: 02-9123456, 09612345678.
  if (!plus && !glued && digits.startsWith('0') && digits.length >= 9 && digits.length <= 11) return !CURRENCY_BEFORE.test(before);
  return false;
};

// ---------- Addresses (run on the ASCII-digit copy) ----------
const BARI = 'বা(?:ড়|ড়)ি';
const ADDRESS_KEYWORD = re(
  String.raw`(?<![${WORD}])(?:(?:house|road|flat|floor|sector|block|lane|avenue|holding|plot|apartment|apt|rd|ave|${BARI}|বাসা|রোড|ফ্ল্যাট|সেক্টর|ব্লক|হোল্ডিং)(?:[ \t]*(?:no|number|num|নং|নম্বর)\.?)?[ \t]*[#:\-.]?[ \t]*|(?:h|r)[ \t]*[#:\-.][ \t]*)\d`,
);
const CITY =
  'dhaka|chittagong|chattogram|sylhet|khulna|rajshahi|barisal|barishal|rangpur|mymensingh|comilla|cumilla|gazipur|narayanganj|bogra|bogura|jessore|jashore|savar|ঢাকা|চট্টগ্রাম|সিলেট|খুলনা|রাজশাহী|বরিশাল|রংপুর|ময়মনসিংহ|গাজীপুর';
const POSTCODE = re(String.raw`(?<![${WORD}])(?:${CITY})[ \t]*[\-–,]?[ \t]*(\d{4})(?![${WORD}])`);
const ADDRESS_LABEL = re(
  String.raw`(?<![${WORD}])(?<!(?:e-?mail|ip|web|mac|wallet)[ \t]?)(?:address|addr|ঠিকানা)[ \t]*[:\-][ \t]*(?=\S)`,
);
const ABBR = new Set(['no', 'rd', 'ave', 'st', 'nr', 'sec', 'blk', 'apt', 'h', 'r', 'flr', 'ft', 'mr', 'mrs', 'dr']);
const SEG_CAP = 240;

/** Where the address phrase ends: line end, or a sentence end that is not "no." / "Rd." or followed by a digit. */
const segmentEnd = (text: string, from: number): number => {
  const limit = Math.min(text.length, from + SEG_CAP);
  let end = limit;
  for (let i = from; i < limit; i++) {
    const c = text[i];
    if (c === '\n' || c === '\r') { end = i; break; }
    if ((c === '.' || c === '!' || c === '?') && (i + 1 >= text.length || /\s/.test(text[i + 1]))) {
      if (c === '.') {
        const word = /\p{L}+$/u.exec(text.slice(Math.max(from, i - 8), i))?.[0]?.toLowerCase();
        if (word && ABBR.has(word)) continue;
        let j = i + 1;
        while (j < text.length && (text[j] === ' ' || text[j] === '\t')) j++;
        if (j < text.length && /\d/.test(text[j])) continue;
      }
      end = i;
      break;
    }
  }
  if (end === limit && limit < text.length && !/\s/.test(text[limit])) {
    while (end > from && !/\s/.test(text[end - 1])) end--; // never cut a word at the cap
  }
  while (end > from && /[\s,;:-]/.test(text[end - 1])) end--;
  return end;
};

/** Where the sentence holding a postcode starts: line start, after a label colon, or after a sentence end. */
const segmentStart = (text: string, to: number): number => {
  const limit = Math.max(0, to - SEG_CAP);
  let start = limit;
  for (let i = to - 1; i >= limit; i--) {
    const c = text[i];
    if (c === '\n' || c === '\r' || c === ':') { start = i + 1; break; }
    if ((c === '.' || c === '!' || c === '?') && i + 1 < to && /\s/.test(text[i + 1])) {
      const word = /\p{L}+$/u.exec(text.slice(Math.max(limit, i - 8), i))?.[0]?.toLowerCase();
      if (c === '.' && word && ABBR.has(word)) continue;
      start = i + 1;
      break;
    }
  }
  if (start === limit && limit > 0 && !/\s/.test(text[limit - 1])) {
    while (start < to && !/\s/.test(text[start])) start++;
  }
  while (start < to && /\s/.test(text[start])) start++;
  return start;
};

const collect = (pattern: RegExp, text: string, fn: (m: RegExpExecArray) => void): void => {
  pattern.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = pattern.exec(text)) !== null) {
    if (m[0].length === 0) { pattern.lastIndex++; continue; }
    fn(m);
  }
};

const merge = (spans: DcContactSpan[]): DcContactSpan[] => {
  const sorted = spans
    .filter((s) => s.end > s.start)
    .sort((a, b) => a.start - b.start || b.end - a.end || PRIORITY[b.kind] - PRIORITY[a.kind]);
  const out: DcContactSpan[] = [];
  for (const s of sorted) {
    const last = out[out.length - 1];
    if (last && s.start < last.end) {
      // Overlap: hide the union, labelled by the longer piece.
      if (s.end - s.start > last.end - last.start) last.kind = s.kind;
      last.end = Math.max(last.end, s.end);
    } else {
      out.push({ ...s });
    }
  }
  return out;
};

/** Contact details in the text, sorted and non-overlapping, positions in the original text. */
export const findContacts = (text: string): DcContactSpan[] => {
  if (typeof text !== 'string' || text.length === 0) return [];
  const norm = asciiDigits(text);
  const spans: DcContactSpan[] = [];
  const add = (start: number, end: number, kind: DcContactKind): void => {
    if (end > start) spans.push({ start, end, kind });
  };

  collect(LINK_HOST, text, (m) => add(m.index, trimEnd(text, m.index, m.index + m[0].length), 'LINK'));
  collect(LINK_SCHEME, text, (m) => add(m.index, trimEnd(text, m.index, m.index + m[0].length), 'LINK'));
  collect(EMAIL, text, (m) => add(m.index, m.index + m[0].length, 'EMAIL'));
  collect(EMAIL_OBFUSCATED, text, (m) => {
    if (OBFUSCATION_MARK.test(m[0])) add(m.index, m.index + m[0].length, 'EMAIL');
  });
  collect(ID, norm, (m) => {
    const value = m[1];
    const start = m.index + m[0].length - value.length;
    add(start, trimEnd(norm, start, m.index + m[0].length), 'ID');
  });
  collect(PHONE, norm, (m) => {
    const raw = m[0];
    const before = norm.slice(Math.max(0, m.index - 8), m.index);
    if (isPhone(raw, before)) {
      add(m.index, m.index + raw.length, 'PHONE');
      return;
    }
    // Several numbers in one run ("01711223344 01811223344"): pick the BD mobiles out of it.
    collect(PHONE_BD_INNER, raw, (n) => add(m.index + n.index, m.index + n.index + n[0].length, 'PHONE'));
  });
  collect(ADDRESS_KEYWORD, norm, (m) => {
    const end = segmentEnd(norm, m.index);
    add(m.index, end, 'ADDRESS');
    ADDRESS_KEYWORD.lastIndex = Math.max(ADDRESS_KEYWORD.lastIndex, end);
  });
  collect(POSTCODE, norm, (m) => {
    const code = Number(m[1]);
    if (code < 1000 || (code >= 1950 && code <= 2099)) return; // a year, not a postcode
    add(segmentStart(norm, m.index), segmentEnd(norm, m.index), 'ADDRESS');
  });
  collect(ADDRESS_LABEL, norm, (m) => {
    const start = m.index + m[0].length;
    add(start, segmentEnd(norm, start), 'ADDRESS');
  });

  return merge(spans);
};

/** For viewers allowed to see contacts: where they are in the original text (for highlighting). */
export const contactSpans = (text: string): DcContactSpan[] => findContacts(text);

/** Replaces each contact with its label. Spans are positioned in the returned text. */
export const maskContacts = (text: string): { text: string; spans: DcContactSpan[] } => {
  if (typeof text !== 'string' || text.length === 0) return { text: typeof text === 'string' ? text : '', spans: [] };
  const found = findContacts(text);
  let out = '';
  let cursor = 0;
  const spans: DcContactSpan[] = [];
  for (const s of found) {
    out += text.slice(cursor, s.start);
    const label = DC_CONTACT_LABEL[s.kind];
    spans.push({ start: out.length, end: out.length + label.length, kind: s.kind });
    out += label;
    cursor = s.end;
  }
  out += text.slice(cursor);
  return { text: out, spans };
};
