// ADR 0053 (T-241): the browser origins Centrifugo accepts in production. The same list feeds Centrifugo
// (CENTRIFUGO_CLIENT_ALLOWED_ORIGINS in docker-compose.yml) and is checked here at API startup and by
// deploy/check-origins.sh before `docker compose up`. Space- or comma-separated, like Centrifugo's own variable.

export const parseOrigins = (value: string | undefined | null): string[] =>
  (value ?? '')
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);

/** Why this list must not reach production, or null when it is fine. */
export const allowedOriginsProblem = (value: string | undefined | null): string | null => {
  const origins = parseOrigins(value);
  if (origins.length === 0) return 'CENTRIFUGO_ALLOWED_ORIGINS is empty';
  for (const o of origins) {
    if (/example\.(com|org|net)/i.test(o)) return `CENTRIFUGO_ALLOWED_ORIGINS still holds the placeholder ${o}`;
    let url: URL;
    try {
      url = new URL(o);
    } catch {
      return `CENTRIFUGO_ALLOWED_ORIGINS has an invalid origin: ${o}`;
    }
    if (url.protocol !== 'https:') return `CENTRIFUGO_ALLOWED_ORIGINS must use https: ${o}`;
    if (url.origin !== o.replace(/\/$/, '')) return `CENTRIFUGO_ALLOWED_ORIGINS must be bare origins (no path): ${o}`;
  }
  return null;
};
