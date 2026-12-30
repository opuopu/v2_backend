import { randomBytes } from 'crypto';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { parseDcPhone, type DcPhoneInput } from '../DirectClient/dc.phone';
import { getDcSettings } from './wa.automation';
import { getWaConfigRow, loadWaCredentials, WA_CONFIG_ID, type WaCredentials } from './wa.config';
import { encryptSecret, hasSecretsKey, last4 } from './wa.crypto';
import { graphErrorText, graphPhoneNumber, graphSendMessage, graphTemplateExamples } from './wa.graph';
import { syncTemplates } from './wa.templates';

// ADR 0140 §11: Settings › WhatsApp (Super Admin only). Secrets are never returned (only set and last4) or logged.

export type WaSettingsInput = { accessToken?: string; appSecret?: string; phoneNumberId?: string; wabaId?: string };

const KEY_MISSING = 'Set WA_SECRETS_KEY on the server before saving WhatsApp keys';

const view = async (webhookUrl: string) => {
  const r = await getWaConfigRow();
  const secret = (enc: string | null, l4: string | null) => ({ set: !!enc, last4: enc ? l4 : null });
  return {
    webhookUrl,
    accessToken: secret(r.accessTokenEnc, r.accessTokenLast4),
    appSecret: secret(r.appSecretEnc, r.appSecretLast4),
    verifyToken: secret(r.verifyTokenEnc, r.verifyTokenLast4),
    phoneNumberId: r.phoneNumberId,
    wabaId: r.wabaId,
    displayNumber: r.displayNumber,
    live: !!(r.accessTokenEnc && r.appSecretEnc && r.verifyTokenEnc && r.phoneNumberId && r.lastCheckOk && hasSecretsKey()),
    lastCheck: r.lastCheckAt ? { at: r.lastCheckAt.toISOString(), ok: !!r.lastCheckOk, error: r.lastCheckError } : null,
    secretsKeyMissing: !hasSecretsKey(),
    testTemplate: await testTemplate().then((t) => (t ? { name: t.name, language: t.language } : null)),
  };
};

export const NO_APPROVED_TEMPLATE = 'No approved template yet — approve one in WhatsApp Manager, then Sync templates.';

const noVariables = (t: { variables: unknown }) => Array.isArray(t.variables) && t.variables.length === 0;

/**
 * The template a test message uses: the restart template when it is approved and has no variables, otherwise the
 * first approved template without variables (by name). With none of those, the restart template when approved, else
 * the first approved one: its variables are filled with Meta's examples (see testParameters). Null only when no
 * template is approved; Meta's sample is never used.
 */
const testTemplate = async () => {
  const settings = await getDcSettings();
  const restart = settings.restartTemplateId ? await prisma.waTemplate.findUnique({ where: { id: settings.restartTemplateId } }) : null;
  const restartOk = restart && restart.status === 'APPROVED' ? restart : null;
  if (restartOk && noVariables(restartOk)) return restartOk;
  const approved = await prisma.waTemplate.findMany({ where: { status: 'APPROVED' }, orderBy: [{ name: 'asc' }, { language: 'asc' }] });
  return approved.find(noVariables) ?? restartOk ?? approved[0] ?? null;
};

/** Body parameters for a test send: Meta's example for each variable, or "Test" when Meta gives none. */
const testParameters = async (creds: WaCredentials, tpl: { metaId: string; variables: unknown }) => {
  const names = Array.isArray(tpl.variables) ? (tpl.variables as unknown[]).map(String) : [];
  if (!names.length) return [];
  const examples = await graphTemplateExamples(creds, tpl.metaId).catch(() => ({}) as Record<string, string>);
  // Same shape as wa.outbound's templateParameters: digit names are positional, others named.
  return names.map((name) => {
    const text = examples[name]?.trim() || 'Test';
    return /^\d+$/.test(name) ? { type: 'text', text } : { type: 'text', parameter_name: name, text };
  });
};

const audit = (actorId: string, changes: Record<string, unknown>) =>
  prisma.dcAuditLog.create({ data: { clientId: null, actorId, action: 'SETTINGS_CHANGED', changes: { area: 'whatsapp', ...changes } as object } });

