/** Widget-origin helpers shared by the resolver and the admin API. */

export function parseAllowedOrigins(csv: string | null | undefined): string[] {
  return (csv ?? '')
    .split(',')
    .map((o) => o.trim().toLowerCase())
    .filter(Boolean);
}

/** Same rule the widget token endpoint enforces: empty allowlist or empty origin = denied. */
export function originAllowed(
  csv: string | null | undefined,
  requestOrigin: string | null | undefined,
): boolean {
  const allowed = parseAllowedOrigins(csv);
  const origin = (requestOrigin ?? '').trim().toLowerCase();
  return allowed.length > 0 && !!origin && allowed.includes(origin);
}

const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])$/;

/**
 * Normalize one origin: scheme://host[:port], lower-case, nothing else. https is required
 * except for a loopback host. Returns null for anything that is not exactly an origin
 * (a path, a query, credentials, a wildcard, a list).
 */
export function normalizeOrigin(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim().toLowerCase();
  if (!s || s.length > 255 || /[\s,*]/.test(s)) return null;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.username || u.password) return null;
  if (u.pathname !== '/' || u.search || u.hash) return null;
  if (s.endsWith('/')) return null;
  if (
    u.protocol !== 'https:' &&
    !(u.protocol === 'http:' && LOCAL.test(u.hostname))
  )
    return null;
  return u.origin === s ? s : null;
}
