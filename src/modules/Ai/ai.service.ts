import { z } from 'zod';
import type { Prisma } from '../../../generated/prisma/client';
import { canAskAi } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import config from '../../config';
import { requireFeature } from '../../config/features';
import AppError from '../../errors/AppError';
import { enqueueWithData, sendJob } from '../../lib/jobQueue';
import { prisma } from '../../lib/prisma';
import type { RateLimiter } from '../../lib/rateLimiter';
import { createSharedRateLimiter, newSharedRateLimitStore } from '../../lib/sharedRateLimit';
import { queueFanout, REALTIME_EVENT } from '../Notification/notification.fanout';
import { REF_PROFILE_SELECT, refOf } from '../Project/project.service';
import { deniedProject } from '../Work/work.holding';
import { composePrompt, type AiPromptSpec } from './ai.privacy';
import { AiProviderError, costUsd, getAiProvider } from './ai.provider';
import { AiFeatureFailure, getAiFeature, type AiCallFn, type AiFeature } from './ai.registry';
import { AI_MESSAGES, checkAiGate, gateError } from './ai.settings';
import './features';

// ADR 0063 §4: a request only checks and queues; the worker job builds the prompt, calls the provider, writes
// ai_calls (numbers only) and ai_results (the draft), then sends `ai.result` (ids only) after commit.
// No prompt, answer or provider error body is ever logged: logs carry the feature name and a status code.

export const AI_RUN_QUEUE = 'aiRun';
export type AiRunJob = { resultId: string };
export const AI_DRAFT_LABEL = 'AI draft';
const DEFAULT_MAX_OUTPUT = 1024;
const NOT_FOUND = 'Not found';
const BAD_REQUEST = 'This AI request is not valid.';

/** ADR 0063 §7: AI buttons per person, in the shared Postgres store. */
export const AI_RATE_LIMIT = { max: 10, windowMs: 60_000 } as const;
export const aiRateLimitStore = newSharedRateLimitStore();
const aiLimiter: RateLimiter = createSharedRateLimiter(aiRateLimitStore, 'ai-run', AI_RATE_LIMIT);

export const startRunSchema = z
  .object({ feature: z.string().min(1).max(60), projectId: z.string().uuid().optional(), input: z.unknown().optional() })
  .strict();
export type StartRunInput = z.infer<typeof startRunSchema>;

const projectRefSelect = {
  teamId: true,
  salesPersonId: true,
  profile: REF_PROFILE_SELECT,
  assignees: { select: { userId: true } },
  extraTeams: { select: { teamId: true } }, // ADR 0142
} satisfies Prisma.ProjectSelect;

type Blocked = 'CAPPED' | 'REFUSED';

/** A call that never went out still leaves a row, so refusals and the cap show up in the spend log. */
const recordBlocked = (db: Pick<Prisma.TransactionClient, 'aiCall'>, base: { userId: string; projectId: string | null; feature: string }, status: Blocked | 'FAILED') =>
  db.aiCall.create({ data: { ...base, model: config.ai.model, status }, select: { id: true } });

