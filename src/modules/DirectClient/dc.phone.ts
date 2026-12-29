import { parsePhoneNumberFromString, type CountryCode, type PhoneNumber } from 'libphonenumber-js/max';
import type { Prisma } from '../../../generated/prisma/client';
import type { DcRoles } from './dc.roles';

// ADR 0140 §4: one server function for check-number, create and edit. Only E.164 is stored.

export const DEFAULT_COUNTRY = 'BD';
const OK_TYPES = new Set(['MOBILE', 'FIXED_LINE_OR_MOBILE', 'FIXED_LINE']);

export type DcPhoneInput = { country?: string | null; number: string } | { raw: string };

export type DcPhoneResult =
  | { valid: true; e164: string; country: string; countryName: string }
  | { valid: false; e164: null; country: string | null; countryName: string | null; error: string };

export const ADD_COUNTRY_CODE = 'Add the country code';
export const notValidFor = (countryName: string) => `This is not a valid number for ${countryName}`;
export const alreadyBelongs = (label: string) => `This number already belongs to ${label}`;

const regionNames = new Intl.DisplayNames(['en'], { type: 'region' });
export const countryNameOf = (code: string): string => {
  try {
    return regionNames.of(code) ?? code;
  } catch {
    return code;
  }
};

/** A paste that starts with + or 00 carries its own country code. */
const international = (s: string): string | null => {
  const t = s.trim();
  if (t.startsWith('+')) return t;
  if (t.startsWith('00')) return `+${t.slice(2)}`;
  return null;
};

const countryOf = (n: PhoneNumber | undefined): string | null => n?.country ?? n?.getPossibleCountries()[0] ?? null;

const fail = (country: string | null, error: string): DcPhoneResult => ({
  valid: false,
  e164: null,
  country,
  countryName: country ? countryNameOf(country) : null,
  error,
});

export const parseDcPhone = (input: DcPhoneInput): DcPhoneResult => {
  const text = 'raw' in input ? input.raw : input.number;
  if (typeof text !== 'string' || !text.trim()) return fail(null, ADD_COUNTRY_CODE);
  const intl = international(text);
  let parsed: PhoneNumber | undefined;
  let country: string | null;
  if (intl) {
    parsed = parsePhoneNumberFromString(intl);
    country = countryOf(parsed);
    if (!parsed || !country) return fail(null, ADD_COUNTRY_CODE);
  } else {
    // A bare paste has no country; the form sends the picked country (BD by default).
    if ('raw' in input) return fail(null, ADD_COUNTRY_CODE);
    country = (input.country || DEFAULT_COUNTRY).toUpperCase();
    parsed = parsePhoneNumberFromString(text, country as CountryCode);
    if (!parsed) return fail(country, notValidFor(countryNameOf(country)));
    country = parsed.country ?? country;
  }
  const type = parsed.getType();
  if (!parsed.isValid() || !type || !OK_TYPES.has(type)) return fail(country, notValidFor(countryNameOf(country)));
  return { valid: true, e164: parsed.number, country, countryName: countryNameOf(country) };
};

/** WhatsApp sends the sender as digits without "+". Returns E.164 and the country, or null when it does not parse. */
export const fromWaId = (waId: string): { e164: string; country: string | null } | null => {
  const digits = String(waId).replace(/\D/g, '');
  if (!digits) return null;
  const n = parsePhoneNumberFromString(`+${digits}`);
  return n ? { e164: n.number, country: countryOf(n) } : null;
};

/** "+1 415 •••• 2201": the country code and the first digits stay, the middle is hidden, the last four show. */
export const maskNumber = (e164: string | null | undefined): string | null => {
  if (!e164) return null;
  const n = parsePhoneNumberFromString(e164);
  const cc = n?.countryCallingCode ?? '';
  const national = n ? String(n.nationalNumber) : e164.replace(/\D/g, '');
  const tailLen = national.length >= 8 ? 4 : 2;
  const headLen = Math.max(0, Math.min(3, national.length - tailLen - 3));
  const head = national.slice(0, headLen);
  const tail = national.slice(-tailLen);
  return [cc ? `+${cc}` : null, head || null, '••••', tail].filter(Boolean).join(' ');
};

export type DcCheckResult = {
  valid: boolean;
  e164: string | null;
  country: string | null;
  countryName: string | null;
  error?: string;
  duplicate?: { clientId: string; label: string };
};

/** The duplicate label: the client name for roles that may see names, otherwise the project name. */
export const duplicateLabel = (roles: Pick<DcRoles, 'maySeeNames'>, c: { name: string; projectName: string | null }): string =>
  roles.maySeeNames ? c.name : (c.projectName ?? 'Client');

/**
 * `POST /direct-clients/check-number`, create and edit all run this. `excludeClientId` skips the client being edited.
 */
export const checkDcNumber = async (
  db: Pick<Prisma.TransactionClient, 'directClient'>,
  roles: Pick<DcRoles, 'maySeeNames'>,
  input: DcPhoneInput,
  excludeClientId?: string,
): Promise<DcCheckResult> => {
  const r = parseDcPhone(input);
  if (!r.valid) return { valid: false, e164: null, country: r.country, countryName: r.countryName, error: r.error };
  const dup = await db.directClient.findUnique({ where: { whatsappNumber: r.e164 }, select: { id: true, name: true, projectName: true } });
  if (dup && dup.id !== excludeClientId) {
    const label = duplicateLabel(roles, dup);
    return { valid: false, e164: r.e164, country: r.country, countryName: r.countryName, error: alreadyBelongs(label), duplicate: { clientId: dup.id, label } };
  }
  return { valid: true, e164: r.e164, country: r.country, countryName: r.countryName };
};
