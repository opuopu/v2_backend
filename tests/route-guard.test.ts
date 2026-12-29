import express, { Router } from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import app from '../src/app';
import { REQUIRE_ACTOR_MARK, requireActor } from '../src/middlewares/requireActor';

/**
 * The only routes allowed to skip requireActor, in one place.
 * Session routes check the access token inside their service instead.
 */
export const PUBLIC_ROUTES = [
  'GET /',
  'GET /api/v1/health',
  'POST /api/v1/auth/login',
  'POST /api/v1/auth/refresh',
  'POST /api/v1/auth/logout',
  'POST /api/v1/auth/password-reset/request',
  'POST /api/v1/auth/password-reset/confirm',
  'POST /api/v1/invites/accept',
  // Session routes: token checked in the service so a Viewer can manage their own account.
  'POST /api/v1/auth/password/change',
  'POST /api/v1/auth/password/first',
  'POST /api/v1/auth/email-change/request',
  'POST /api/v1/auth/email-change/confirm',
  // Carries a shared secret instead of a login.
  'POST /api/v1/sync/webhook',
  // ADR 0140: Meta's WhatsApp webhook (verify token on GET, X-Hub-Signature-256 on POST).
  'GET /api/v1/whatsapp/webhook',
  'POST /api/v1/whatsapp/webhook',
];

type Layer = {
  route?: { path: string; methods: Record<string, boolean>; stack: { handle: any }[] };
  handle: any;
  name: string;
  regexp: RegExp;
};

const mountPath = (re: RegExp): string => {
  if (re.fast_slash) return '';
  return re.source
    .replace('^\\', '')
    .replace('\\/?(?=\\/|$)', '')
    .replace(/\\\//g, '/')
    .replace(/^(?!\/)/, '/');
};

/** Walks an Express 4 app or router and lists every route with whether requireActor guards it. */
export const walkRoutes = (stack: Layer[], prefix = ''): { id: string; guarded: boolean }[] => {
  const out: { id: string; guarded: boolean }[] = [];
  let guardedByUse = false;
  for (const layer of stack) {
    if (layer.route) {
      const guarded =
        guardedByUse || layer.route.stack.some((s) => s.handle && s.handle[REQUIRE_ACTOR_MARK] === true);
      const path = (prefix + layer.route.path).replace(/\/$/, '') || '/';
      for (const method of Object.keys(layer.route.methods)) {
        out.push({ id: `${method.toUpperCase()} ${path}`, guarded });
      }
    } else if (layer.handle?.[REQUIRE_ACTOR_MARK] === true) {
      guardedByUse = true;
    } else if (layer.handle?.stack) {
      const nested = walkRoutes(layer.handle.stack, prefix + mountPath(layer.regexp));
      out.push(...nested.map((r) => ({ ...r, guarded: r.guarded || guardedByUse })));
    }
  }
  return out;
};

const unguarded = (routes: { id: string; guarded: boolean }[]) =>
  routes.filter((r) => !r.guarded && !PUBLIC_ROUTES.includes(r.id)).map((r) => r.id);

describe('route guard', () => {
  const routes = walkRoutes((app as any)._router.stack);

  it('finds the registered routes', () => {
    expect(routes.length).toBeGreaterThan(20);
    expect(routes.map((r) => r.id)).toContain('GET /api/v1/audit-logs');
  });

  it('every route has requireActor or is on the public list', () => {
    expect(unguarded(routes)).toEqual([]);
  });

  it('every public list entry is a real route', () => {
    const ids = routes.map((r) => r.id);
    expect(PUBLIC_ROUTES.filter((p) => !ids.includes(p) && !p.startsWith('//'))).toEqual([]);
  });

  it('fails when a route without requireActor is added in a fixture', () => {
    const fixture = express();
    const inner = Router();
    inner.get('/open', (_req, res) => res.json({}));
    inner.get('/closed', requireActor(), (_req, res) => res.json({}));
    fixture.use('/api/v1/fixture', inner);
    const found = walkRoutes((fixture as any)._router.stack);
    expect(unguarded(found)).toEqual(['GET /api/v1/fixture/open']);
  });
});

describe('leak helper', () => {
  it('catches a seeded passwordHash', async () => {
    const leaky = express();
    leaky.get('/x', (_req, res) => res.json({ data: { passwordHash: 'abc' } }));
    await expect(request(leaky).get('/x')).rejects.toThrow('passwordHash');
  });

  it('lets a clean response through', async () => {
    const clean = express();
    clean.get('/x', (_req, res) => res.json({ data: { name: 'ok' } }));
    expect((await request(clean).get('/x')).status).toBe(200);
  });
});
