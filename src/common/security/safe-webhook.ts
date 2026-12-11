import { lookup as dnsLookup } from 'dns/promises';
import * as https from 'https';
import { isIP } from 'net';
import { isPrivateAddress } from './safe-fetch';

/**
 * SSRF-hardened outbound POST for staff-configured webhook destinations.
 *
 *  - https only, no user-info, no fragment, default port or an explicit non-privileged one
 *  - the host is resolved and EVERY address must be public; the request is then pinned to the
 *    validated address (custom `lookup`), so a second DNS answer cannot move it (rebinding)
 *  - redirects are never followed: any 3xx is a failure
 *  - a wall-clock deadline for the whole exchange (not just an idle timeout) and a response
 *    size cap (the body is discarded, never returned or logged)
 *
 * Results carry an error CLASS only (`http_503`, `timeout`, `blocked_address` …), never the
 * URL, a header or any response text.
 */

export type WebhookErrorClass =
  | 'invalid_url'
  | 'blocked_host'
  | 'blocked_address'
  | 'dns_failed'
  | 'timeout'
  | 'redirect_refused'
  | 'response_too_large'
  | 'network_error'
  | `http_${number}`;

export type WebhookPostResult =
  | { ok: true; status: number }
  | { ok: false; errorClass: WebhookErrorClass; retryable: boolean };

export type ResolvedAddress = { address: string; family: number };
export type ResolveFn = (host: string) => Promise<ResolvedAddress[]>;

export const WEBHOOK_TIMEOUT_MS = 8_000;
export const WEBHOOK_MAX_RESPONSE_BYTES = 64 * 1024;

const BLOCKED_HOST_SUFFIXES = ['.local', '.internal', '.localhost', '.lan'];
const BLOCKED_HOSTS = new Set([
  'localhost',
  'metadata.google.internal',
  'instance-data',
]);

/** Private, loopback, link-local, CGNAT, multicast, documentation and benchmark ranges. */
export function isBlockedAddress(ip: string): boolean {
  if (isPrivateAddress(ip)) return true;
  const v = ip.toLowerCase();
  const mapped = v.startsWith('::ffff:') ? v.slice(7) : v;
  if (isIP(mapped) === 4) {
    const [a, b, c] = mapped.split('.').map(Number);
    return (
      (a === 192 && b === 0 && (c === 0 || c === 2)) ||
      (a === 198 && (b === 18 || b === 19)) ||
      (a === 198 && b === 51 && c === 100) ||
      (a === 203 && b === 0 && c === 113)
    );
  }
  if (isIP(v) === 6) {
    return (
      v.startsWith('ff') || // multicast
      v.startsWith('fe9') ||
      v.startsWith('fea') ||
      v.startsWith('feb') || // rest of fe80::/10
      v.startsWith('64:ff9b:') || // NAT64
      v.startsWith('2001:db8:') || // documentation
      v.startsWith('::ffff:') // mapped form that did not parse as IPv4
    );
  }
  // Not an IP literal at all: refuse rather than guess.
  return true;
}

/** Structural checks only (no DNS). Returns the parsed URL or an error class. */
export function parseWebhookUrl(
  raw: string,
): { ok: true; url: URL } | { ok: false; errorClass: WebhookErrorClass } {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return { ok: false, errorClass: 'invalid_url' };
  }
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.hash ||
    raw.trim().length > 2048
  )
    return { ok: false, errorClass: 'invalid_url' };
  if (url.port && Number(url.port) < 1024 && url.port !== '443')
    return { ok: false, errorClass: 'invalid_url' };
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    !host ||
    BLOCKED_HOSTS.has(host) ||
    BLOCKED_HOST_SUFFIXES.some((s) => host.endsWith(s)) ||
    (!isIP(host) && !host.includes('.'))
  )
    return { ok: false, errorClass: 'blocked_host' };
  if (isIP(host) && isBlockedAddress(host))
    return { ok: false, errorClass: 'blocked_address' };
  return { ok: true, url };
}

const defaultResolve: ResolveFn = (host) => dnsLookup(host, { all: true });

/** Resolve and require every address to be public. Returns the address to pin to. */
export async function resolvePublicAddress(
  url: URL,
  resolve: ResolveFn = defaultResolve,
): Promise<
  | { ok: true; address: ResolvedAddress }
  | { ok: false; errorClass: WebhookErrorClass }
