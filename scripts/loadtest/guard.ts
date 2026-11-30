// ADR 0051 (T-228): the load harness only ever touches a local, non-production stack.

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

const hostOf = (url: string | undefined): string | null => {
  if (!url) return null;
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
};

/** True when the URL points at this machine. A container name such as "postgres" is not local. */
export const isLocalUrl = (url: string | undefined): boolean => {
  const host = hostOf(url);
  return host !== null && LOCAL_HOSTS.has(host);
};

/**
 * Null when the load scripts may run, else the reason they must stop. There is no override flag:
 * load data and load traffic never go near a production database or API.
 */
export const loadEnvironmentProblem = (env: NodeJS.ProcessEnv, extraUrls: Record<string, string | undefined> = {}): string | null => {
  if (env.NODE_ENV === 'production') return 'NODE_ENV is production. The load scripts never run in production. Nothing was changed.';
  if (!isLocalUrl(env.DATABASE_URL)) return 'DATABASE_URL does not point at localhost. The load scripts only run against a local database. Nothing was changed.';
  for (const [name, url] of Object.entries(extraUrls)) {
    if (!isLocalUrl(url)) return `${name} does not point at localhost. The load scripts only run against a local stack. Nothing was changed.`;
  }
  return null;
};
