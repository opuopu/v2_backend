import dns from 'dns';
import http from 'http';
import type { AddressInfo } from 'net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { fetchHtml, fetchImage, isPublicAddress } from '../../src/lib/safeFetch';
import { parseImageUrl, parsePreview } from '../../src/modules/Message/linkPreview.parse';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('rest-of-png')]);

// A local test server: only 127.0.0.1 is allowed, and on any port. The real rules are tested without these.
let testPorts: ReadonlySet<string> = new Set();
const loopbackOk = { check: (ip: string) => ip === '127.0.0.1', get ports() { return testPorts; } };

describe('which addresses are public', () => {
  it.each([
    '0.0.0.0', '10.1.2.3', '127.0.0.1', '127.255.255.254', '169.254.169.254', '172.16.0.1', '172.31.255.255', '192.168.1.1', '100.64.0.1', '100.127.255.255',
    '192.0.0.1', '192.0.2.5', '198.18.0.1', '198.51.100.7', '203.0.113.9', '224.0.0.1', '240.0.0.1', '255.255.255.255',
    '::', '::1', 'fe80::1', 'fc00::1', 'fd12:3456::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:10.0.0.1', '::ffff:169.254.169.254',
    '2002:7f00:1::', '2001:db8::1', '2001::1', '64:ff9b::7f00:1', 'not an address', '', '1.2.3', '999.1.1.1',
  ])('refuses %s', (ip) => {
    expect(isPublicAddress(ip)).toBe(false);
  });

  it.each(['8.8.8.8', '1.1.1.1', '93.184.216.34', '172.15.0.1', '172.32.0.1', '100.63.255.255', '100.128.0.1', '2606:4700:4700::1111', '2a00:1450:4001::200e', '::ffff:8.8.8.8'])('allows %s', (ip) => {
    expect(isPublicAddress(ip)).toBe(true);
  });
});

