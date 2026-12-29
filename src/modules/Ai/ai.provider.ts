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
export type AiRequest = { model: string; system: string; prompt: string; maxOutputTokens: number; files?: AiFile[]; json?: boolean; temperature?: number };
export type AiReply = { text: string; tokensIn: number; tokensOut: number; rateLimit?: { remainingTokens?: number; remainingRequests?: number } };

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
            generationConfig: { maxOutputTokens: req.maxOutputTokens, temperature: 0.3, thinkingConfig: thinkingOff(req.model) },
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

/** The configured provider, or null when AI is not set up (no provider, or Gemini without a key). */
export const getAiProvider = (): AiProvider | null => {
  if (override) return override;
  if (config.ai.provider === 'fake') return fakeProvider;
  if (config.ai.provider === 'gemini' && config.ai.apiKey) return createGeminiProvider(config.ai.apiKey);
  return null;
};

/** USD per million tokens (input, output). Free-tier calls are priced as paid, so the daily cap behaves the same. */
const PRICES: Record<string, [number, number]> = {
  'gemini-2.5-flash': [0.3, 2.5],
  'gemini-2.5-flash-lite': [0.1, 0.4],
  'gemini-3-flash': [0.5, 3],
  'gemini-3-flash-preview': [0.5, 3],
};
/** An unknown model is priced high, so a cap is never underestimated. */
const FALLBACK_PRICE: [number, number] = [2, 12];

export const costUsd = (model: string, tokensIn: number, tokensOut: number): number => {
  const [pin, pout] = PRICES[model] ?? FALLBACK_PRICE;
  return Math.round(((tokensIn * pin + tokensOut * pout) / 1_000_000) * 1e6) / 1e6;
};
