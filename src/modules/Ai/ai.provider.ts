import config from '../../config';

// ADR 0063 §1: one small provider interface and one Gemini adapter (plain fetch to the REST API, no SDK).
// The API key travels in a header, never in the URL, so it cannot end up in an access log. Errors carry the
// HTTP status only: a provider's error body can echo the prompt, so it is never read into a message or a log.

/** An image or audio file sent with the prompt as inline data (T-315 proof screenshot, T-316 recording). */
/** Thinking as low as each model family allows: Gemini 2.x takes a zero budget, Gemini 3 a level. */
export const thinkingOff = (model: string) => (/^gemini-2\./.test(model) ? { thinkingBudget: 0 } : { thinkingLevel: 'minimal' });

/** Waits before trying a 429 again; overridable in tests. */
export const RETRY_429_MS = [5_000, 15_000];

export type AiFile = { mimeType: string; dataBase64: string };
export type AiRequest = {
  model: string;
  system: string;
  prompt: string;
  maxOutputTokens: number;
  files?: AiFile[];
  /** ADR 0141: optional; each adapter has its own default (0.3). */
  temperature?: number;
  /** ADR 0141: ask for one JSON object as the answer. */
  json?: boolean;
};
export type AiReply = {
  text: string;
  tokensIn: number;
  tokensOut: number;
  /** ADR 0141: the model that answered when it is not the one asked for (a file request routed to Gemini). */
  model?: string;
  /** ADR 0141: what the provider says is left in its current window (Groq's x-ratelimit-remaining-* headers). */
  rateLimit?: { remainingTokens?: number; remainingRequests?: number };
};

export interface AiProvider {
  readonly name: string;
  generate(req: AiRequest): Promise<AiReply>;
}

export class AiProviderError extends Error {
  constructor(
    readonly statusCode: number | null,
    message: string,
  ) {
    super(message);
    this.name = 'AiProviderError';
  }
}

const GEMINI_URL = 'https://generativelanguage.googleapis.com/v1beta/models';
export const AI_TIMEOUT_MS = 60_000;

type GeminiReply = {
  candidates?: { content?: { parts?: { text?: string }[] }; finishReason?: string }[];
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number };
};

export const createGeminiProvider = (apiKey: string, fetchImpl: typeof fetch = fetch): AiProvider => ({
  name: 'gemini',
  async generate(req) {
    let res: Response | undefined;
    // A 429 (Gemini's per-minute limit) spends nothing, so it is tried again after a short wait, twice at most.
    for (let attempt = 0; ; attempt++) {
      try {
        res = await fetchImpl(`${GEMINI_URL}/${encodeURIComponent(req.model)}:generateContent`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: req.system }] },
            contents: [
              {
                role: 'user',
                parts: [...(req.files ?? []).map((f) => ({ inlineData: { mimeType: f.mimeType, data: f.dataBase64 } })), { text: req.prompt }],
              },
            ],
            // Thinking off: on 2.5 models it spends the output budget and cut short drafts mid-sentence.
            generationConfig: {
              maxOutputTokens: req.maxOutputTokens,
              temperature: req.temperature ?? 0.3,
              thinkingConfig: thinkingOff(req.model),
              ...(req.json ? { responseMimeType: 'application/json' } : {}),
            },
          }),
          signal: AbortSignal.timeout(AI_TIMEOUT_MS),
        });
      } catch (err) {
        throw new AiProviderError(null, (err as Error).name === 'TimeoutError' ? 'Gemini timed out' : 'Gemini not reachable');
      }
      if (res.status !== 429 || attempt >= RETRY_429_MS.length) break;
      await new Promise((r) => setTimeout(r, RETRY_429_MS[attempt]));
    }
    if (!res.ok) throw new AiProviderError(res.status, `Gemini answered ${res.status}`);
    const json = (await res.json().catch(() => ({}))) as GeminiReply;
    const candidate = json.candidates?.[0];
    const text = (candidate?.content?.parts ?? [])
      .map((p) => p.text ?? '')
      .join('')
      .trim();
    if (!text) throw new AiProviderError(res.status, `Gemini gave no text (${candidate?.finishReason ?? 'no candidate'})`);
    const u = json.usageMetadata ?? {};
    return { text, tokensIn: u.promptTokenCount ?? 0, tokensOut: (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0) };
  },
});

// ───────────────────────── Groq (ADR 0141) ─────────────────────────
// OpenAI-compatible chat completions. The key travels only in the Authorization header. As with Gemini, an error
// carries the HTTP status only: the error body is never read into a message or a log. Groq takes no files.

const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';

/** 429 handling: the provider's retry-after wins; without one, backoff from baseMs. `sleep` is swapped in tests. */
export const groqRetry = {
  maxRetries: 5,
  baseMs: 2_000,
  maxWaitMs: 60_000,
  sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
};

type GroqReply = {
  choices?: { message?: { content?: string | null }; finish_reason?: string }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number };
};