describe('the fetch', () => {
  let server: http.Server;
  let port: number;
  const seen: string[] = [];
  const route = (req: http.IncomingMessage, res: http.ServerResponse) => {
    seen.push(req.url ?? '');
    const url = req.url ?? '';
    if (url === '/page') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end('<html><head><title>Hello</title></head><body>hi</body></html>');
    }
    if (url === '/latin1') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=iso-8859-1' });
      return res.end(Buffer.from('<title>Caf\xe9</title>', 'latin1'));
    }
    if (url === '/big') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.write('<title>Big</title>');
      return res.end('x'.repeat(2_000_000));
    }
    if (url === '/json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end('{"a":1}');
    }
    if (url === '/slow') return; // never answers
    if (url === '/redirect') {
      res.writeHead(302, { Location: '/page' });
      return res.end();
    }
    if (url.startsWith('/loop')) {
      res.writeHead(302, { Location: `/loop${seen.length}` });
      return res.end();
    }
    if (url === '/to-blocked') {
      res.writeHead(302, { Location: `http://127.0.0.2:${port}/secret` });
      return res.end();
    }
    if (url === '/img.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      return res.end(PNG);
    }
    if (url === '/img-redirect') {
      res.writeHead(302, { Location: '/img.png' });
      return res.end();
    }
    if (url === '/img-to-blocked') {
      res.writeHead(302, { Location: `http://127.0.0.2:${port}/img.png` });
      return res.end();
    }
    if (url === '/fake.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      return res.end('<html><script>alert(1)</script></html>');
    }
    if (url === '/drawing.svg') {
      res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
      return res.end('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    }
    if (url === '/huge.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      return res.end(Buffer.concat([PNG, Buffer.alloc(1024 * 1024 + 1)]));
    }
    if (url === '/huge-stream.png') {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Transfer-Encoding': 'chunked' });
      res.write(PNG);
      for (let i = 0; i < 20; i++) res.write(Buffer.alloc(64 * 1024));
      return res.end();
    }
    if (url === '/not-found') {
      res.writeHead(404, { 'Content-Type': 'text/html' });
      return res.end('<title>Gone</title>');
    }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<title>Other</title>');
  };

  beforeAll(async () => {
    server = http.createServer(route);
    await new Promise<void>((r) => server.listen(0, '0.0.0.0', r));
    port = (server.address() as AddressInfo).port;
    testPorts = new Set(['', '80', '443', String(port)]);
  });
  afterAll(() => {
    server.closeAllConnections?.();
    server.close();
  });
  afterEach(() => {
    seen.length = 0;
    vi.restoreAllMocks();
  });

  const base = () => `http://127.0.0.1:${port}`;

  it('never connects to a private address with the real rules', async () => {
    for (const target of [`http://127.0.0.1:${port}/page`, `http://localhost:${port}/page`, `http://[::1]:${port}/page`, `http://2130706433:${port}/page`, `http://0x7f.1:${port}/page`, `http://0:${port}/page`]) {
      expect(await fetchHtml(target), target).toBeNull();
    }
    expect(seen).toEqual([]);
  });

  it('refuses other schemes, logins in the address and odd ports without connecting', async () => {
    for (const target of ['ftp://example.com/x', 'file:///etc/passwd', 'gopher://example.com', 'javascript:alert(1)', 'http://user:pass@example.com/', 'http://example.com:8080/', 'http://example.com:22/', 'not a url', '']) {
      expect(await fetchHtml(target), target).toBeNull();
    }
  });

  it('checks every address a name resolves to, so a mixed answer is refused', async () => {
    const spy = vi.spyOn(dns, 'lookup').mockImplementation(((_h: string, _o: unknown, cb: (e: null, a: { address: string; family: number }[]) => void) => {
      cb(null, [{ address: '8.8.8.8', family: 4 }, { address: '10.0.0.5', family: 4 }]);
    }) as never);
    expect(await fetchHtml(`http://rebind.example/page`)).toBeNull();
    expect(spy).toHaveBeenCalled();
    expect(seen).toEqual([]);
  });

  it('returns the page and its final address when the address is allowed', async () => {
    const page = await fetchHtml(`${base()}/page`, loopbackOk);
    expect(page?.html).toContain('<title>Hello</title>');
    expect(page?.url).toBe(`${base()}/page`);
  });

  it('follows a redirect and re-checks where it goes', async () => {
    expect((await fetchHtml(`${base()}/redirect`, loopbackOk))?.url).toBe(`${base()}/page`);
    seen.length = 0;
    expect(await fetchHtml(`${base()}/to-blocked`, loopbackOk)).toBeNull();
    expect(seen).toEqual(['/to-blocked']); // the address it pointed to was never asked for
  });

  it('gives up after 3 redirects', async () => {
    expect(await fetchHtml(`${base()}/loop`, loopbackOk)).toBeNull();
    expect(seen.length).toBeLessThanOrEqual(4);
  });

  it('stops reading at the size cap', async () => {
    const page = await fetchHtml(`${base()}/big`, { ...loopbackOk, maxBytes: 64 * 1024 });
    expect(page).not.toBeNull();
    expect(page!.html.length).toBeLessThanOrEqual(64 * 1024);
    expect(page!.html).toContain('<title>Big</title>');
  });

  it('gives up on a page that never answers', async () => {
    const started = Date.now();
    expect(await fetchHtml(`${base()}/slow`, { ...loopbackOk, timeoutMs: 300 })).toBeNull();
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('wants HTML and a 200 answer', async () => {
    expect(await fetchHtml(`${base()}/json`, loopbackOk)).toBeNull();
    expect(await fetchHtml(`${base()}/not-found`, loopbackOk)).toBeNull();
  });

  it('reads the declared character set', async () => {
    expect((await fetchHtml(`${base()}/latin1`, loopbackOk))?.html).toContain('Café');
  });

  describe('preview images (T-146)', () => {
    it('fetches an allowed raster image, following a redirect', async () => {
      const img = await fetchImage(`${base()}/img-redirect`, loopbackOk);
      expect(img).toMatchObject({ url: `${base()}/img.png`, type: 'image/png' });
      expect(img!.bytes.equals(PNG)).toBe(true);
    });

    it('refuses an image on a private address with the real rules, without connecting', async () => {
      for (const target of [`http://127.0.0.1:${port}/img.png`, `http://localhost:${port}/img.png`, 'http://169.254.169.254/latest/meta-data', `http://[::1]:${port}/img.png`]) {
        expect(await fetchImage(target), target).toBeNull();
      }
      expect(seen).toEqual([]);
    });

    it('refuses a redirect to a private address', async () => {
      expect(await fetchImage(`${base()}/img-to-blocked`, loopbackOk)).toBeNull();
      expect(seen).toEqual(['/img-to-blocked']);
    });

    it('refuses what is not a raster image: HTML, SVG, and HTML sent as image/png', async () => {
      expect(await fetchImage(`${base()}/page`, loopbackOk)).toBeNull();
      expect(await fetchImage(`${base()}/drawing.svg`, loopbackOk)).toBeNull();
      expect(await fetchImage(`${base()}/fake.png`, loopbackOk)).toBeNull();
    });

    it('refuses a file over 1 MB, declared or streamed', async () => {
      expect(await fetchImage(`${base()}/huge.png`, loopbackOk)).toBeNull();
      expect(await fetchImage(`${base()}/huge-stream.png`, loopbackOk)).toBeNull();
    });
  });
});

describe('the page image tag', () => {
  it('reads og:image, makes it absolute, and drops other schemes', () => {
    expect(parseImageUrl('<head><meta property="og:image" content="/a.png"></head>', 'https://ex.test/p/q')).toBe('https://ex.test/a.png');
    expect(parseImageUrl('<head><meta name="twitter:image" content="https://cdn.test/b.jpg?x=1&amp;y=2"></head>', 'https://ex.test/')).toBe('https://cdn.test/b.jpg?x=1&y=2');
    expect(parseImageUrl('<head><meta property="og:image" content="javascript:alert(1)"></head>', 'https://ex.test/')).toBeNull();
    expect(parseImageUrl('<head><meta property="og:image" content="data:image/png;base64,AAAA"></head>', 'https://ex.test/')).toBeNull();
    expect(parseImageUrl('<head><title>none</title></head>', 'https://ex.test/')).toBeNull();
  });
});

describe('reading a page’s own tags', () => {
  const page = (head: string) => `<html><head>${head}</head><body><title>not this</title></body></html>`;

  it('prefers the share tags and falls back to the plain ones', () => {
    const rich = parsePreview(page('<title>Plain</title><meta property="og:title" content="Shared title"><meta property="og:description" content="Shared description"><meta property="og:site_name" content="Example News">'), 'https://www.example.com/a');
    expect(rich).toEqual({ url: 'https://www.example.com/a', title: 'Shared title', description: 'Shared description', siteName: 'Example News' });
    const plain = parsePreview(page('<title>  Plain\n title </title><meta name="description" content="Plain description">'), 'https://www.example.com/a');
    expect(plain).toMatchObject({ title: 'Plain title', description: 'Plain description', siteName: 'example.com' });
  });

  it('turns entities into text, strips tags, and cuts long text', () => {
    const p = parsePreview(page(`<title>Fish &amp; Chips &#39;n&#x27; <b>Peas</b> &lt;3</title><meta name="description" content="${'word '.repeat(200)}">`), 'https://a.test/');
    expect(p?.title).toBe("Fish & Chips 'n' Peas <3");
    expect(p!.description!.length).toBeLessThanOrEqual(300);
    expect(p!.description!.endsWith('…')).toBe(true);
  });

  it('shows script and markup from the page as plain text, never as markup', () => {
    const p = parsePreview(page('<title><img src=x onerror=alert(1)>Click</title>'), 'https://a.test/');
    expect(p?.title).toBe('Click');
    expect(parsePreview(page('<meta property="og:title" content="&lt;script&gt;alert(1)&lt;/script&gt;">'), 'https://a.test/')?.title).toBe('<script>alert(1)</script>');
  });

  it('gives nothing for a page without a title, and ignores tags in the body', () => {
    expect(parsePreview('<html><head></head><body><title>x</title></body></html>', 'https://a.test/')).toBeNull();
    expect(parsePreview(page('<title>   </title>'), 'https://a.test/')).toBeNull();
    expect(parsePreview(page('<title>T</title><meta property=\'og:description\' content=\'single quotes\'>'), 'https://a.test/')?.description).toBe('single quotes');
  });
});
