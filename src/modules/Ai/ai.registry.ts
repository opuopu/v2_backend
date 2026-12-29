import type { z } from 'zod';
import type { prisma } from '../../lib/prisma';
import type { Actor, OrgTree } from '../../authz/types';
import type { AiPromptSpec } from './ai.privacy';
import type { AiReply, AiRequest } from './ai.provider';

// ADR 0063 §9: each AI feature (T-310..T-316) only registers a prompt builder here. The foundation checks
// access, the cap and the rate limit, redacts and wraps the data, calls the provider and stores the result.

export type AiBuildContext = {
  /** The person who asked. */
  userId: string;
  /** The one project this run may read (ADR 0063 §5). Builders load data for this project only. */
  projectId: string | null;
  /** The feature's parameters, already checked against its inputSchema. */
  input: unknown;
  db: typeof prisma;
};

/** ADR 0141: one provider call made by a feature's own `run`; the foundation checks the gate and writes ai_calls. */
export type AiCallFn = (req: Omit<AiRequest, 'model' | 'maxOutputTokens'> & { model?: string; maxOutputTokens?: number }) => Promise<AiReply>;

export type AiRunContext = AiBuildContext & {
  call: AiCallFn;
  /** Queues a new run of the same feature for the same person and project, after `delayMs`. */
  requeue(input: unknown, delayMs: number): Promise<void>;
};

/** ADR 0141: a feature throws this to fail its run with a reason, stored on the FAILED row as `{"reason": ...}`. */
export class AiFeatureFailure extends Error {
  constructor(readonly reason: string) {
    super(`AI feature failed: ${reason}`);
    this.name = 'AiFeatureFailure';
  }

  get storedText(): string {
    return JSON.stringify({ reason: this.reason });
  }
}

export type AiFeature = {
  name: string;
  /** True when a run must name a project the caller can see (canAskAi). */
  needsProject: boolean;
  inputSchema: z.ZodTypeAny;
  build(ctx: AiBuildContext): Promise<AiPromptSpec>;
  /** T-314: optional check of the provider's text before it is stored (e.g. keep only real item ids). Runs in the worker job. */
  finish?(text: string, ctx: AiBuildContext): Promise<string>;
  /** T-310: optional shaping of a stored OK text when it is read back (e.g. split off sources with labels). */
  view?(text: string, ctx: AiBuildContext): Promise<{ text: string } & Record<string, unknown>>;
  /** T-313: optional extra check of who may start a run, after the project check. False answers 404. */
  canRun?(actor: Actor, tree: OrgTree, input: unknown, projectId: string | null): Promise<boolean>;
  /**
   * ADR 0141: optional, instead of build + one call: the feature makes its own calls (e.g. a long transcript in parts)
   * through `call` and returns the text to store. `build` is then not used.
   */
  run?(ctx: AiRunContext): Promise<string>;
  /** ADR 0141: optional, after an OK result is stored and published (e.g. a notification). Errors are only logged. */
  afterOk?(resultId: string, ctx: AiBuildContext): Promise<void>;
};

const features = new Map<string, AiFeature>();

export const registerAiFeature = (feature: AiFeature): void => {
  if (features.has(feature.name)) throw new Error(`AI feature ${feature.name} is already registered`);
  features.set(feature.name, feature);
};

export const getAiFeature = (name: string): AiFeature | undefined => features.get(name);

/** Tests only. */
export const unregisterAiFeature = (name: string): void => {
  features.delete(name);
};
