import dns from 'dns';
import http from 'http';
import https from 'https';
import net from 'net';

// Fetches a public web page for a link preview without letting a pasted link reach the inside of the network.
// The address check runs inside the connection's own DNS lookup, so the address that was checked is the one
// that is connected to (a name that answers differently a moment later cannot slip past), and it runs again
// for every redirect.

const v4 = (ip: string): number[] | null => {
  const p = ip.split('.').map(Number);
  return p.length === 4 && p.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) ? p : null;
};

export const isPublicIPv4 = (ip: string): boolean => {
  const p = v4(ip);
  if (!p) return false;
  const [a, b, c] = p;
  if (a === 0 || a === 10 || a === 127) return false; // this network, private, loopback
  if (a === 100 && b >= 64 && b <= 127) return false; // shared address space (CGNAT)
  if (a === 169 && b === 254) return false; // link-local, cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return false; // private
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false; // reserved, documentation
  if (a === 192 && b === 168) return false; // private
  if (a === 192 && b === 88 && c === 99) return false; // 6to4 relay
  if (a === 198 && (b === 18 || b === 19)) return false; // benchmarking
  if (a === 198 && b === 51 && c === 100) return false; // documentation
  if (a === 203 && b === 0 && c === 113) return false; // documentation
  return a < 224; // multicast and reserved
};

