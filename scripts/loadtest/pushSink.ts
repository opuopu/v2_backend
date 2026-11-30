import { execFileSync } from 'child_process';
import fs from 'fs';
import https from 'https';
import path from 'path';
import type { PushArrival } from './metrics';

// ADR 0051 (T-228): a local stand-in for browser push services. web-push only speaks HTTPS, so the sink
// serves a self-signed certificate made with openssl. The API and worker trust it through
// NODE_EXTRA_CA_CERTS=<certDir>/sink-cert.pem (never by turning TLS checks off).

export type SinkMode = 'ok' | 'gone' | 'error' | 'hang';

const STATUS: Record<Exclude<SinkMode, 'hang'>, number> = { ok: 201, gone: 410, error: 500 };

/** Makes (once) a self-signed certificate for 127.0.0.1 and localhost. */
export const ensureCertificate = (certDir: string): { cert: string; key: string; certPath: string } => {
  fs.mkdirSync(certDir, { recursive: true });
  const certPath = path.join(certDir, 'sink-cert.pem');
  const keyPath = path.join(certDir, 'sink-key.pem');
  if (!fs.existsSync(certPath) || !fs.existsSync(keyPath)) {
    try {
      execFileSync(
        'openssl',
        ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '365', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost'],
        { stdio: 'ignore' },
      );
    } catch {
      throw new Error('openssl is needed to make the push sink certificate (Git for Windows ships it). Push will be reported as off.');
    }
  }
  return { cert: fs.readFileSync(certPath, 'utf8'), key: fs.readFileSync(keyPath, 'utf8'), certPath };
};

export type PushSink = {
  arrivals: PushArrival[];
  setMode(mode: SinkMode): void;
  drain(): PushArrival[];
  close(): Promise<void>;
};

/** Starts the sink. Paths are /push/<userId>; the body is the encrypted payload and is ignored. */
export const startPushSink = async (port: number, certDir: string, mode: SinkMode = 'ok'): Promise<PushSink> => {
  const { cert, key } = ensureCertificate(certDir);
  let current = mode;
  let arrivals: PushArrival[] = [];
  const server = https.createServer({ cert, key }, (req, res) => {
    const at = Date.now();
    const m = /^\/push\/([0-9a-f-]{36})$/.exec(req.url ?? '');
    req.resume();
    if (!m || req.method !== 'POST') {
      res.writeHead(404).end();
      return;
    }
    if (current === 'hang') {
      // Never answers; the sender's own timeout ends it.
      arrivals.push({ userId: m[1], at, status: 0 });
      return;
    }
    const status = STATUS[current];
    arrivals.push({ userId: m[1], at, status });
    res.writeHead(status).end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });
  return {
    get arrivals() {
      return arrivals;
    },
    setMode(m) {
      current = m;
    },
    drain() {
      const out = arrivals;
      arrivals = [];
      return out;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
};