/** POST /ai/runs: checks, then queues one job. Returns the result id the `ai.result` event will name. */
export const startAiRun = async (actor: Actor, tree: OrgTree, body: StartRunInput) => {
  // T-337: no AI run of any kind while FEATURE_AI is off (buttons, meeting recordings, handover notes).
  requireFeature('ai');
  const feature = getAiFeature(body.feature);
  if (!feature) throw new AppError(404, 'This AI feature does not exist.');
  const input = feature.inputSchema.safeParse(body.input ?? {});
  if (!input.success) throw new AppError(400, BAD_REQUEST);
  let projectId: string | null = null;
  if (feature.needsProject) {
    if (!body.projectId) throw new AppError(400, BAD_REQUEST);
    const project = await prisma.project.findUnique({ where: { id: body.projectId }, select: projectRefSelect });
    if (!project || !canAskAi(actor, tree, refOf(project))) throw await deniedProject(actor, tree, project ? body.projectId : null, 'Project not found');
    projectId = body.projectId;
  }
  if (feature.canRun && !(await feature.canRun(actor, tree, input.data, projectId))) throw new AppError(404, NOT_FOUND);
  const limit = await aiLimiter.consume(actor.id);
  if (!limit.allowed) throw new AppError(429, `You are doing that too fast. Try again in ${limit.retryAfterSeconds} seconds.`);
  const gate = await checkAiGate();
  if (!gate.ok) {
    if (gate.block === 'CAPPED' || gate.block === 'REFUSED') await recordBlocked(prisma, { userId: actor.id, projectId, feature: feature.name }, gate.block);
    throw gateError(gate.block);
  }
  const row = await prisma.aiResult.create({
    data: { userId: actor.id, projectId, feature: feature.name, input: input.data as Prisma.InputJsonValue },
    select: { id: true, status: true },
  });
  try {
    await enqueueWithData(AI_RUN_QUEUE, { resultId: row.id } satisfies AiRunJob, { retryLimit: 0, retryDelay: 0, retryBackoff: false });
  } catch {
    await prisma.aiResult.update({ where: { id: row.id }, data: { status: 'FAILED', finishedAt: new Date() } });
    throw new AppError(503, 'AI is busy. Try again in a minute.');
  }
  return { resultId: row.id, status: row.status, label: AI_DRAFT_LABEL };
};

const publish = async (r: { id: string; userId: string; projectId: string | null; feature: string }) => {
  await queueFanout({ userIds: [r.userId], event: { type: REALTIME_EVENT.AI_RESULT, resultId: r.id, feature: r.feature, projectId: r.projectId } });
};

/** ADR 0141: a FAILED row keeps a feature's reason (`{"reason": ...}`); GET /ai/results/:id never returns it. */
const failText = (err: unknown): string | null => (err instanceof AiFeatureFailure ? err.storedText : null);

class GateBlocked extends Error {
  constructor(readonly block: 'CAPPED' | 'REFUSED') {
    super(`AI gate: ${block}`);
    this.name = 'GateBlocked';
  }
}

/** ADR 0141: a provider (Groq, Gemini) refusal or outage at error level: provider, feature and HTTP status only. */
const logProviderFailure = (feature: string, err: AiProviderError) =>
  console.error('AI provider call failed', JSON.stringify({ provider: config.ai.provider, feature, status: err.statusCode }));

type RunRow = { id: string; userId: string; projectId: string | null; feature: string; input: Prisma.JsonValue };

/**
 * ADR 0141: a feature that makes its own calls. Every call checks the gate again (after the first), and writes its
 * own ai_calls row (numbers only), so the daily cap and the spend log count every part. The result keeps the last call.
 */
