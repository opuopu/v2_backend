import sanitizeHtml from 'sanitize-html';

// Rich text is cleaned on the server before it is saved, so every client can render it safely.
const RICH_TEXT = {
  allowedTags: [
    'p', 'br', 'strong', 'b', 'em', 'i', 'u', 's', 'ul', 'ol', 'li', 'blockquote', 'code', 'pre',
    'h1', 'h2', 'h3', 'h4', 'a', 'hr',
  ],
  allowedAttributes: { a: ['href', 'title', 'target', 'rel'] },
  allowedSchemes: ['http', 'https', 'mailto'],
  allowProtocolRelative: false,
  transformTags: {
    a: sanitizeHtml.simpleTransform('a', { rel: 'noopener noreferrer', target: '_blank' }),
  },
} satisfies sanitizeHtml.IOptions;

export const sanitizeRichText = (html: string): string => sanitizeHtml(html, RICH_TEXT).trim();

/** Plain text only: every tag is removed and the text is kept. */
export const stripTags = (text: string): string =>
  sanitizeHtml(text, { allowedTags: [], allowedAttributes: {}, disallowedTagsMode: 'discard' })
    .replace(/&amp;/g, '&')
    .trim();
