import { prisma } from '../../lib/prisma';
import { loadWaCredentials } from './wa.config';
import { graphTemplates, type GraphTemplate } from './wa.graph';

// ADR 0140 §9/§11: copies the WhatsApp Business Account's templates into wa_templates (daily job and the Sync button).

/** Placeholder names in the order they first appear: "{{1}}" → "1", "{{name}}" → "name". */
export const templateVariables = (body: string): string[] => {
  const out: string[] = [];
  for (const m of body.matchAll(/\{\{\s*([\w.]+)\s*\}\}/g)) if (!out.includes(m[1])) out.push(m[1]);
  return out;
};

const bodyOf = (t: GraphTemplate) => t.components?.find((c) => c.type?.toUpperCase() === 'BODY')?.text ?? '';

/** A template that is gone from Meta keeps its row (old messages name it) with this status. */
export const REMOVED_STATUS = 'REMOVED';

export const syncTemplates = async (now: Date = new Date()): Promise<{ synced: number; approved: number }> => {
  const creds = await loadWaCredentials();
  if (!creds || !creds.wabaId) throw new Error('Add the access token, phone number ID and WhatsApp Business Account ID first');
  const list = await graphTemplates({ ...creds, wabaId: creds.wabaId });
  const seen: { name: string; language: string }[] = [];
  for (const t of list) {
    if (!t.name || !t.language) continue;
    const body = bodyOf(t);
    const data = { metaId: String(t.id), category: t.category ?? '', status: (t.status ?? '').toUpperCase(), body, variables: templateVariables(body), syncedAt: now };
    await prisma.waTemplate.upsert({ where: { name_language: { name: t.name, language: t.language } }, create: { name: t.name, language: t.language, ...data }, update: data });
    seen.push({ name: t.name, language: t.language });
  }
  await prisma.waTemplate.updateMany({
    where: { NOT: seen.length ? { OR: seen } : { id: { in: [] } }, status: { not: REMOVED_STATUS } },
    data: { status: REMOVED_STATUS, syncedAt: now },
  });
  return { synced: seen.length, approved: list.filter((t) => (t.status ?? '').toUpperCase() === 'APPROVED').length };
};
