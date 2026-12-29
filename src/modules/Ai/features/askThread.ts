import { z } from 'zod';
import { getOrgTree } from '../../../authz/orgTree';
import type { Actor } from '../../../authz/types';
import { workScope } from '../../Work/work.access';
import { loadProject } from '../../Work/work.service';
import type { AiBuildContext } from '../ai.registry';
import { notHeldWhere } from '../../Work/work.qcgate';
import { registerAiFeature } from '../ai.registry';
import { GUIDES } from './writingGuides';

// T-314 / ADR 0063 §9 item 4: "Ask about this thread". The prompt holds only the asked project's thread items that
// the asker may open (not cancelled), newest first and capped, each with its item id. The answer must end with the
// ids it used; `finish` keeps only ids of live items of that same project, so an invented or foreign id never
// reaches the screen. An answer left with no real source becomes the "no answer" line. Viewers may not ask.

export const ASK_THREAD = 'askThread';
export const ASK_MAX_QUESTION = 500;
/** At most this many newest items go into the prompt. */
export const ASK_MAX_ITEMS = 60;
/** Each item body is cut to this many characters, and the whole thread to ASK_MAX_CHARS. */
const ITEM_MAX_CHARS = 1500;
export const ASK_MAX_CHARS = 40_000;
export const NO_ANSWER = 'The thread does not answer this.';
const SOURCES = 'Sources:';

const UUID_G = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

export const askThreadInput = z.object({ question: z.string().trim().min(1).max(ASK_MAX_QUESTION) }).strict();

/** The asker as the rules see them, read fresh in the worker (a block, a delete or a role change since asking counts). */
export const loadAsker = async (ctx: AiBuildContext): Promise<Actor> => {
  const u = await ctx.db.user.findUnique({
    where: { id: ctx.userId },
    select: {
      id: true,
      systemRole: true,
      accountStatus: true,
      deletedAt: true,
      memberships: { select: { unitId: true, position: true } },
      toolPermissions: { select: { permission: true } },
      complaintManager: { select: { id: true } },
    },
  });
  if (!u || u.deletedAt !== null || u.accountStatus !== 'ACTIVE') throw new Error('asker not active');
  if (u.systemRole === 'VIEWER') throw new Error('viewer may not ask');
  return {
    id: u.id,
    systemRole: u.systemRole,
    accountStatus: u.accountStatus,
    deleted: false,
    memberships: u.memberships,
    toolPermissions: u.toolPermissions.map((t) => t.permission),
    isComplaintManager: u.complaintManager !== null,
  };
};

const SIDE: Record<string, string> = { SALES: 'Sales', OPERATION: 'Operation' };

/** The thread items the asker may open, newest first, one line each with its id (capped). Throws when the asker may not open the project. */
export const threadLinesFor = async (ctx: AiBuildContext): Promise<string[]> => {
  if (!ctx.projectId) throw new Error('no project');
  const actor = await loadAsker(ctx);
  // The thread's own visibility rule (My Work): throws when the asker can no longer open this project.
  await loadProject(workScope(actor, await getOrgTree()), ctx.projectId, {
    noTeam: true,
  });
  const items = await ctx.db.workItem.findMany({
    // T-338 / ADR 0072: a message held for QC is never AI context.
    where: { projectId: ctx.projectId, cancelledAt: null, ...notHeldWhere },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: ASK_MAX_ITEMS,
    select: {
      id: true,
      kind: true,
      fromSide: true,
      body: true,
      createdAt: true,
    },
  });
  const lines: string[] = [];
  let size = 0;
  for (const i of items) {
    const body = i.body.length > ITEM_MAX_CHARS ? `${i.body.slice(0, ITEM_MAX_CHARS)}…` : i.body;
    const line = `[item ${i.id}] ${i.createdAt.toISOString().slice(0, 16).replace('T', ' ')} UTC, ${SIDE[i.fromSide] ?? i.fromSide}, ${i.kind}: ${body}`;
    if (size + line.length > ASK_MAX_CHARS) break;
    lines.push(line);
    size += line.length;
  }
  return lines;
};

registerAiFeature({
  name: ASK_THREAD,
  needsProject: true,
  inputSchema: askThreadInput,
  async build(ctx) {
    if (!ctx.projectId) throw new Error('no project');
    const { question } = askThreadInput.parse(ctx.input);
    const lines = await threadLinesFor(ctx);
    return {
      system:
        "You answer a colleague's question about one project's work thread. Use only the thread items given; never use outside knowledge and never guess. " +
        'Items are listed newest first; each starts with [item <id>]. Answer in 1 to 4 short sentences. ' +
        `The last line must be "${SOURCES} " followed by the ids of the items you used, comma separated, copied exactly. ` +
        `If the items do not answer the question, reply only "${NO_ANSWER}" and then "${SOURCES} none".\n` +
        // ADR 0141: writing guide and examples (the examples omit the Sources line, which is still required).
        `${GUIDES.ASK}`,
      task: 'Answer the question in the Question block from the Thread block only, then give the Sources line.',
      data: [
        {
          label: 'Thread',
          text: lines.length ? lines.join('\n') : '(no items)',
        },
        { label: 'Question', text: question },
      ],
      maxOutputTokens: 600,
    };
  },
  async finish(text, ctx) {
    if (!ctx.projectId) throw new Error('no project');
    const found = [...new Set((text.match(UUID_G) ?? []).map((s) => s.toLowerCase()))];
    const live = found.length
      ? await ctx.db.workItem.findMany({
          where: {
            id: { in: found },
            projectId: ctx.projectId,
            cancelledAt: null,
            ...notHeldWhere,
          },
          select: { id: true },
        })
      : [];
    const keep = new Set(live.map((r) => r.id.toLowerCase()));
    const answer = text
      .split('\n')
      .filter((l) => !l.trim().toLowerCase().startsWith(SOURCES.toLowerCase()))
      .join('\n')
      .replace(UUID_G, (m) => (keep.has(m.toLowerCase()) ? m : ''))
      .replace(/\[item\s*\]|\(\s*\)|\[\s*\]/gi, '')
      .replace(/[ \t]+/g, ' ')
      .trim();
    if (keep.size === 0 || !answer || answer.startsWith(NO_ANSWER)) return `${NO_ANSWER}\n${SOURCES} none`;
    // Keep the order the answer used them in.
    const ids = found.filter((id) => keep.has(id));
    return `${answer}\n${SOURCES} ${ids.join(', ')}`;
  },
});