const expandV6 = (input: string): number[] | null => {
  let s = input.split('%')[0].toLowerCase();
  const lastColon = s.lastIndexOf(':');
  const tail = s.slice(lastColon + 1);
  if (tail.includes('.')) {
    const q = v4(tail);
    if (!q) return null;
    s = `${s.slice(0, lastColon + 1)}${((q[0] << 8) | q[1]).toString(16)}:${((q[2] << 8) | q[3]).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  if (fill < 0) return null;
  const all = [...head, ...Array<string>(fill).fill('0'), ...rest];
  if (all.length !== 8) return null;
  const nums = all.map((h) => (/^[0-9a-f]{1,4}$/.test(h) ? parseInt(h, 16) : NaN));
  return nums.some((n) => Number.isNaN(n)) ? null : nums;
};

export const isPublicIPv6 = (ip: string): boolean => {
  const g = expandV6(ip);
  if (!g) return false;
  // ::ffff:a.b.c.d is an IPv4 address in disguise.
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return isPublicIPv4(`${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`);
  if ((g[0] & 0xe000) !== 0x2000) return false; // only global unicast 2000::/3
  if (g[0] === 0x2002) return false; // 6to4 (carries an IPv4 address)
  if (g[0] === 0x2001 && (g[1] === 0 || g[1] === 2 || g[1] === 0xdb8 || (g[1] >= 0x10 && g[1] <= 0x2f))) return false; // Teredo, benchmarking, documentation, ORCHID
  if (g[0] === 0x3fff && g[1] < 0x1000) return false; // documentation
  return true;
};

export const isPublicAddress = (ip: string): boolean => (net.isIPv4(ip) ? isPublicIPv4(ip) : net.isIPv6(ip) ? isPublicIPv6(ip) : false);

export type AddressCheck = (ip: string) => boolean;

type LookupCallback = (err: NodeJS.ErrnoException | null, address?: string | dns.LookupAddress[], family?: number) => void;

const guardedLookup =
  (check: AddressCheck) =>
  (hostname: string, options: dns.LookupOptions, callback: LookupCallback): void => {
    dns.lookup(hostname, { all: true, verbatim: true }, (err, addresses) => {
      if (err) return callback(err);
      if (addresses.length === 0 || !addresses.every((a) => check(a.address))) return callback(Object.assign(new Error('Address not allowed'), { code: 'EADDRNOTALLOWED' }));
      if (options.all) return callback(null, addresses);
      callback(null, addresses[0].address, addresses[0].family);
    });
  };

export type SafeFetchOptions = {
  /** Which addresses may be connected to. Tests loosen this; the service always uses the default. */
  check?: AddressCheck;
  /** Ports that may be used. The default is the web ports only; tests add the port of a local test server. */
  ports?: ReadonlySet<string>;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
};

export type Page = { url: string; html: string };

export const WEB_PORTS: ReadonlySet<string> = new Set(['', '80', '443']);

/** Throws when the address is not one we will fetch. */
const checkTarget = (url: URL, check: AddressCheck, ports: ReadonlySet<string>): void => {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Only web addresses are allowed');
  if (url.username || url.password) throw new Error('Addresses with a login are not allowed');
  if (!ports.has(url.port)) throw new Error('This port is not allowed');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  // An address typed as numbers never reaches the DNS lookup, so it is checked here (the URL parser has already
  // turned forms like 2130706433 or 0x7f.1 into dotted numbers).
  if (net.isIP(host) && !check(host)) throw new Error('Address not allowed');
};

type Hop = { status: number; location?: string; html: string };

const once = (url: URL, check: AddressCheck, deadline: number, maxBytes: number): Promise<Hop> =>
  request(url, check, deadline, maxBytes, HTML_KIND).then((r) => {
    if (!r.body) return { status: r.status, location: r.location, html: '' };
    const charset = /charset=([\w-]+)/.exec(r.type)?.[1] ?? 'utf-8';
    let text: string;
    try {
      text = new TextDecoder(charset).decode(r.body);
    } catch {
      text = r.body.toString('utf8');
    }
    return { status: r.status, html: text };
  });

/** What one fetch accepts: the Accept header, which content types are read, and what happens past the size limit. */
type Kind = { accept: string; allowType: (type: string) => boolean; overLimit: 'truncate' | 'refuse' };

const HTML_KIND: Kind = {
  accept: 'text/html,application/xhtml+xml',
  allowType: (t) => t.includes('text/html') || t.includes('application/xhtml'),
  overLimit: 'truncate', // enough: the title and description are near the top
};

/** Raster images only. SVG is refused: it can carry script. */
export const IMAGE_TYPES: ReadonlySet<string> = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);

const IMAGE_KIND: Kind = {
  accept: 'image/jpeg,image/png,image/gif,image/webp',
  allowType: (t) => IMAGE_TYPES.has(t.split(';')[0].trim()),
  overLimit: 'refuse',
};

type Raw = { status: number; location?: string; type: string; body: Buffer | null };

const request = (url: URL, check: AddressCheck, deadline: number, maxBytes: number, kind: Kind): Promise<Raw> =>
  new Promise((resolve, reject) => {
    const lib = url.protocol === 'https:' ? https : http;
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const req = lib.request(
      url,
      {
        method: 'GET',
        agent: false,
        lookup: guardedLookup(check) as unknown as net.LookupFunction,
        headers: { 'User-Agent': 'LinkPreview/1.0', Accept: kind.accept, 'Accept-Encoding': 'identity' },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.resume();
          return finish(() => resolve({ status, location: res.headers.location, type: '', body: null }));
        }
        const type = String(res.headers['content-type'] ?? '').toLowerCase();
        const declared = Number(res.headers['content-length'] ?? NaN);
        if (status !== 200 || !kind.allowType(type) || (kind.overLimit === 'refuse' && declared > maxBytes)) {
          res.destroy();
          return finish(() => resolve({ status, type, body: null }));
        }
        const chunks: Buffer[] = [];
        let size = 0;
        const done = () => finish(() => resolve({ status, type, body: Buffer.concat(chunks) }));
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) {
            res.destroy();
            if (kind.overLimit === 'refuse') return finish(() => resolve({ status, type, body: null }));
            chunks.push(chunk.subarray(0, chunk.length - (size - maxBytes)));
            return done();
          }
          chunks.push(chunk);
        });
        res.on('end', done);
        res.on('error', (err) => finish(() => reject(err)));
      },
    );
    const timer = setTimeout(() => {
      req.destroy(new Error('Timed out'));
      finish(() => reject(new Error('Timed out')));
    }, Math.max(1, deadline - Date.now()));
    req.on('error', (err) => finish(() => reject(err)));
    req.end();
  });

/**
 * The HTML of a public web page, or null when it cannot be had: not a web address, an address that is not
 * public, too many redirects, too slow, not HTML, or an error. Never throws for those; the caller just shows no preview.
 */
export const fetchHtml = async (rawUrl: string, options: SafeFetchOptions = {}): Promise<Page | null> => {
  const { check = isPublicAddress, ports = WEB_PORTS, timeoutMs = 3000, maxBytes = 512 * 1024, maxRedirects = 3 } = options;
  const deadline = Date.now() + timeoutMs;
  try {
    let url = new URL(rawUrl);
    for (let hop = 0; hop <= maxRedirects; hop++) {
      checkTarget(url, check, ports);
      const res = await once(url, check, deadline, maxBytes);
      if (res.status >= 300 && res.status < 400) {
        if (!res.location) return null;
        url = new URL(res.location, url);
        continue;
      }
      return res.html ? { url: url.toString(), html: res.html } : null;
    }
    return null;
  } catch {
    return null;
  }
};

export type FetchedImage = { url: string; type: string; bytes: Buffer };

/** The real type from the first bytes. The declared type must agree, so an HTML page sent as image/png is refused. */
export const sniffImage = (b: Buffer): string | null => {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (b.length >= 6 && /^GIF8[79]a$/.test(b.subarray(0, 6).toString('latin1'))) return 'image/gif';
  if (b.length >= 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
};

/**
 * A public image (T-146), with the same address, port and redirect guards as fetchHtml. Null when it cannot be
 * had: not public, not a JPEG/PNG/GIF/WebP (by header and by its bytes), larger than maxBytes (1 MB), too slow.
 */
export const fetchImage = async (rawUrl: string, options: SafeFetchOptions = {}): Promise<FetchedImage | null> => {
  const { check = isPublicAddress, ports = WEB_PORTS, timeoutMs = 3000, maxBytes = 1024 * 1024, maxRedirects = 3 } = options;
  const deadline = Date.now() + timeoutMs;
  try {
    let url = new URL(rawUrl);
    for (let hop = 0; hop <= maxRedirects; hop++) {
      checkTarget(url, check, ports);
      const res = await request(url, check, deadline, maxBytes, IMAGE_KIND);
      if (res.status >= 300 && res.status < 400) {
        if (!res.location) return null;
        url = new URL(res.location, url);
        continue;
      }
      if (!res.body || res.body.length === 0) return null;
      const type = sniffImage(res.body);
      if (!type || type !== res.type.split(';')[0].trim()) return null;
      return { url: url.toString(), type, bytes: res.body };
    }
    return null;
  } catch {
    return null;
  }
};
