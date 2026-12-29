// ADR 0141 §7: a short writing guide and two good examples for every Portal Bot quick question. Pure text, no
// imports, so prompts, tests and the smoke script can share it. The examples are about invented projects: the
// model is told to copy their shape only, never their facts.

/** What the stored text shows where the model wrote a date, price or feature that is not in the sources. */
export const DATE_MARK = '[date?]';
export const PRICE_MARK = '[price?]';
export const FEATURE_MARK = '[feature?]';

/** Client update word limit (ADR 0141 §7). "Make shorter" halves it. */
export const CLIENT_UPDATE_MAX_WORDS = 90;
export const SHORTER_MAX_WORDS = 45;

export const BASE_STYLE =
  'Write plain, polite, confident English in short sentences. No excuses, no filler, no hype, no emoji, no markdown. ' +
  'Never name internal tools, teams, tickets, staff roles or portal features. ' +
  `Never promise or mention any date, deadline, time, price, amount, discount or feature that is not written in the data. If a next step needs one that is not there, write ${DATE_MARK}, ${PRICE_MARK} or ${FEATURE_MARK} in its place.`;

export const CLIENT_MESSAGE_SHAPE =
  'Shape of a client message, each part on its own line: a greeting with the client\'s name ("Hi <name>,"; use the name only if the data gives one, otherwise "Hi there,"), ' +
  'then the real progress, then one clear next step, then a sign-off line ("Thanks," or similar) and the sender\'s first name on the last line.';

const examples = (a: string, b: string) =>
  `Two good examples. They are about invented projects: copy their shape and tone only, never their facts.\nExample 1:\n${a}\nExample 2:\n${b}`;

export type GuideKey =
  | 'CLIENT_UPDATE'
  | 'CALM'
  | 'SHORTER'
  | 'SUMMARY'
  | 'OPEN_ITEMS'
  | 'NEXT_UPDATE_SALES'
  | 'NEXT_UPDATE_OPERATION'
  | 'HANDOVER'
  | 'DEADLINE_RISK'
  | 'MEETINGS'
  | 'DELIVERY_CHECK'
  | 'ASK';

