import { describe, expect, it, vi } from 'vitest';

// ADR 0141 §7: writing guides with two examples for every quick question, the short [date?] / [price?] markers,
// "Calm a worried client" (mode 'calm'), "Make shorter" (style 'shorter') and the word cap.

vi.mock('../../src/lib/prisma', () => ({ prisma: {} }));

import { CLIENT_UPDATE_MAX_WORDS, DATE_MARK, GUIDES, PRICE_MARK, SHORTER_MAX_WORDS, capWords, wordCount } from '../../src/modules/Ai/features/writingGuides';
import { DATE_REMOVED, PRICE_REMOVED, checkFacts, clientUpdateInput, clientUpdateSystem, clientUpdateTask } from '../../src/modules/Ai/features/clientUpdate';
import { THREAD_BOT_TASKS, splitThreadDraft, threadBotInput, threadBotPrompt } from '../../src/modules/Ai/features/threadBot';

const hasGuide = (text: string) => text.includes('Writing guide:') && text.includes('Example 1:') && text.includes('Example 2:');

describe('writing guides', () => {
  it('every guide has a writing guide and two examples', () => {
    for (const [key, g] of Object.entries(GUIDES)) expect(hasGuide(g), key).toBe(true);
  });

  it('every thread bot quick question carries its guide, both sides', () => {
    for (const task of THREAD_BOT_TASKS)
      for (const side of ['SALES', 'OPERATION']) {
        const p = threadBotPrompt(task, side);
        expect(hasGuide(p.system), `${task} ${side}`).toBe(true);
      }
    expect(threadBotPrompt('NEXT_UPDATE', 'SALES').system).toContain(GUIDES.NEXT_UPDATE_SALES);
    expect(threadBotPrompt('NEXT_UPDATE', 'OPERATION').system).toContain(GUIDES.NEXT_UPDATE_OPERATION);
  });

  it('the client update prompt says greeting → progress → next step → sign-off, at most 90 words, no invented facts', () => {
    const s = clientUpdateSystem('update');
    expect(hasGuide(s)).toBe(true);
    expect(s).toContain('greeting');
    expect(s).toContain('sign-off');
    expect(s).toContain(`at most ${CLIENT_UPDATE_MAX_WORDS} words`);
    expect(s).toContain('Never promise or mention any date');
    expect(s).toContain(DATE_MARK);
    expect(clientUpdateTask('update')).toContain(`${CLIENT_UPDATE_MAX_WORDS} words`);
  });
});

describe('markers', () => {
  it('a date or price not in the sources becomes [date?] / [price?]', () => {
    expect(DATE_REMOVED).toBe('[date?]');
    expect(PRICE_REMOVED).toBe('[price?]');
    const out = checkFacts('Hi David,\nWe will share a preview by Jan 5 for $200.\nThanks,\nArif', 'Daily log, 2026-12-28: homepage done, $150 paid.');
    expect(out.text).toBe(`Hi David,\nWe will share a preview by ${DATE_MARK} for ${PRICE_MARK}.\nThanks,\nArif`);
    expect(out).toMatchObject({ dates: 1, prices: 1 });
    expect(checkFacts('Paid $150 on Dec 28.', 'Daily log, 2026-12-28: $150 paid.').text).toBe('Paid $150 on Dec 28.');
  });
});

describe('calm a worried client', () => {
  it('mode calm is accepted and changes the prompt: acknowledge the worry, real progress, one next step', () => {
    expect(clientUpdateInput.parse({ mode: 'calm' })).toEqual({ mode: 'calm' });
    expect(clientUpdateInput.safeParse({ mode: 'angry' }).success).toBe(false);
    const s = clientUpdateSystem('calm');
    expect(s).toContain('worried');
    expect(s).toContain(GUIDES.CALM);
    expect(s).toContain('acknowledge the worry');
    expect(s).not.toContain(GUIDES.CLIENT_UPDATE);
    expect(clientUpdateTask('calm')).toContain('worried client');
  });
});

describe('make shorter', () => {
  it('style shorter is accepted by both inputs and asks for fewer words', () => {
    expect(clientUpdateInput.parse({ style: 'shorter' })).toEqual({ style: 'shorter' });
    expect(clientUpdateInput.safeParse({ style: 'longer' }).success).toBe(false);
    expect(clientUpdateTask('update', 'shorter')).toContain(`${SHORTER_MAX_WORDS} words`);
    expect(threadBotInput.parse({ task: 'NEXT_UPDATE', side: 'SALES', style: 'shorter' })).toMatchObject({ style: 'shorter' });
    const p = threadBotPrompt('NEXT_UPDATE', 'SALES', 'shorter');
    expect(p.task).toContain(`${SHORTER_MAX_WORDS} words`);
    expect(p.system).toContain(GUIDES.SHORTER);
    expect(p.tokens).toBeLessThanOrEqual(300);
    // Not a draft: the style changes nothing.
    expect(threadBotPrompt('SUMMARY', 'SALES', 'shorter')).toEqual(threadBotPrompt('SUMMARY', 'SALES'));
  });

  it('capWords keeps whole sentences and the sign-off', () => {
    const long = `Hi David,\n${'The homepage is done and looks good. '.repeat(20).trim()}\nThanks,\nArif`;
    const out = capWords(long, 45);
    expect(wordCount(out)).toBeLessThanOrEqual(45);
    expect(out.startsWith('Hi David,')).toBe(true);
    expect(out.endsWith('Thanks,\nArif')).toBe(true);
    expect(capWords('Short one.', 45)).toBe('Short one.');
  });
});

describe('thread draft source line', () => {
  it('splits the stored draft from its source line', () => {
    expect(splitThreadDraft('Hi team, logo is in.\nSource: thread 2026-12-28T10:00:00.000Z')).toEqual({ text: 'Hi team, logo is in.', at: '2026-12-28T10:00:00.000Z', hasSource: true });
    expect(splitThreadDraft('Hi team.\nSource: thread none')).toMatchObject({ at: null, hasSource: true });
    expect(splitThreadDraft('- Summary line')).toEqual({ text: '- Summary line', at: null, hasSource: false });
  });
});