export const getWaSettings = (webhookUrl: string) => view(webhookUrl);

export const putWaSettings = async (actorId: string, input: WaSettingsInput, webhookUrl: string) => {
  const clean = (s?: string) => (typeof s === 'string' && s.trim() ? s.trim() : undefined);
  const accessToken = clean(input.accessToken);
  const appSecret = clean(input.appSecret);
  const phoneNumberId = clean(input.phoneNumberId);
  const wabaId = clean(input.wabaId);
  if ((accessToken || appSecret) && !hasSecretsKey()) throw new AppError(409, KEY_MISSING);
  await getWaConfigRow();
  const data = {
    ...(accessToken ? { accessTokenEnc: encryptSecret(accessToken), accessTokenLast4: last4(accessToken) } : {}),
    ...(appSecret ? { appSecretEnc: encryptSecret(appSecret), appSecretLast4: last4(appSecret) } : {}),
    ...(phoneNumberId ? { phoneNumberId } : {}),
    ...(wabaId ? { wabaId } : {}),
  };
  const fields = [accessToken && 'accessToken', appSecret && 'appSecret', phoneNumberId && 'phoneNumberId', wabaId && 'wabaId'].filter(Boolean);
  if (fields.length) {
    // New keys need a new check before the page shows "live".
    await prisma.waConfig.update({ where: { id: WA_CONFIG_ID }, data: { ...data, updatedById: actorId, ...(accessToken || phoneNumberId ? { lastCheckOk: null } : {}) } });
    await audit(actorId, { fields });
  }
  return view(webhookUrl);
};

export const newVerifyToken = async (actorId: string): Promise<{ token: string }> => {
  if (!hasSecretsKey()) throw new AppError(409, KEY_MISSING);
  const token = randomBytes(24).toString('base64url');
  await getWaConfigRow();
  await prisma.waConfig.update({ where: { id: WA_CONFIG_ID }, data: { verifyTokenEnc: encryptSecret(token), verifyTokenLast4: last4(token), updatedById: actorId } });
  await audit(actorId, { fields: ['verifyToken'] });
  return { token };
};

/** Reads the phone number from Graph and saves the result as the last check. */
export const testWaSettings = async (webhookUrl: string) => {
  await getWaConfigRow();
  const creds = await loadWaCredentials();
  let ok = false;
  let error: string | null = null;
  let displayNumber: string | undefined;
  if (!creds) error = hasSecretsKey() ? 'Add the access token and phone number ID first' : KEY_MISSING;
  else {
    try {
      const r = await graphPhoneNumber(creds);
      displayNumber = r.display_phone_number;
      ok = true;
    } catch (err) {
      error = graphErrorText(err);
    }
  }
  await prisma.waConfig.update({ where: { id: WA_CONFIG_ID }, data: { lastCheckAt: new Date(), lastCheckOk: ok, lastCheckError: error, ...(displayNumber ? { displayNumber } : {}) } });
  return view(webhookUrl);
};

export const syncTemplatesNow = async () => {
  try {
    return await syncTemplates();
  } catch (err) {
    // Meta refusing is not our server failing: 422, never 502/503/504 (Cloudflare hides those behind a page without CORS).
    throw new AppError(422, graphErrorText(err));
  }
};

/** Sends a test message with an approved template (see testTemplate). The number is checked as on the client form. */
export const sendTestMessage = async (input: DcPhoneInput): Promise<{ queued: true }> => {
  const phone = parseDcPhone(input);
  if (!phone.valid) throw new AppError(422, phone.error);
  const creds = await loadWaCredentials();
  if (!creds) throw new AppError(409, 'WhatsApp is not set up yet');
  const tpl = await testTemplate();
  if (!tpl) throw new AppError(422, NO_APPROVED_TEMPLATE);
  try {
    const parameters = await testParameters(creds, tpl);
    await graphSendMessage(creds, {
      to: phone.e164.replace(/^\+/, ''),
      type: 'template',
      template: { name: tpl.name, language: { code: tpl.language }, ...(parameters.length ? { components: [{ type: 'body', parameters }] } : {}) },
    });
  } catch (err) {
    throw new AppError(422, graphErrorText(err));
  }
  return { queued: true };
};
