import { describe, expect, it } from 'vitest';

// ADR 0141: which AI provider and model the config picks. Empty AI_PROVIDER → Groq with GROQ_API_KEY, else Gemini
// with AI_API_KEY (today's behaviour), else off. config.ai.model is the active provider's main model.

import { loadConfig } from '../../src/config';
import { costUsd, geminiFilesAllowed } from '../../src/modules/Ai/ai.provider';
import { refusedInProduction } from '../../src/modules/Ai/ai.settings';

const base: NodeJS.ProcessEnv = { ...process.env, AI_PROVIDER: undefined, AI_API_KEY: undefined, AI_MODEL: undefined, GROQ_API_KEY: undefined, GROQ_MODEL: undefined, GROQ_FAST_MODEL: undefined };
const ai = (env: NodeJS.ProcessEnv) => loadConfig({ ...base, ...env }).ai;

describe('AI provider choice', () => {
  it('picks Groq when only GROQ_API_KEY is set, with its default models', () => {
    const c = ai({ GROQ_API_KEY: 'gsk_x' });
    expect(c.provider).toBe('groq');
    expect(c.model).toBe('llama-3.3-70b-versatile');
    expect(c.fastModel).toBe('llama-3.1-8b-instant');
    expect(c.groqApiKey).toBe('gsk_x');
  });

  it('keeps Gemini when only AI_API_KEY is set (unchanged behaviour)', () => {
    const c = ai({ AI_API_KEY: 'AIza_x', AI_MODEL: 'gemini-2.5-flash' });
    expect(c.provider).toBe('gemini');
    expect(c.model).toBe('gemini-2.5-flash');
    expect(c.fastModel).toBe('gemini-2.5-flash');
    expect(c.apiKey).toBe('AIza_x');
  });

  it('prefers Groq when both keys are set, and keeps the Gemini model for files', () => {
    const c = ai({ GROQ_API_KEY: 'gsk_x', AI_API_KEY: 'AIza_x', GROQ_MODEL: 'llama-x', GROQ_FAST_MODEL: 'llama-y' });
    expect(c.provider).toBe('groq');
    expect(c.model).toBe('llama-x');
    expect(c.fastModel).toBe('llama-y');
    expect(c.geminiModel).toBe('gemini-3.5-flash');
  });

  it('honours an explicit AI_PROVIDER, is off with no key and rejects an unknown name', () => {
    expect(ai({ AI_PROVIDER: 'gemini', GROQ_API_KEY: 'gsk_x', AI_API_KEY: 'AIza_x' }).provider).toBe('gemini');
    expect(ai({ AI_PROVIDER: 'GROQ' }).provider).toBe('groq');
    expect(ai({ AI_PROVIDER: 'fake' }).provider).toBe('fake');
    expect(ai({}).provider).toBeNull();
    expect(() => ai({ AI_PROVIDER: 'openai' })).toThrow(/groq, gemini or empty/);
  });

  it('prices the Groq models (not the high fallback)', () => {
    expect(costUsd('llama-3.3-70b-versatile', 1_000_000, 1_000_000)).toBeCloseTo(1.38, 6);
    expect(costUsd('llama-3.1-8b-instant', 1_000_000, 1_000_000)).toBeCloseTo(0.13, 6);
  });

  it('allows the free tier in production only for Groq; a free Gemini key stays blocked, also for files', () => {
    expect(refusedInProduction('production', 'groq', 'free')).toBe(false);
    expect(refusedInProduction('production', 'gemini', 'free')).toBe(true);
    expect(refusedInProduction('production', 'gemini', 'paid')).toBe(false);
    expect(refusedInProduction('development', 'gemini', 'free')).toBe(false);
    expect(geminiFilesAllowed('production', 'AIza_x', 'free')).toBe(false);
    expect(geminiFilesAllowed('production', 'AIza_x', 'paid')).toBe(true);
    expect(geminiFilesAllowed('development', 'AIza_x', 'free')).toBe(true);
    expect(geminiFilesAllowed('production', null, 'paid')).toBe(false);
  });
});