export const GUIDES: Record<GuideKey, string> = {
  CLIENT_UPDATE: [
    `Writing guide: a client update of at most ${CLIENT_UPDATE_MAX_WORDS} words. ${CLIENT_MESSAGE_SHAPE}`,
    'Say what is done and what is in progress in concrete words. Ask the client for anything the data says is needed from them.',
    examples(
      'Hi Sarah,\nThe product pages and the cart are done, and checkout is about half finished.\nCould you send the shipping rates? That is the last thing we need for checkout.\nThanks,\nRafi',
      "Hi there,\nThe logo concepts are ready and the colour palette is set.\nWe are now preparing the final files and will share them for your review by [date?].\nBest regards,\nNadia",
    ),
  ].join('\n'),
  CALM: [
    `Writing guide: one short message to a client who is worried, at most ${CLIENT_UPDATE_MAX_WORDS} words. ${CLIENT_MESSAGE_SHAPE}`,
    'First acknowledge the worry in one sentence without apologising for things that did not happen. Then state real progress from the data. ' +
      'Then give one clear next step and when they will hear from us (only a time that is in the data; otherwise "soon" or the marker).',
    examples(
      "Hi Sarah,\nI understand you want to be sure this is on track, and it is.\nThe product pages and the cart are done, and checkout is moving well.\nI will send you a full update with screenshots tomorrow.\nThanks for your patience,\nRafi",
      'Hi there,\nThank you for checking in, I know the timing matters to you.\nThe main layout is finished and the content pages are in progress.\nYou will hear from me again by [date?] with a preview link.\nBest regards,\nNadia',
    ),
  ].join('\n'),
  SHORTER: [
    `Writing guide: make the message shorter, at most ${SHORTER_MAX_WORDS} words. Keep the greeting, the most important progress, the next step and the sign-off. Add nothing new.`,
    examples(
      'Hi Sarah,\nThe cart is done and checkout is half finished. Could you send the shipping rates?\nThanks,\nRafi',
      'Hi there,\nThe logo concepts are ready. Final files come next for your review.\nBest regards,\nNadia',
    ),
  ].join('\n'),
  SUMMARY: [
    'Writing guide: a quick summary a busy colleague can read in ten seconds. Facts only, newest state first, no opinions.',
    examples(
      '- Client wants a five-page shop site\n- Home and product pages done\n- Checkout in progress\n- Waiting on the client for shipping rates\nStatus: In progress, 60%',
      '- Client wants a logo and brand colours\n- Three concepts shared, client picked one\n- Final files not started\nStatus: Revision, 40%',
    ),
  ].join('\n'),
  OPEN_ITEMS: [
    'Writing guide: one line per open item, saying what it is, who it waits on and for how long. Oldest first. No advice.',
    examples('- Client issue, waiting on Operation, open 30 h\n- Question about the font, no reply yet, waiting on Sales, 5 h', '- Delivery requested, waiting on Operation, open 2 h'),
  ].join('\n'),
  NEXT_UPDATE_SALES: [
    'Writing guide: a short, friendly message to the colleagues doing the work. Answer what they asked if the data answers it, pass on what the client wants, ask for what is missing. One idea per sentence.',
    examples(
      'Hi team, the client confirmed the blue colour set. Please use it on all pages. Could you share a preview of the home page when it is ready?',
      'Hi team, the client sent the logo as an SVG, it is in the thread. Can you tell us what else you need for the header?',
    ),
  ].join('\n'),
  NEXT_UPDATE_OPERATION: [
    'Writing guide: a short work update for the colleagues who talk to the client. What was done, what is next, the progress, and any question for the client.',
    examples(
      'Hi, the home and About pages are done and the blog layout is at 60%. Next is the contact page. Can the client send the logo as an SVG?',
      'Hi, all product images are edited and uploaded. Progress is 80%. We will start the final check next.',
    ),
  ].join('\n'),
  HANDOVER: [
    'Writing guide: a handover note for the next person. Short lines, the most urgent thing last as the first thing to do.',
    examples(
      '- Stage: In progress, 60%\n- Done last: product pages\n- Waiting: shipping rates from the client\n- Deadline: as in the facts\n- Promised: preview after checkout\n- First thing: finish checkout',
      '- Stage: Revision, 40%\n- Done last: concept 2 colours changed\n- Waiting: nothing\n- First thing: send final files for review',
    ),
  ].join('\n'),
  DEADLINE_RISK: [
    'Writing guide: a clear verdict first, then the reasons with numbers from the facts. No guessing.',
    examples('Risk: Low\n- 4 of 5 pages done with 6 days left\n- Nothing is blocked', 'Risk: High\n- 1 day left and progress is 40%\n- The client has not sent the content yet'),
  ].join('\n'),
  MEETINGS: [
    'Writing guide: one line per meeting with the date and what was decided, then its open action items. Upcoming first.',
    examples('Upcoming: Jan 4, review of the home page\nDec 28: client approved the layout. Action: send the colour options', 'No meetings on this project.'),
  ].join('\n'),
  DELIVERY_CHECK: [
    'Writing guide: a clear verdict first, then one line per missing item. Only what the data shows.',
    examples('Ready: No\n- QC not passed yet\n- No Delivery update with files in the thread', 'Ready: Yes\n- QC passed and the Delivery update with files is in the thread'),
  ].join('\n'),
  ASK: [
    'Writing guide: answer in one short paragraph of plain sentences. Start with the direct answer, then the one or two facts behind it.',
    examples('A little. 2 of 4 pages are done with 5 days left, and the header waits for the client\'s logo.', 'Blue and white. The client chose them in the thread after the second concept.'),
  ].join('\n'),
};

/** Word count, for the client update limit. */
export const wordCount = (text: string): number => text.split(/\s+/).filter(Boolean).length;

/**
 * Keeps whole sentences until the word limit; the last line (the sign-off name) is kept when the text was cut, so a
 * message never loses its sign-off. Line breaks are kept.
 */
export const capWords = (text: string, max: number): string => {
  if (wordCount(text) <= max) return text.trim();
  const lines = text.trim().split('\n').map((l) => l.trim()).filter(Boolean);
  const tail = lines.length > 2 && wordCount(lines[lines.length - 1]) <= 3 ? lines.splice(-1) : [];
  const signOff = tail.length && lines.length > 1 && wordCount(lines[lines.length - 1]) <= 4 ? lines.splice(-1) : [];
  let budget = max - wordCount([...signOff, ...tail].join(' '));
  const kept: string[] = [];
  for (const line of lines) {
    const parts = line.split(/(?<=[.!?])\s+/);
    const keep: string[] = [];
    for (const p of parts) {
      const n = wordCount(p);
      if (n > budget) break;
      keep.push(p);
      budget -= n;
    }
    if (keep.length) kept.push(keep.join(' '));
    if (keep.length < parts.length) break;
  }
  return [...kept, ...signOff, ...tail].join('\n');
};
