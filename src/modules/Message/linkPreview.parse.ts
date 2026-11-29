export type Preview = { url: string; title: string; description: string | null; siteName: string };

const MAX_TITLE = 150;
const MAX_DESCRIPTION = 300;

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

const decode = (s: string): string =>
  s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code: string) => {
    if (code[0] === '#') {
      const n = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isInteger(n) && n > 31 && n < 0x110000 ? String.fromCodePoint(n) : ' ';
    }
    return ENTITIES[code.toLowerCase()] ?? whole;
  });

/** Plain text only: no tags, no control characters, one line, a sensible length. */
const clean = (s: string | undefined, max: number): string | null => {
  if (!s) return null;
  // eslint-disable-next-line no-control-regex
  const text = decode(s.replace(/<[^>]*>/g, ' ')).replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!text) return null;
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
};

const attrsOf = (tag: string): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(/([a-zA-Z:_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) out[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? '';
  return out;
};

const headOf = (html: string) => html.slice(0, html.search(/<\/head>/i) > 0 ? html.search(/<\/head>/i) : undefined);

const metaOf = (head: string): Record<string, string> => {
  const meta: Record<string, string> = {};
  for (const m of head.matchAll(/<meta\s[^>]*>/gi)) {
    const a = attrsOf(m[0]);
    const key = (a.property ?? a.name ?? '').toLowerCase();
    if (key && a.content && !(key in meta)) meta[key] = a.content;
  }
  return meta;
};

/**
 * The page's own image (og:image, T-146) as an absolute web address, or null. The server fetches it through
 * safeFetch; this address is never sent to the browser.
 */
export const parseImageUrl = (html: string, pageUrl: string): string | null => {
  const meta = metaOf(headOf(html));
  const raw = (meta['og:image:secure_url'] ?? meta['og:image'] ?? meta['og:image:url'] ?? meta['twitter:image'] ?? '').trim();
  if (!raw || raw.length > 2000) return null;
  try {
    const url = new URL(decode(raw), pageUrl);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : null;
  } catch {
    return null;
  }
};

/** Title, description and site name from a page's own tags. Null when the page has no usable title. */
export const parsePreview = (html: string, pageUrl: string): Preview | null => {
  const head = headOf(html);
  const meta = metaOf(head);
  const titleTag = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(head)?.[1];
  const title = clean(meta['og:title'] ?? meta['twitter:title'] ?? titleTag, MAX_TITLE);
  if (!title) return null;
  let host = '';
  try {
    host = new URL(pageUrl).hostname.replace(/^www\./, '');
  } catch {
    // A page address that does not parse has no host to show.
  }
  return {
    url: pageUrl,
    title,
    description: clean(meta['og:description'] ?? meta['twitter:description'] ?? meta['description'], MAX_DESCRIPTION),
    siteName: clean(meta['og:site_name'], 60) ?? host,
  };
};
