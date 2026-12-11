import { createHmac, timingSafeEqual } from 'crypto';
import type { ProviderFailureReason } from './lead-delivery-state';

/**
 * Mail-provider (Resend) evidence, as pure functions: Svix-style webhook signature
 * verification, and the mapping from a provider event to the ONE normalized signal the lead
 * delivery state machine understands. Nothing here logs, stores or returns a recipient
 * address, subject or body.
 *
 * Verified against the provider's documentation on 2026-12-10 — see
 * docs/LEAD_DELIVERY_SETUP.md ("What was verified").
 */

export const RESEND_PROVIDER = 'resend';
export const RESEND_WEBHOOK_SECRET_ENV = 'RESEND_WEBHOOK_SECRET';
export const WEBHOOK_TOLERANCE_SECONDS = 300;
/** A signing key shorter than this is a configuration mistake, not a key. */
const MIN_SECRET_BYTES = 16;
const EMAIL_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Signing keys from the environment value: a comma-separated list (current first, previous
 * after — rotation). Each entry is `whsec_<base64>`; the key is the decoded base64 part.
 * Unusable entries are dropped; an empty result means "not configured".
 */
export function parseWebhookSecrets(raw: string | null | undefined): Buffer[] {
  return (raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => (s.startsWith('whsec_') ? s.slice('whsec_'.length) : s))
    .filter((s) => /^[A-Za-z0-9+/]+={0,2}$/.test(s))
    .map((s) => Buffer.from(s, 'base64'))
    .filter((b) => b.length >= MIN_SECRET_BYTES);
}

export type SignatureResult =
  | { ok: true; secretIndex: number }
  | {
      ok: false;
      reason:
        | 'not_configured'
        | 'missing_headers'
        | 'malformed'
        | 'timestamp_out_of_tolerance'
        | 'bad_signature';
    };

/**
 * Svix scheme: HMAC-SHA256 over `${id}.${timestamp}.${rawBody}` with the decoded key, base64;
 * the header is a space-delimited list of `v1,<signature>`. Constant-time comparison; any
 * configured key may match (rotation). The body must be the raw bytes as received.
 */
export function verifySvixSignature(params: {
  rawBody: Buffer | string;
  id?: string | null;
  timestamp?: string | null;
  signature?: string | null;
  secrets: Buffer[];
  nowSeconds?: number;
  toleranceSeconds?: number;
}): SignatureResult {
  if (params.secrets.length === 0)
    return { ok: false, reason: 'not_configured' };
  const { id, timestamp, signature } = params;
  if (!id || !timestamp || !signature)
    return { ok: false, reason: 'missing_headers' };
  if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(id) || !/^\d{9,11}$/.test(timestamp))
    return { ok: false, reason: 'malformed' };
  const now = params.nowSeconds ?? Math.floor(Date.now() / 1000);
  const tolerance = params.toleranceSeconds ?? WEBHOOK_TOLERANCE_SECONDS;
  if (Math.abs(now - Number(timestamp)) > tolerance)
    return { ok: false, reason: 'timestamp_out_of_tolerance' };
  const provided = signature
    .split(' ')
    .map((p) => p.trim())
    .filter((p) => p.startsWith('v1,'))
    .map((p) => p.slice(3))
    .filter((p) => /^[A-Za-z0-9+/]{43}=$/.test(p))
    .map((p) => Buffer.from(p, 'base64'));
  if (provided.length === 0) return { ok: false, reason: 'malformed' };
  for (let i = 0; i < params.secrets.length; i += 1) {
    const mac = createHmac('sha256', params.secrets[i]);
    mac.update(`${id}.${timestamp}.`);
    mac.update(params.rawBody);
    const expected = mac.digest();
    for (const got of provided)
      if (got.length === expected.length && timingSafeEqual(got, expected))
        return { ok: true, secretIndex: i };
  }
  return { ok: false, reason: 'bad_signature' };
}

/** Test/tooling helper: the header value a provider would send. Never used with a real key. */
export function signSvixPayload(
  rawBody: Buffer | string,
  secret: Buffer,
  id: string,
  timestampSeconds: number,
): string {
  const mac = createHmac('sha256', secret);
  mac.update(`${id}.${timestampSeconds}.`);
  mac.update(rawBody);
  return `v1,${mac.digest('base64')}`;
}

// ───────────────────────────────────────── normalized signal

export type ProviderSignal =
  /** The provider accepted the API request. Says nothing new: ACCEPTED is already recorded. */
  | { kind: 'sent' }
  /** Delivered to the recipient's MAIL SERVER. Not a mailbox read, not a CRM record. */
  | { kind: 'delivered' }
  /** Temporary delivery problem; the provider is still trying. Never a failure by itself. */
  | { kind: 'delayed' }
  | {
      kind: 'failed';
      reason: ProviderFailureReason;
      /** True only for a soft (transient) bounce. */
      retryable: boolean;
      /** Provider detail as a code (`bounce_permanent_general`, `reached_daily_quota`…). */
      detailCode: string | null;
    };

const code = (v: unknown): string | null => {
  if (typeof v !== 'string') return null;
  const c = v
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60);
  return c || null;
};

const failed = (
  reason: ProviderFailureReason,
  detailCode: string | null,
): ProviderSignal => ({
  kind: 'failed',
  reason,
  retryable: reason === 'soft_bounce',
  detailCode,
});

export type NormalizedProviderEvent = {
  eventType: string;
  /** Resend `data.email_id` (lower-case uuid) or null. */
  emailId: string | null;
  occurredAt: Date | null;
  /** null = an event type this pipeline does not act on (stored and acknowledged). */
  signal: ProviderSignal | null;
};