const headerNumber = (h: Headers, name: string): number | undefined => {
  const v = h.get(name);
  if (v === null || v.trim() === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
};

/** How long a 429 asks us to wait, in ms: retry-after-ms, then retry-after (seconds), else null. */
export const retryAfterMs = (h: Headers): number | null => {
  const ms = headerNumber(h, 'retry-after-ms');
  if (ms !== undefined && ms >= 0) return ms;
  const sec = headerNumber(h, 'retry-after');
  if (sec !== undefined && sec >= 0) return sec * 1000;
  return null;
};

export const createGroqProvider = (apiKey: string, fetchImpl: typeof fetch = fetch): AiProvider => ({
  name: 'groq',
  async generate(req) {
    if (req.files?.length) throw new AiProviderError(null, 'Groq does not take files');
    let res: Response | undefined;
    for (let attempt = 0; ; attempt++) {
      try {
        res = await fetchImpl(GROQ_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({
            model: req.model,
            messages: [
              { role: 'system', content: req.system },
              { role: 'user', content: req.prompt },
            ],
            max_tokens: req.maxOutputTokens,
            temperature: req.temperature ?? 0.3,
            ...(req.json ? { response_format: { type: 'json_object' } } : {}),
          }),
          signal: AbortSignal.timeout(AI_TIMEOUT_MS),
        });
      } catch (err) {
        const name = (err as Error).name;
        throw new AiProviderError(null, name === 'TimeoutError' || name === 'AbortError' ? 'Groq timed out' : 'Groq not reachable');
      }
      if (res.status !== 429) break;
      if (attempt >= groqRetry.maxRetries) throw new AiProviderError(429, 'Groq answered 429');
      const wait = retryAfterMs(res.headers) ?? groqRetry.baseMs * 2 ** attempt;
      await groqRetry.sleep(Math.min(wait, groqRetry.maxWaitMs));
    }
    if (!res.ok) throw new AiProviderError(res.status, `Groq answered ${res.status}`);
    const json = (await res.json().catch(() => ({}))) as GroqReply;
    const choice = json.choices?.[0];
    const text = (choice?.message?.content ?? '').trim();
    if (!text) throw new AiProviderError(res.status, `Groq gave no text (${choice?.finish_reason ?? 'no choice'})`);
    const remainingTokens = headerNumber(res.headers, 'x-ratelimit-remaining-tokens');
    const remainingRequests = headerNumber(res.headers, 'x-ratelimit-remaining-requests');
    return {
      text,
      tokensIn: json.usage?.prompt_tokens ?? 0,
      tokensOut: json.usage?.completion_tokens ?? 0,
      ...(remainingTokens !== undefined || remainingRequests !== undefined ? { rateLimit: { remainingTokens, remainingRequests } } : {}),
    };
  },
});

/**
 * ADR 0141: Groq for text. A request with files (proof images, T-316 audio) goes to Gemini when its key is set,
 * on the Gemini model; otherwise it fails with a clear error.
 */
export const withFileFallback = (main: AiProvider, files: { provider: AiProvider; model: string } | null): AiProvider => ({
  name: main.name,
  async generate(req) {
    if (!req.files?.length) return main.generate(req);
    if (!files) throw new AiProviderError(null, 'Files need a paid Gemini key in production (AI_API_KEY); Groq does not take files');
    const reply = await files.provider.generate({ ...req, model: files.model });
    return { ...reply, model: files.model };
  },
});

/** Tests only (AI_PROVIDER=fake, refused in production by config): a canned draft, no network. */
export const fakeProvider: AiProvider = {
  name: 'fake',
  async generate(req) {
    return { text: 'This is a fake AI draft.', tokensIn: Math.ceil(req.prompt.length / 4), tokensOut: 8 };
  },
};

let override: AiProvider | null = null;

/** Tests swap in a spy provider; null puts the configured one back. */
export const setAiProviderForTests = (p: AiProvider | null): void => {
  override = p;
};

/** A free Gemini key stays blocked in production (ADR 0063 §2), so with Groq active, file requests then fail instead of going to it. */
export const geminiFilesAllowed = (nodeEnv: string, geminiKey: string | null, keyTier: 'free' | 'paid'): boolean =>
  !!geminiKey && !(nodeEnv === 'production' && keyTier !== 'paid');

/** The configured provider, or null when AI is not set up (no provider, or the chosen one without a key). */
export const getAiProvider = (): AiProvider | null => {
  if (override) return override;
  if (config.ai.provider === 'fake') return fakeProvider;
  if (config.ai.provider === 'groq' && config.ai.groqApiKey) {
    const files = geminiFilesAllowed(config.NODE_ENV, config.ai.apiKey, config.ai.keyTier)
      ? { provider: createGeminiProvider(config.ai.apiKey!), model: config.ai.geminiModel }
      : null;
    return withFileFallback(createGroqProvider(config.ai.groqApiKey), files);
  }
  if (config.ai.provider === 'gemini' && config.ai.apiKey) return createGeminiProvider(config.ai.apiKey);
  return null;
};

/** USD per million tokens (input, output). Free-tier calls are priced as paid, so the daily cap behaves the same. */
const PRICES: Record<string, [number, number]> = {
  'gemini-2.5-flash': [0.3, 2.5],
  'gemini-2.5-flash-lite': [0.1, 0.4],
  'gemini-3-flash': [0.5, 3],
  'gemini-3-flash-preview': [0.5, 3],
  // Groq on-demand prices (ADR 0141).
  'llama-3.3-70b-versatile': [0.59, 0.79],
  'llama-3.1-8b-instant': [0.05, 0.08],
};
/** An unknown model is priced high, so a cap is never underestimated. */
const FALLBACK_PRICE: [number, number] = [2, 12];

export const costUsd = (model: string, tokensIn: number, tokensOut: number): number => {
  const [pin, pout] = PRICES[model] ?? FALLBACK_PRICE;
  return Math.round(((tokensIn * pin + tokensOut * pout) / 1_000_000) * 1e6) / 1e6;
};
