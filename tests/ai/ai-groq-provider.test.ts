import { afterEach, describe, expect, it } from 'vitest';

// ADR 0141: the Groq adapter. Key only in the Authorization header, usage → tokens, 429 honours retry-after with at
// most 5 retries, a timeout and an empty answer are AiProviderErrors, and the error body never reaches a message.

import { AiProviderError, createGroqProvider, groqRetry, retryAfterMs, withFileFallback, type AiProvider, type AiRequest } from '../../src/modules/Ai/ai.provider';

const KEY = 'gsk_test_key_never_logged_1234567890';
const req: AiRequest = { model: 'llama-3.3-70b-versatile', system: 'Be brief.', prompt: 'Say hi.', maxOutputTokens: 100 };

type Call = { url: string; init: RequestInit };
const okBody = { choices: [{ message: { content: ' Hi David, all good. ' }, finish_reason: 'stop' }], usage: { prompt_tokens: 42, completion_tokens: 7 } };
const reply = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

const fakeFetch = (responses: (() => Response | Promise<Response>)[]) => {
  const calls: Call[] = [];
  const impl = (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), init });
    const next = responses[Math.min(calls.length - 1, responses.length - 1)];
    return next();
  }) as unknown as typeof fetch;
  return { calls, impl };
};

const waits: number[] = [];
groqRetry.sleep = async (ms: number) => {
  waits.push(ms);
};
afterEach(() => {
  waits.length = 0;
});

describe('Groq adapter', () => {
  it('maps the request, sends the key only as a Bearer header and returns text, tokens and rate-limit headers', async () => {
    const f = fakeFetch([() => reply(200, okBody, { 'x-ratelimit-remaining-tokens': '5800', 'x-ratelimit-remaining-requests': '13' })]);
    const r = await createGroqProvider(KEY, f.impl).generate({ ...req, temperature: 0.1, json: true });
    expect(r).toEqual({ text: 'Hi David, all good.', tokensIn: 42, tokensOut: 7, rateLimit: { remainingTokens: 5800, remainingRequests: 13 } });
    expect(f.calls).toHaveLength(1);
    const { url, init } = f.calls[0];
    expect(url).toBe('https://api.groq.com/openai/v1/chat/completions');
    expect(url).not.toContain(KEY);
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${KEY}`);
    const body = JSON.parse(String(init.body));
    expect(body).toEqual({
      model: 'llama-3.3-70b-versatile',
      messages: [
        { role: 'system', content: 'Be brief.' },
        { role: 'user', content: 'Say hi.' },
      ],
      max_tokens: 100,
      temperature: 0.1,
      response_format: { type: 'json_object' },
    });
    expect(String(init.body)).not.toContain(KEY);
  });

  it('uses temperature 0.3 and no response_format by default, and leaves rateLimit out without headers', async () => {
    const f = fakeFetch([() => reply(200, okBody)]);
    const r = await createGroqProvider(KEY, f.impl).generate(req);
    const body = JSON.parse(String(f.calls[0].init.body));
    expect(body.temperature).toBe(0.3);
    expect(body.response_format).toBeUndefined();
    expect(r.rateLimit).toBeUndefined();
  });

  it('on 429 waits for retry-after (seconds) and tries again', async () => {
    const f = fakeFetch([() => reply(429, { error: 'slow down' }, { 'retry-after': '3' }), () => reply(200, okBody)]);
    const r = await createGroqProvider(KEY, f.impl).generate(req);
    expect(r.text).toBe('Hi David, all good.');
    expect(f.calls).toHaveLength(2);
    expect(waits).toEqual([3000]);
  });

  it('reads retry-after-ms first, and backs off without a header', async () => {
    expect(retryAfterMs(new Headers({ 'retry-after-ms': '250', 'retry-after': '9' }))).toBe(250);
    expect(retryAfterMs(new Headers({ 'retry-after': '1.5' }))).toBe(1500);
    expect(retryAfterMs(new Headers())).toBeNull();
    const f = fakeFetch([() => reply(429, {}), () => reply(429, {}), () => reply(200, okBody)]);
    await createGroqProvider(KEY, f.impl).generate(req);
    expect(waits).toEqual([groqRetry.baseMs, groqRetry.baseMs * 2]);
  });

  it('gives up after 5 retries with a 429 AiProviderError', async () => {
    const f = fakeFetch([() => reply(429, { error: { message: `prompt echo ${req.prompt}` } }, { 'retry-after': '1' })]);
    const err = await createGroqProvider(KEY, f.impl)
      .generate(req)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AiProviderError);
    expect((err as AiProviderError).statusCode).toBe(429);
    expect(f.calls).toHaveLength(6);
    expect(waits).toHaveLength(5);
  });

  it('a timeout is "Groq timed out" with no status', async () => {
    const impl = (async () => {
      throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
    }) as unknown as typeof fetch;
    const err = (await createGroqProvider(KEY, impl)
      .generate(req)
      .catch((e: unknown) => e)) as AiProviderError;
    expect(err).toBeInstanceOf(AiProviderError);
    expect(err.statusCode).toBeNull();
    expect(err.message).toBe('Groq timed out');
  });

  it('an answer with no text is an AiProviderError', async () => {
    const f = fakeFetch([() => reply(200, { choices: [{ message: { content: '   ' }, finish_reason: 'length' }], usage: {} })]);
    const err = (await createGroqProvider(KEY, f.impl)
      .generate(req)
      .catch((e: unknown) => e)) as AiProviderError;
    expect(err).toBeInstanceOf(AiProviderError);
    expect(err.message).toBe('Groq gave no text (length)');
  });

  it('an error status carries the status only, never the body or the key', async () => {
    const f = fakeFetch([() => reply(401, { error: { message: `bad key ${KEY} for prompt ${req.prompt}` } })]);
    const err = (await createGroqProvider(KEY, f.impl)
      .generate(req)
      .catch((e: unknown) => e)) as AiProviderError;
    expect(err.statusCode).toBe(401);
    expect(err.message).toBe('Groq answered 401');
    expect(err.message).not.toContain(KEY);
  });

  it('refuses files; withFileFallback sends them to the file provider on its model, or fails clearly', async () => {
    const f = fakeFetch([() => reply(200, okBody)]);
    const groq = createGroqProvider(KEY, f.impl);
    const withFiles = { ...req, files: [{ mimeType: 'image/png', dataBase64: 'AAAA' }] };
    await expect(groq.generate(withFiles)).rejects.toBeInstanceOf(AiProviderError);
    expect(f.calls).toHaveLength(0);

    const seen: AiRequest[] = [];
    const gemini: AiProvider = { name: 'gemini', generate: async (r) => (seen.push(r), { text: 'proof ok', tokensIn: 1, tokensOut: 1 }) };
    const routed = withFileFallback(groq, { provider: gemini, model: 'gemini-3.5-flash' });
    expect(await routed.generate(withFiles)).toMatchObject({ text: 'proof ok', model: 'gemini-3.5-flash' });
    expect(seen[0].model).toBe('gemini-3.5-flash');
    expect((await routed.generate(req)).text).toBe('Hi David, all good.');

    const noFiles = withFileFallback(groq, null);
    await expect(noFiles.generate(withFiles)).rejects.toThrow(/Gemini key/);
  });
});