/**
 * Map one Resend webhook body. Reads `type`, `created_at`, `data.email_id`, `data.bounce.type`
 * / `subType` and `data.failed.reason` — and nothing else (never `to`, `from`, `subject`).
 */
export function normalizeResendEvent(body: unknown): NormalizedProviderEvent {
  const b = (body && typeof body === 'object' ? body : {}) as Record<
    string,
    unknown
  >;
  const data = (b.data && typeof b.data === 'object' ? b.data : {}) as Record<
    string,
    unknown
  >;
  const type =
    typeof b.type === 'string' && /^[a-z][a-z0-9_.]{0,59}$/.test(b.type)
      ? b.type
      : '';
  const rawId = typeof data.email_id === 'string' ? data.email_id : '';
  const emailId = EMAIL_ID.test(rawId) ? rawId.toLowerCase() : null;
  const at = typeof b.created_at === 'string' ? new Date(b.created_at) : null;
  const occurredAt = at && !Number.isNaN(at.getTime()) ? at : null;
  let signal: ProviderSignal | null = null;
  if (type === 'email.sent') signal = { kind: 'sent' };
  else if (type === 'email.delivered') signal = { kind: 'delivered' };
  else if (type === 'email.delivery_delayed') signal = { kind: 'delayed' };
  else if (type === 'email.bounced') {
    const bounce = (
      data.bounce && typeof data.bounce === 'object' ? data.bounce : {}
    ) as Record<string, unknown>;
    const bType = code(bounce.type);
    const detail = code(
      `bounce_${bType ?? 'unknown'}_${code(bounce.subType) ?? 'unknown'}`,
    );
    // Only an explicit "Transient" bounce is soft. Anything else — "Permanent", unknown, or a
    // missing class — is treated as hard: it is never re-sent automatically.
    signal = failed(
      bType === 'transient' ? 'soft_bounce' : 'hard_bounce',
      detail,
    );
  } else if (type === 'email.complained') signal = failed('complaint', null);
  else if (type === 'email.failed') {
    const f = (
      data.failed && typeof data.failed === 'object' ? data.failed : {}
    ) as Record<string, unknown>;
    signal = failed('provider_failed', code(f.reason));
  } else if (type === 'email.suppressed')
    // The address is on the provider's suppression list (earlier hard bounce / complaint).
    signal = failed('hard_bounce', 'suppressed');
  return { eventType: type || 'unknown', emailId, occurredAt, signal };
}

/**
 * Map the `last_event` of a polled message (GET /emails/:id). The poll cannot see a bounce
 * class, and the provider documents `bounced` as a permanent rejection, so it is hard.
 */
export function signalFromResendLastEvent(
  event: string,
): ProviderSignal | null {
  switch (event) {
    case 'delivered':
      return { kind: 'delivered' };
    case 'delivery_delayed':
      return { kind: 'delayed' };
    case 'bounced':
      return failed('hard_bounce', 'bounced');
    case 'suppressed':
      return failed('hard_bounce', 'suppressed');
    case 'complained':
      return failed('complaint', null);
    case 'failed':
    case 'canceled':
      return failed('provider_failed', event);
    default:
      return null;
  }
}

// ───────────────────────────────────────── retry policy

/** Automatic re-sends after a soft bounce, per delivery. After this the delivery is DEAD. */
export const PROVIDER_RETRY_CAP = 3;
const PROVIDER_RETRY_BASE_MS = 15 * 60_000;

/** 15 min, 30 min, 60 min … for retry 1, 2, 3. */
export function providerRetryDelayMs(retryNumber: number): number {
  const n = Math.max(1, Math.floor(retryNumber));
  return Math.min(6 * 60 * 60_000, PROVIDER_RETRY_BASE_MS * 2 ** (n - 1));
}

// ───────────────────────────────────────── destination display

/** `leads@store.example.com` → `l***@store.example.com` (the domain is not a secret to staff). */
export function maskDestinationKeepDomain(address: string): string {
  const at = address.lastIndexOf('@');
  if (at < 1 || at === address.length - 1) return '***';
  return `${address[0]}***@${address.slice(at + 1).toLowerCase()}`;
}

const FULL_ADDRESS_ROLES: ReadonlySet<string> = new Set([
  'SUPER_ADMIN',
  'ADMIN',
]);

/**
 * What a staff role may see of a destination: the full address for ADMIN and above, otherwise
 * local-part masked. With no decrypted address available, the stored mask is returned.
 */
export function destinationForRole(
  role: string,
  address: string | null,
  storedMask: string | null,
): { destination: string | null; masked: boolean } {
  if (!address) return { destination: storedMask, masked: true };
  if (FULL_ADDRESS_ROLES.has(role))
    return { destination: address, masked: false };
  return { destination: maskDestinationKeepDomain(address), masked: true };
}

// ───────────────────────────────────────── stored event ↔ signal

/** `detailCode` stored for a failure: `<reason>` or `<reason>:<provider detail>`. */
export function storedDetailCode(signal: ProviderSignal | null): string | null {
  if (!signal || signal.kind !== 'failed') return null;
  return signal.detailCode
    ? `${signal.reason}:${signal.detailCode}`
    : signal.reason;
}

/** Rebuild the signal of a stored event (for a later reconciliation pass). */
export function signalFromStored(
  eventType: string,
  detailCode: string | null,
): ProviderSignal | null {
  if (eventType === 'email.sent') return { kind: 'sent' };
  if (eventType === 'email.delivered') return { kind: 'delivered' };
  if (eventType === 'email.delivery_delayed') return { kind: 'delayed' };
  const [reason, ...rest] = (detailCode ?? '').split(':');
  if (
    reason === 'hard_bounce' ||
    reason === 'soft_bounce' ||
    reason === 'complaint' ||
    reason === 'provider_failed'
  )
    return failed(reason, rest.join(':') || null);
  return null;
}
