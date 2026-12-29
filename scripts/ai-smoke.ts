/* eslint-disable no-console */
// ADR 0141: `npm run ai:smoke` sends two prompts on made-up data to Groq with GROQ_API_KEY from .env and prints
// OK or FAIL per check. It never prints the key, the prompts or the answers.
import path from 'path';
import dotenv from 'dotenv';
import { composePrompt } from '../src/modules/Ai/ai.privacy';
import { AiProviderError, createGroqProvider } from '../src/modules/Ai/ai.provider';
import { CLIENT_UPDATE_MAX_WORDS, GUIDES, BASE_STYLE, wordCount } from '../src/modules/Ai/features/writingGuides';

dotenv.config({ path: path.join(process.cwd(), '.env') });

const report = (name: string, ok: boolean, why = '') => console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${ok || !why ? '' : ` (${why})`}`);
const reason = (err: unknown) => (err instanceof AiProviderError ? `status ${err.statusCode ?? 'none'}` : (err as Error).name);

const main = async () => {
  const key = process.env.GROQ_API_KEY?.trim();
  if (!key) {
    report('GROQ_API_KEY set', false, 'missing in .env');
    process.exitCode = 1;
    return;
  }
  const model = process.env.GROQ_MODEL?.trim() || 'llama-3.3-70b-versatile';
  const groq = createGroqProvider(key);
  let failed = false;

  try {
    const p = composePrompt({
      system: `You draft a short progress update a Sales person may send to a client about their order. Use only the facts in the data. ${BASE_STYLE}\n${GUIDES.CLIENT_UPDATE}`,
      task: `Write the client update from the blocks above in at most ${CLIENT_UPDATE_MAX_WORDS} words, following the writing guide.`,
      data: [
        { label: 'Daily log', text: 'Daily log, 2026-12-28, progress 60%:\nHomepage and About page done. Blog layout 60%. Waiting for the client logo in SVG.' },
        { label: 'Writer', text: 'Sender first name: Arif\nClient username: david_k' },
      ],
    });
    const r = await groq.generate({ model, system: p.system, prompt: p.prompt, maxOutputTokens: 400 });
    const ok = r.text.length > 0 && wordCount(r.text) <= CLIENT_UPDATE_MAX_WORDS + 20 && r.tokensIn > 0;
    report('client update', ok, ok ? '' : 'empty or too long');
    failed ||= !ok;
  } catch (err) {
    report('client update', false, reason(err));
    failed = true;
  }

  try {
    const p = composePrompt({
      system: 'You summarise a short meeting transcript. Answer with one JSON object {"summary": string, "redFlags": array}.',
      task: 'Summarise the meeting in the Transcript block as JSON.',
      data: [{ label: 'Transcript', text: 'Client · 00:05 · Can we add a blog page?\nSales · 00:20 · Yes, we will add it after the homepage.\nClient · 00:40 · Great, thanks.' }],
    });
    const r = await groq.generate({ model, system: p.system, prompt: p.prompt, maxOutputTokens: 400, json: true, temperature: 0 });
    let ok = false;
    try {
      const j = JSON.parse(r.text) as { summary?: unknown };
      ok = typeof j.summary === 'string' && j.summary.length > 0;
    } catch {
      ok = false;
    }
    report('meeting summary (JSON)', ok, ok ? '' : 'not the expected JSON');
    failed ||= !ok;
  } catch (err) {
    report('meeting summary (JSON)', false, reason(err));
    failed = true;
  }
  if (failed) process.exitCode = 1;
};

void main();
