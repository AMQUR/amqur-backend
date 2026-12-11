import { createHmac, timingSafeEqual } from 'crypto';

/**
 * Signed test-run token: `tr1.<runId>.<expiry epoch seconds>.<hmac 256-bit b64url>`.
 * The HMAC binds the run id to its expiry. The token is a bearer credential for marking
 * conversations as test traffic: it is returned once at creation, never stored and never logged.
 * Revocation, expiry of the run itself and the tenant match are checked against the TestRun row.
 */
export const TEST_RUN_HEADER = 'x-amqur-test-run';
export const TEST_RUN_TOKEN_MAX_LENGTH = 160;
export const TEST_RUN_DEFAULT_TTL_MINUTES = 60;
export const TEST_RUN_MAX_TTL_MINUTES = 24 * 60;
export const TEST_RUN_MIN_TTL_MINUTES = 5;

const TOKEN_RE = /^tr1\.([a-z0-9]{10,40})\.(\d{9,11})\.([A-Za-z0-9_-]{43})$/;

/** Dedicated secret when configured (>= 32 chars), else derived from JWT_SECRET. */
export function testRunKey(env: {
  TEST_RUN_TOKEN_SECRET?: string;
  JWT_SECRET?: string;
}): Buffer | null {
  const dedicated = env.TEST_RUN_TOKEN_SECRET?.trim();
  const base =
    dedicated && dedicated.length >= 32 ? dedicated : (env.JWT_SECRET ?? '');
  // Fail closed: without a server secret no token can be issued or accepted.
  if (!base) return null;
  return createHmac('sha256', base).update('amqur.test-run.v1').digest();
}

function mac(key: Buffer, runId: string, exp: number): string {
  return createHmac('sha256', key)
    .update(`${runId}:${exp}`)
    .digest()
    .toString('base64url');
}

export function signTestRunToken(
  key: Buffer,
  runId: string,
  expiresAt: Date,
): string {
  const exp = Math.floor(expiresAt.getTime() / 1000);
  return `tr1.${runId}.${exp}.${mac(key, runId, exp)}`;
}

/** Signature + token expiry only. Returns the run id, or null for anything else. */
export function verifyTestRunToken(
  key: Buffer | null,
  token: unknown,
  now: Date = new Date(),
): { runId: string; expiresAt: Date } | null {
  if (!key || typeof token !== 'string') return null;
  if (token.length > TEST_RUN_TOKEN_MAX_LENGTH) return null;
  const m = TOKEN_RE.exec(token);
  if (!m) return null;
  const exp = Number(m[2]);
  const want = Buffer.from(mac(key, m[1], exp));
  const got = Buffer.from(m[3]);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  if (exp * 1000 <= now.getTime()) return null;
  return { runId: m[1], expiresAt: new Date(exp * 1000) };
}

/** Server-side allow-list of isolated test lead destinations (`TEST_LEAD_DESTINATIONS`). */
export function testLeadDestinationAllowList(
  env: Record<string, string | undefined> = process.env,
): string[] {
  return (env.TEST_LEAD_DESTINATIONS ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(s));
}

/**
 * The destination a synthetic lead may be delivered to: the one its test run names, and only
 * when that exact address is on the allow-list. Default (empty list) ⇒ always null ⇒ BLOCKED.
 */
export function allowedTestLeadDestination(
  named: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
): string | null {
  const want = named?.trim().toLowerCase();
  if (!want) return null;
  return testLeadDestinationAllowList(env).includes(want) ? want : null;
}

export const SYNTHETIC_BLOCK_REASON = 'synthetic_test_traffic';
