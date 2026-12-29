import { createHmac, timingSafeEqual } from 'crypto';
import express, { Router, type Request, type Response } from 'express';
import { prisma } from '../../lib/prisma';
import { loadAppSecret, loadVerifyToken } from './wa.config';
import { enqueueProcessEvent } from './wa.queue';

// ADR 0140 §9: Meta's webhook. Public (Meta calls it); mounted in app.ts before the JSON parser so the signature is
// checked over the raw bytes. A bad signature gets 401 and is not stored. A good one is stored, answered 200 at once,
// and processed by the worker (wa-process-event).

const safeEqual = (a: string, b: string): boolean => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/** X-Hub-Signature-256 is "sha256=" + HMAC-SHA256 of the raw body with the app secret. */
export const validSignature = (raw: Buffer, header: string | undefined, appSecret: string): boolean => {
  if (!header || !header.startsWith('sha256=')) return false;
  const expected = `sha256=${createHmac('sha256', appSecret).update(raw).digest('hex')}`;
  return safeEqual(header.trim().toLowerCase(), expected);
};

const verify = async (req: Request, res: Response) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  const expected = await loadVerifyToken();
  if (mode === 'subscribe' && typeof token === 'string' && typeof challenge === 'string' && expected && safeEqual(token, expected)) {
    res.status(200).type('text/plain').send(challenge);
    return;
  }
  res.sendStatus(403);
};

const receive = async (req: Request, res: Response) => {
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  const secret = await loadAppSecret();
  if (!secret || !validSignature(raw, req.header('x-hub-signature-256'), secret)) {
    res.sendStatus(401);
    return;
  }
  let payload: unknown;
  try {
    payload = JSON.parse(raw.toString('utf8'));
  } catch {
    res.sendStatus(400);
    return;
  }
  const row = await prisma.waWebhookEvent.create({ data: { payload: payload as object }, select: { id: true } });
  res.sendStatus(200);
  // The nightly dc-reconcile picks the event up if the queue is down now.
  enqueueProcessEvent(row.id).catch((err) => console.warn('WhatsApp event not queued', (err as Error).message));
};

const wrap = (fn: (req: Request, res: Response) => Promise<void>) => (req: Request, res: Response) => {
  fn(req, res).catch((err) => {
    console.error('WhatsApp webhook failed', (err as Error).name);
    if (!res.headersSent) res.sendStatus(500);
  });
};

const router = Router();
router.get('/', wrap(verify));
// Meta's payloads are small; 3 MB leaves room for a batch of statuses.
router.post('/', express.raw({ type: '*/*', limit: '3mb' }), wrap(receive));

export const WaWebhookRoutes = router;
export const WA_WEBHOOK_PATH = '/api/v1/whatsapp/webhook';
