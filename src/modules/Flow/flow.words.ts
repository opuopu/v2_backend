import type { Request } from 'express';
import { z } from 'zod';
import type { Prisma } from '../../../generated/prisma/client';
import { isSuperAdmin } from '../../authz/rules';
import type { Actor } from '../../authz/types';
import AppError from '../../errors/AppError';
import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';

// ADR 0102 §7: restricted words. An Operation Draft or Delivery (and an edit of one) is refused while its text holds
// a word from the list, an email address or a phone number. The list is one app setting, edited by a Super Admin.

type Db = Pick<Prisma.TransactionClient, 'appSetting'>;

export const RESTRICTED_WORDS_KEY = 'flow.restrictedWords';
export const DEFAULT_RESTRICTED_WORDS: readonly string[] = [
  'whatsapp', 'telegram', 'skype', 'email', 'gmail', 'phone number', 'call me', 'paypal', 'payoneer', 'bank transfer', 'outside fiverr', 'outside upwork', 'pay directly',
];
export const EMAIL_FOUND = 'an email address';
export const PHONE_FOUND = 'a phone number';
export const restrictedMessage = (found: string[]) => `Remove these before you send it: ${found.join(', ')}.`;

const MAX_WORDS = 200;
const MAX_WORD_LENGTH = 60;

const clean = (list: unknown[]): string[] => [
  ...new Set(list.filter((w): w is string => typeof w === 'string').map((w) => w.toLowerCase().replace(/\s+/g, ' ').trim()).filter((w) => w.length > 0 && w.length <= MAX_WORD_LENGTH)),
].slice(0, MAX_WORDS);

/** The saved list; the default list until a Super Admin saves one. A saved empty list stays empty. */
export const getRestrictedWords = async (db: Db = prisma): Promise<string[]> => {
  const row = await db.appSetting.findUnique({ where: { key: RESTRICTED_WORDS_KEY }, select: { value: true } });
  return Array.isArray(row?.value) ? clean(row.value) : [...DEFAULT_RESTRICTED_WORDS];
};

// ───────────────────────── Detection (pure) ─────────────────────────

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Whole word or phrase, any case: "email" is found in "my email is", never in "emailing". */
const wordRe = (word: string) => new RegExp(`(?<![a-z0-9])${escapeRe(word).replace(/ /g, '\\s+')}(?![a-z0-9])`, 'i');

const URL_RE = /(?:https?:\/\/|www\.)\S+/gi;
const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/i;
// Numbers that are not phone numbers, taken out before looking for one.
const NOT_PHONES: RegExp[] = [
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, // ids
  /\b\d{4}[-/.]\d{1,2}[-/.]\d{1,2}\b/g, // 2026-12-18
  /\b\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}\b/g, // 18/12/2026
  /\b\d{1,2}:\d{2}(?::\d{2})?\b/g, // 10:30
  /(?:[$€£৳]|\b(?:usd|bdt|eur|gbp|tk|rs)\.?)\s*\d[\d,]*(?:\.\d+)?/gi, // $1,200.50
  /\d[\d,]*(?:\.\d+)?\s*(?:%|(?:usd|bdt|eur|gbp|tk|taka|dollars?|px|kb|mb|gb|ms)\b)/gi, // 1200 USD, 50%
  /(?:#|\b(?:order|invoice|ticket|ref|id)\b\.?\s*(?:number|no\.?|id)?\s*[:#-]?\s*)\d[\d-]*/gi, // order 1234567890, #1234567890
];
// Digits with spaces, dots, dashes or brackets between them, not part of a longer word or number.
const PHONE_RE = /(?<![\w#/])(?<!\w[-.])\+?\(?\d(?:[\s().-]{0,2}\d){6,14}(?![-.]?\d)(?![a-z_])/gi;

const hasPhone = (text: string): boolean => {
  for (const m of text.matchAll(PHONE_RE)) {
    const digits = m[0].replace(/\D/g, '').length;
    // With a leading + it is a number from 8 digits; without one from 10, so short counts and sizes pass.
    if (digits <= 15 && digits >= (m[0].startsWith('+') ? 8 : 10)) return true;
  }
  return false;
};

/**
 * What the text holds that may not be sent: the listed words found (as listed), then "an email address" and
 * "a phone number". Web addresses, dates, prices, order numbers and anything in `allow` are never read as a phone
 * number or an email address. Pure.
 */
export const findRestricted = (text: string, words: readonly string[], allow: readonly string[] = []): string[] => {
  const found = clean([...words]).filter((w) => wordRe(w).test(text));
  let rest = text.replace(URL_RE, ' ');
  if (EMAIL_RE.test(rest)) found.push(EMAIL_FOUND);
  for (const a of allow) if (a.trim().length >= 4) rest = rest.split(a.trim()).join(' ');
  for (const re of NOT_PHONES) rest = rest.replace(re, ' ');
  if (hasPhone(rest)) found.push(PHONE_FOUND);
  return found;
};

/**
 * Refuses the text (422, naming what was found) when it holds a restricted word, an email address or a phone number.
 * The project's own order numbers are never read as phone numbers.
 */
export const requireCleanText = async (text: string, projectId?: string): Promise<void> => {
  if (!text.trim()) return;
  const [words, orders] = await Promise.all([
    getRestrictedWords(),
    projectId ? prisma.order.findMany({ where: { projectId }, select: { orderNumber: true, orderKey: true }, take: 200 }) : Promise.resolve([]),
  ]);
  const found = findRestricted(text, words, orders.flatMap((o) => [o.orderNumber, o.orderKey]).filter((x): x is string => !!x));
  if (found.length) throw new AppError(422, restrictedMessage(found));
};

// ───────────────────────── Settings ─────────────────────────

export const restrictedWordsSchema = z.object({ words: z.array(z.string().max(MAX_WORD_LENGTH, `A word can have ${MAX_WORD_LENGTH} letters at most`)).max(MAX_WORDS, `The list can have ${MAX_WORDS} words at most`) }).strict();

/** Super Admin only; the change is in the audit log. */
export const setRestrictedWords = async (actor: Actor, list: string[]): Promise<{ words: string[] }> => {
  if (!isSuperAdmin(actor)) throw new AppError(403, 'Only a Super Admin can change this.');
  const words = clean(list);
  await prisma.$transaction(async (tx) => {
    const before = await getRestrictedWords(tx);
    await tx.appSetting.upsert({ where: { key: RESTRICTED_WORDS_KEY }, create: { key: RESTRICTED_WORDS_KEY, value: words, updatedById: actor.id }, update: { value: words, updatedById: actor.id } });
    if (JSON.stringify(before) !== JSON.stringify(words)) {
      await writeAudit(tx, { entity: 'APP_SETTING', entityId: RESTRICTED_WORDS_KEY, action: 'UPDATE', actorId: actor.id, changes: { value: [before, words] } });
    }
  });
  return { words };
};

const actorOf = (req: Request): Actor => {
  if (!req.actor) throw new AppError(401, 'You are not logged in');
  return req.actor;
};

/** GET /flow/restricted-words */
export const getRestrictedWordsHandler = catchAsync(async (req: Request, res) => {
  actorOf(req);
  sendResponse(res, { statusCode: 200, success: true, message: 'Restricted words', data: { words: await getRestrictedWords() } });
});

/** PUT /flow/restricted-words { words } */
export const setRestrictedWordsHandler = catchAsync(async (req: Request, res) => {
  const data = await setRestrictedWords(actorOf(req), restrictedWordsSchema.parse(req.body ?? {}).words);
  sendResponse(res, { statusCode: 200, success: true, message: 'Restricted words saved', data });
});