const runOwnCalls = async (row: RunRow, feature: AiFeature): Promise<void> => {
  const base = { userId: row.userId, projectId: row.projectId, feature: row.feature };
  const ctx = { userId: row.userId, projectId: row.projectId, input: row.input, db: prisma };
  const provider = getAiProvider()!;
  let lastCallId: string | null = null;
  let calls = 0;
  const call: AiCallFn = async (req) => {
    if (calls++ > 0) {
      const gate = await checkAiGate();
      if (!gate.ok) throw new GateBlocked(gate.block === 'CAPPED' ? 'CAPPED' : 'REFUSED');
    }
    const model = req.model ?? config.ai.model;
    const started = Date.now();
    try {
      const reply = await provider.generate({ ...req, model, maxOutputTokens: req.maxOutputTokens ?? DEFAULT_MAX_OUTPUT });
      const c = await prisma.aiCall.create({
        data: { ...base, model, status: 'OK', tokensIn: reply.tokensIn, tokensOut: reply.tokensOut, costUsd: costUsd(model, reply.tokensIn, reply.tokensOut), ms: Date.now() - started },
        select: { id: true },
      });
      lastCallId = c.id;
      return reply;
    } catch (err) {
      if (err instanceof AiProviderError) logProviderFailure(row.feature, err);
      lastCallId = (await prisma.aiCall.create({ data: { ...base, model, status: 'FAILED', ms: Date.now() - started }, select: { id: true } })).id;
      throw err;
    }
  };
  const requeue = async (input: unknown, delayMs: number) => {
    const next = await prisma.aiResult.create({ data: { ...base, input: input as Prisma.InputJsonValue }, select: { id: true } });
    try {
      await sendJob(AI_RUN_QUEUE, { resultId: next.id } satisfies AiRunJob, { retryLimit: 0, startAfter: Math.max(1, Math.ceil(delayMs / 1000)) });
    } catch {
      await prisma.aiResult.update({ where: { id: next.id }, data: { status: 'FAILED', finishedAt: new Date() } });
    }
  };
  try {
    const text = await feature.run!({ ...ctx, call, requeue });
    await prisma.aiResult.updateMany({ where: { id: row.id, status: 'PENDING' }, data: { status: 'OK', text, callId: lastCallId, finishedAt: new Date() } });
    await publish(row);
    if (feature.afterOk) await feature.afterOk(row.id, ctx).catch((err) => console.warn('AI after-OK step failed', row.feature, (err as Error).name));
  } catch (err) {
    if (err instanceof GateBlocked) {
      lastCallId = (await recordBlocked(prisma, base, err.block)).id;
    } else {
      // A provider error was logged where the call failed.
      if (!(err instanceof AiProviderError)) console.warn('AI run failed', row.feature, err instanceof AiFeatureFailure ? err.reason : (err as Error).name);
    }
    const status = err instanceof GateBlocked ? err.block : 'FAILED';
    await prisma.aiResult.updateMany({ where: { id: row.id, status: 'PENDING' }, data: { status, text: failText(err), callId: lastCallId, finishedAt: new Date() } });
    await publish(row);
  }
};

