import * as Sentry from '@sentry/node';

/**
 * ADR 0114: unexpected errors go to Sentry when SENTRY_DSN is set; without it nothing is sent and nothing changes.
 * No personal data: no cookies, headers, bodies or IP addresses, only the method, the route and the user's id.
 */
let enabled = false;

export function initSentry(service: 'api' | 'worker') {
  const dsn = process.env.SENTRY_DSN?.trim();
  if (!dsn || enabled) return;
  Sentry.init({
    dsn,
    environment: process.env.SENTRY_ENVIRONMENT?.trim() || process.env.NODE_ENV || 'development',
    // No user fields, cookies, headers, bodies or query strings are collected.
    dataCollection: { userInfo: false, cookies: false, httpHeaders: false, httpBodies: [], urlQueryParams: false },
    tracesSampleRate: 0,
    initialScope: { tags: { service } },
    beforeSend(event) {
      if (event.request) event.request = { method: event.request.method, url: event.request.url?.split('?')[0] };
      if (event.user) event.user = event.user.id ? { id: event.user.id } : undefined;
      return event;
    },
  });
  enabled = true;
}

export type ErrorContext = { method?: string; path?: string; userId?: string; job?: string };

/** Sends one error with where it happened. Never throws. */
export function reportError(err: unknown, ctx: ErrorContext = {}) {
  if (!enabled) return;
  try {
    Sentry.withScope((scope) => {
      if (ctx.userId) scope.setUser({ id: ctx.userId });
      if (ctx.method || ctx.path) scope.setTag('route', `${ctx.method ?? ''} ${ctx.path ?? ''}`.trim());
      if (ctx.job) scope.setTag('job', ctx.job);
      Sentry.captureException(err);
    });
  } catch {
    // Reporting must never break the request or the job.
  }
}

/** Waits a moment for queued reports before the process exits. */
export async function flushSentry() {
  if (enabled) await Sentry.flush(2000).catch(() => false);
}

export const sentryEnabled = () => enabled;