> {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host))
    return isBlockedAddress(host)
      ? { ok: false, errorClass: 'blocked_address' }
      : { ok: true, address: { address: host, family: isIP(host) } };
  let addrs: ResolvedAddress[];
  try {
    addrs = await resolve(host);
  } catch {
    return { ok: false, errorClass: 'dns_failed' };
  }
  if (!addrs.length) return { ok: false, errorClass: 'dns_failed' };
  if (addrs.some((a) => isBlockedAddress(a.address)))
    return { ok: false, errorClass: 'blocked_address' };
  return { ok: true, address: addrs[0] };
}

export type PinnedPost = (input: {
  url: URL;
  address: ResolvedAddress;
  body: string;
  headers: Record<string, string>;
  timeoutMs: number;
  maxResponseBytes: number;
}) => Promise<WebhookPostResult>;

/** The real network call: connection pinned to the validated address, no redirects. */
export const createPinnedPost =
  (request: typeof https.request = https.request): PinnedPost =>
  (input) =>
    new Promise<WebhookPostResult>((done) => {
      let settled = false;
      const finish = (r: WebhookPostResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(wallClock);
        done(r);
      };
      // The socket `timeout` below only fires when the connection goes idle. A receiver that
      // drips one byte at a time never goes idle, so the whole exchange also has a hard deadline
      // counted from the moment the request starts.
      const wallClock = setTimeout(() => {
        finish({ ok: false, errorClass: 'timeout', retryable: true });
        req.destroy();
      }, input.timeoutMs);
      wallClock.unref?.();
      const req = request(
        {
          method: 'POST',
          protocol: 'https:',
          hostname: input.url.hostname.replace(/^\[|\]$/g, ''),
          port: input.url.port || 443,
          path: `${input.url.pathname}${input.url.search}`,
          headers: {
            ...input.headers,
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(input.body),
            'User-Agent': 'amqur-alerts/1',
          },
          // Pin: whatever name the URL carries, connect only to the address already validated.
          lookup: (_host, _opts, cb) =>
            (
              cb as (
                err: NodeJS.ErrnoException | null,
                address: string,
                family: number,
              ) => void
            )(null, input.address.address, input.address.family),
          timeout: input.timeoutMs,
          agent: false,
        },
        (res) => {
          const status = res.statusCode ?? 0;
          let seen = 0;
          res.on('data', (chunk: Buffer) => {
            seen += chunk.length;
            if (seen > input.maxResponseBytes) {
              req.destroy();
              finish({
                ok: false,
                errorClass: 'response_too_large',
                retryable: false,
              });
            }
          });
          res.on('end', () => {
            if (status >= 200 && status < 300) finish({ ok: true, status });
            else if (status >= 300 && status < 400)
              finish({
                ok: false,
                errorClass: 'redirect_refused',
                retryable: false,
              });
            else
              finish({
                ok: false,
                errorClass: `http_${status}`,
                retryable: status >= 500 || status === 408 || status === 429,
              });
          });
          res.on('error', () =>
            finish({ ok: false, errorClass: 'network_error', retryable: true }),
          );
        },
      );
      req.on('timeout', () => {
        req.destroy();
        finish({ ok: false, errorClass: 'timeout', retryable: true });
      });
      req.on('error', () =>
        finish({ ok: false, errorClass: 'network_error', retryable: true }),
      );
      req.end(input.body);
    });

export const pinnedHttpsPost: PinnedPost = createPinnedPost();

/** Validate, resolve, pin and POST. Never throws. */
export async function safeWebhookPost(
  rawUrl: string,
  body: string,
  headers: Record<string, string> = {},
  deps: {
    resolve?: ResolveFn;
    post?: PinnedPost;
    timeoutMs?: number;
    maxResponseBytes?: number;
  } = {},
): Promise<WebhookPostResult> {
  const parsed = parseWebhookUrl(rawUrl);
  if (!parsed.ok)
    return { ok: false, errorClass: parsed.errorClass, retryable: false };
  const resolved = await resolvePublicAddress(parsed.url, deps.resolve);
  if (!resolved.ok)
    return {
      ok: false,
      errorClass: resolved.errorClass,
      retryable: resolved.errorClass === 'dns_failed',
    };
  try {
    return await (deps.post ?? pinnedHttpsPost)({
      url: parsed.url,
      address: resolved.address,
      body,
      headers,
      timeoutMs: deps.timeoutMs ?? WEBHOOK_TIMEOUT_MS,
      maxResponseBytes: deps.maxResponseBytes ?? WEBHOOK_MAX_RESPONSE_BYTES,
    });
  } catch {
    return { ok: false, errorClass: 'network_error', retryable: true };
  }
}