/** The worker job. Safe to run twice: only a PENDING result is worked on. */
export const runAiJob = async (resultId: string, now: Date = new Date()): Promise<void> => {
  const row = await prisma.aiResult.findUnique({ where: { id: resultId }, select: { id: true, userId: true, projectId: true, feature: true, input: true, status: true } });
  if (!row || row.status !== 'PENDING') return;
  const base = { userId: row.userId, projectId: row.projectId, feature: row.feature };

  const finish = async (status: 'OK' | 'FAILED' | 'CAPPED' | 'REFUSED', call: Prisma.AiCallUncheckedCreateInput, text: string | null = null) => {
    await prisma.$transaction(async (tx) => {
      const c = await tx.aiCall.create({ data: call, select: { id: true } });
      await tx.aiResult.updateMany({ where: { id: row.id, status: 'PENDING' }, data: { status, text, callId: c.id, finishedAt: new Date() } });
    });
    await publish(row);
  };

  // T-318: the asker again, for every feature: blocked, deleted or made a Viewer since queueing means no call.
  const asker = await prisma.user.findUnique({ where: { id: row.userId }, select: { systemRole: true, accountStatus: true, deletedAt: true } });
  if (!asker || asker.deletedAt !== null || asker.accountStatus !== 'ACTIVE' || asker.systemRole === 'VIEWER') {
    await finish('FAILED', { ...base, model: config.ai.model, status: 'FAILED' });
    return;
  }
  // The gate again: the cap or the switch may have changed since the request queued this.
  const gate = await checkAiGate(prisma, now);
  if (!gate.ok) {
    const status = gate.block === 'CAPPED' ? 'CAPPED' : 'REFUSED';
    await finish(status, { ...base, model: config.ai.model, status });
    return;
  }
  const feature = getAiFeature(row.feature);
  if (feature?.run) {
    await runOwnCalls(row, feature);
    return;
  }
  const provider = getAiProvider()!;
  let prompt: { system: string; prompt: string };
  let maxOutputTokens = DEFAULT_MAX_OUTPUT;
  let files: AiPromptSpec['files'];
  let tuning: { temperature?: number; json?: boolean } = {};
  try {
    if (!feature) throw new Error('unknown feature');
    const spec = await feature.build({ userId: row.userId, projectId: row.projectId, input: row.input, db: prisma });
    // T-310: a fixed answer (e.g. the safe line when the data is too old) is stored without calling the model.
    if (spec.fixedText !== undefined) {
      await prisma.aiResult.updateMany({ where: { id: row.id, status: 'PENDING' }, data: { status: 'OK', text: spec.fixedText, finishedAt: new Date() } });
      await publish(row);
      return;
    }
    prompt = composePrompt(spec);
    maxOutputTokens = spec.maxOutputTokens ?? DEFAULT_MAX_OUTPUT;
    files = spec.files;
    tuning = { ...(spec.temperature !== undefined ? { temperature: spec.temperature } : {}), ...(spec.json ? { json: true } : {}) };
  } catch (err) {
    console.warn('AI prompt build failed', row.feature, (err as Error).name);
    await finish('FAILED', { ...base, model: config.ai.model, status: 'FAILED' }, failText(err));
    return;
  }
  const started = Date.now();
  try {
    const reply = await provider.generate({ model: config.ai.model, system: prompt.system, prompt: prompt.prompt, maxOutputTokens, ...tuning, ...(files?.length ? { files } : {}) });
    // ADR 0141: a file request may be answered by another provider's model; it is logged and priced as that model.
    const model = reply.model ?? config.ai.model;
    // T-314: a feature may check the text before it is stored (a failure here is FAILED, like a provider error).
    if (feature?.finish) reply.text = await feature.finish(reply.text, { userId: row.userId, projectId: row.projectId, input: row.input, db: prisma });
    const ms = Date.now() - started;
    await finish(
      'OK',
      { ...base, model, status: 'OK', tokensIn: reply.tokensIn, tokensOut: reply.tokensOut, costUsd: costUsd(model, reply.tokensIn, reply.tokensOut), ms },
      reply.text,
    );
  } catch (err) {
    const ms = Date.now() - started;
    if (err instanceof AiProviderError) logProviderFailure(row.feature, err);
    else console.warn('AI call failed', row.feature, (err as Error).name);
    await finish('FAILED', { ...base, model: config.ai.model, status: 'FAILED', ms }, failText(err));
  }
};

const RESULT_MESSAGE: Record<string, string | null> = {
  PENDING: 'Writing…',
  OK: null,
  FAILED: 'AI could not write this. Try again.',
  CAPPED: AI_MESSAGES.CAPPED,
  REFUSED: AI_MESSAGES.REFUSED,
};

/** GET /ai/results/:id: only the person who asked may read it; anyone else gets 404. */
export const getAiResult = async (actor: Actor, id: string) => {
  if (!z.string().uuid().safeParse(id).success) throw new AppError(404, NOT_FOUND);
  const row = await prisma.aiResult.findUnique({
    where: { id },
    select: { id: true, userId: true, projectId: true, feature: true, status: true, text: true, createdAt: true, finishedAt: true },
  });
  if (!row || row.userId !== actor.id) throw new AppError(404, NOT_FOUND);
  const { userId: _userId, text, ...rest } = row;
  // T-310: a feature may shape its stored text when read back (sources with labels, flagged lines).
  const feature = getAiFeature(row.feature);
  if (row.status === 'OK' && text !== null && feature?.view) {
    const shaped = await feature.view(text, { userId: row.userId, projectId: row.projectId, input: null, db: prisma });
    return { ...rest, label: AI_DRAFT_LABEL, ...shaped, message: RESULT_MESSAGE[row.status] };
  }
  return { ...rest, label: AI_DRAFT_LABEL, text: row.status === 'OK' ? text : null, message: RESULT_MESSAGE[row.status] };
};
