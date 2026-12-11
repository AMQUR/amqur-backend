import { readFileSync } from 'fs';
import { join } from 'path';
import {
  destinationForRole,
  maskDestinationKeepDomain,
  normalizeResendEvent,
  parseWebhookSecrets,
  PROVIDER_RETRY_CAP,
  providerRetryDelayMs,
  signalFromResendLastEvent,
  signalFromStored,
  signSvixPayload,
  storedDetailCode,
  verifySvixSignature,
} from './provider-events';

// Obviously fake signing keys (base64 of filler bytes). Never a real secret.
const KEY_A = `whsec_${Buffer.from('fake-signing-key-aaaaaaaa').toString('base64')}`;
const KEY_B = `whsec_${Buffer.from('fake-signing-key-bbbbbbbb').toString('base64')}`;
const NOW = 1_800_000_000;
const ID = 'msg_fake0000000000000000001';
const BODY =
  '{"type":"email.delivered","data":{"email_id":"00000000-0000-4000-8000-000000000001"}}';

const sign = (key: string, body = BODY, ts = NOW, id = ID) =>
  signSvixPayload(body, parseWebhookSecrets(key)[0], id, ts);
const verify = (
  over: Partial<Parameters<typeof verifySvixSignature>[0]> = {},
) =>
  verifySvixSignature({
    rawBody: Buffer.from(BODY),
    id: ID,
    timestamp: String(NOW),
    signature: sign(KEY_A),
    secrets: parseWebhookSecrets(KEY_A),
    nowSeconds: NOW,
    ...over,
  });

describe('webhook signing secrets', () => {
  it('reads one key, a rotation list, and drops unusable entries', () => {
    expect(parseWebhookSecrets(KEY_A)).toHaveLength(1);
    expect(parseWebhookSecrets(`${KEY_A}, ${KEY_B}`)).toHaveLength(2);
    expect(
      parseWebhookSecrets(`${KEY_A},,whsec_short,not base64!`),
    ).toHaveLength(1);
  });

  it('treats unset, empty and too-short values as not configured', () => {
    for (const v of [undefined, null, '', '  ', 'whsec_', 'whsec_YWJj'])
      expect(parseWebhookSecrets(v)).toEqual([]);
  });
});

describe('Svix signature verification', () => {
  it('matches the example published in the Svix manual-verification guide', () => {
    const payload = '{"event_type":"ping","data":{"success":true}}';
    const res = verifySvixSignature({
      rawBody: payload,
      id: 'msg_loFOjxBNrRLzqYUf',
      timestamp: '1731705121',
      signature: 'v1,rAvfW3dJ/X/qxhsaXPOyyCGmRKsaKWcsNccKXlIktD0=',
      secrets: parseWebhookSecrets('whsec_plJ3nmyCDGBKInavdOK15jsl'),
      nowSeconds: 1731705121,
    });
    expect(res).toEqual({ ok: true, secretIndex: 0 });
  });

  it('accepts a valid signature', () => {
    expect(verify()).toEqual({ ok: true, secretIndex: 0 });
  });

  it('rejects when no secret is configured, whatever the signature says', () => {
    expect(verify({ secrets: [] })).toEqual({
      ok: false,
      reason: 'not_configured',
    });
  });

  it('rejects a signature made with another key', () => {
    expect(verify({ signature: sign(KEY_B) })).toEqual({
      ok: false,
      reason: 'bad_signature',
    });
  });

  it('rejects when a single byte of the body changed (raw bytes are what is signed)', () => {
    expect(
      verify({ rawBody: Buffer.from(BODY.replace('delivered', 'deliverex')) }),
    ).toEqual({
      ok: false,
      reason: 'bad_signature',
    });
    // Same JSON, different whitespace: a re-serialized body would not verify.
    expect(
      verify({ rawBody: Buffer.from(BODY.replace('":"', '": "')) }).ok,
    ).toBe(false);
  });

  it('rejects a signature bound to another event id or timestamp', () => {
    expect(verify({ id: 'msg_fake0000000000000000002' }).ok).toBe(false);
    expect(verify({ timestamp: String(NOW + 1) }).ok).toBe(false);
  });

  it('accepts either key during a rotation and reports which one matched', () => {
    const secrets = parseWebhookSecrets(`${KEY_B},${KEY_A}`);
    expect(verify({ secrets })).toEqual({ ok: true, secretIndex: 1 });
    expect(verify({ secrets, signature: sign(KEY_B) })).toEqual({
      ok: true,
      secretIndex: 0,
    });
  });

  it('accepts when one of several space-delimited signatures matches', () => {
    const other = 'v1,AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
    expect(verify({ signature: `${other} ${sign(KEY_A)}` }).ok).toBe(true);
    expect(verify({ signature: `v2,${sign(KEY_A).slice(3)}` })).toEqual({
      ok: false,
      reason: 'malformed',
    });
  });

  it('enforces a five-minute timestamp tolerance in both directions', () => {
    const at = (ts: number) =>
      verify({ timestamp: String(ts), signature: sign(KEY_A, BODY, ts) });
    expect(at(NOW - 300).ok).toBe(true);
    expect(at(NOW + 300).ok).toBe(true);
    expect(at(NOW - 301)).toEqual({
      ok: false,
      reason: 'timestamp_out_of_tolerance',
    });
    expect(at(NOW + 301)).toEqual({
      ok: false,
      reason: 'timestamp_out_of_tolerance',
    });
  });

  it('rejects missing or malformed headers', () => {
    expect(verify({ id: undefined })).toEqual({
      ok: false,
      reason: 'missing_headers',
    });
    expect(verify({ timestamp: '' })).toEqual({
      ok: false,
      reason: 'missing_headers',
    });
    expect(verify({ signature: null })).toEqual({
      ok: false,
      reason: 'missing_headers',
    });
    expect(verify({ timestamp: 'yesterday' })).toEqual({
      ok: false,
      reason: 'malformed',
    });
    expect(verify({ id: 'bad id\n' })).toEqual({
      ok: false,
      reason: 'malformed',
    });
    expect(verify({ signature: 'v1,short' })).toEqual({
      ok: false,
      reason: 'malformed',
    });
  });
});

describe('Resend event mapping', () => {
  const EMAIL = '00000000-0000-4000-8000-0000000000AA';
  const ev = (type: string, data: Record<string, unknown> = {}) =>
    normalizeResendEvent({
      type,
      created_at: '2026-12-10T10:00:00.000Z',
      data: {
        email_id: EMAIL,
        to: ['leads@example.com'],
        subject: 'x',
        ...data,
      },
    });

  it('maps every acted-on email event to one signal', () => {
    expect(ev('email.sent').signal).toEqual({ kind: 'sent' });
    expect(ev('email.delivered').signal).toEqual({ kind: 'delivered' });
    expect(ev('email.delivery_delayed').signal).toEqual({ kind: 'delayed' });
    expect(
      ev('email.bounced', { bounce: { type: 'Permanent', subType: 'General' } })
        .signal,
    ).toEqual({
      kind: 'failed',
      reason: 'hard_bounce',
      retryable: false,
      detailCode: 'bounce_permanent_general',
    });
    expect(
      ev('email.bounced', {
        bounce: { type: 'Transient', subType: 'MailboxFull' },
      }).signal,
    ).toEqual({
      kind: 'failed',
      reason: 'soft_bounce',
      retryable: true,
      detailCode: 'bounce_transient_mailboxfull',
    });
    expect(ev('email.complained').signal).toEqual({
      kind: 'failed',
      reason: 'complaint',
      retryable: false,
      detailCode: null,
    });
    expect(
      ev('email.failed', { failed: { reason: 'reached_daily_quota' } }).signal,
    ).toEqual({
      kind: 'failed',
      reason: 'provider_failed',
      retryable: false,
      detailCode: 'reached_daily_quota',
    });
    expect(ev('email.suppressed').signal).toEqual({
      kind: 'failed',
      reason: 'hard_bounce',
      retryable: false,
      detailCode: 'suppressed',
    });
  });

  it('never treats an unclassified bounce as retryable', () => {
    for (const bounce of [
      undefined,
      {},
      { type: 'Undetermined' },
      { type: 42 },
    ])
      expect(ev('email.bounced', { bounce }).signal).toMatchObject({
        reason: 'hard_bounce',
        retryable: false,
      });
  });

  it('does not act on engagement, inbound, domain or contact events', () => {
    for (const t of [
      'email.opened',
      'email.clicked',
      'email.scheduled',
      'email.received',
      'domain.updated',
      'contact.created',
      'inbox.email.received',
    ]) {
      const e = ev(t);
      expect(e.signal).toBeNull();
      expect(e.eventType).toBe(t);
    }
  });

  it('extracts only the message id and time — never an address or subject', () => {
    const e = ev('email.delivered');
    expect(e).toEqual({
      eventType: 'email.delivered',
      emailId: EMAIL.toLowerCase(),
      occurredAt: new Date('2026-12-10T10:00:00.000Z'),
      signal: { kind: 'delivered' },
    });
    expect(JSON.stringify(e)).not.toContain('example.com');
  });

  it('survives junk bodies', () => {
    for (const junk of [
      null,
      'x',
      7,
      [],
      { type: 5 },
      { type: 'email.sent', data: 'no' },
    ])
      expect(normalizeResendEvent(junk).emailId).toBeNull();
    expect(
      normalizeResendEvent({ type: 'Email.Delivered\n<script>' }).eventType,
    ).toBe('unknown');
    expect(
      normalizeResendEvent({
        type: 'email.sent',
        data: { email_id: 'not-a-uuid' },
      }).emailId,
    ).toBeNull();
    expect(
      normalizeResendEvent({ type: 'email.sent', created_at: 'never' })
        .occurredAt,
    ).toBeNull();
  });

  it('maps a polled last_event the same way (bounced is a permanent rejection)', () => {
    expect(signalFromResendLastEvent('delivered')).toEqual({
      kind: 'delivered',
    });
    expect(signalFromResendLastEvent('delivery_delayed')).toEqual({
      kind: 'delayed',
    });
    expect(signalFromResendLastEvent('bounced')).toMatchObject({
      reason: 'hard_bounce',
    });
    expect(signalFromResendLastEvent('suppressed')).toMatchObject({
      reason: 'hard_bounce',
    });
    expect(signalFromResendLastEvent('complained')).toMatchObject({
      reason: 'complaint',
    });
    expect(signalFromResendLastEvent('failed')).toMatchObject({
      reason: 'provider_failed',
    });
    expect(signalFromResendLastEvent('canceled')).toMatchObject({
      reason: 'provider_failed',
    });
    for (const e of ['sent', 'opened', 'clicked', 'queued', ''])
      expect(signalFromResendLastEvent(e)).toBeNull();
  });

  it('round-trips a signal through the stored event columns', () => {
    for (const t of [
      ev('email.delivered'),
      ev('email.delivery_delayed'),
      ev('email.sent'),
      ev('email.complained'),
      ev('email.bounced', {
        bounce: { type: 'Transient', subType: 'General' },
      }),
      ev('email.failed', { failed: { reason: 'invalid_recipient' } }),
    ])
      expect(signalFromStored(t.eventType, storedDetailCode(t.signal))).toEqual(
        t.signal,
      );
    expect(signalFromStored('email.opened', null)).toBeNull();
  });
});

describe('provider retry policy', () => {
  it('backs off 15, 30, 60 minutes and is capped', () => {
    expect([1, 2, 3].map(providerRetryDelayMs)).toEqual([
      900_000, 1_800_000, 3_600_000,
    ]);
    expect(providerRetryDelayMs(40)).toBe(6 * 60 * 60_000);
    expect(PROVIDER_RETRY_CAP).toBe(3);
  });
});

describe('destination display', () => {
  it('masks the local part and keeps the domain', () => {
    expect(maskDestinationKeepDomain('leads@store.example.com')).toBe(
      'l***@store.example.com',
    );
    expect(maskDestinationKeepDomain('nonsense')).toBe('***');
  });

  it('shows the full address only to ADMIN and above', () => {
    const a = 'leads@store.example.com';
    for (const role of ['SUPER_ADMIN', 'ADMIN'])
      expect(destinationForRole(role, a, 'l***@s***.com')).toEqual({
        destination: a,
        masked: false,
      });
    for (const role of ['MANAGER', 'STAFF', 'widget', ''])
      expect(destinationForRole(role, a, 'l***@s***.com')).toEqual({
        destination: 'l***@store.example.com',
        masked: true,
      });
  });

  it('falls back to the stored mask when the address cannot be read — for every role', () => {
    expect(destinationForRole('SUPER_ADMIN', null, 'l***@s***.com')).toEqual({
      destination: 'l***@s***.com',
      masked: true,
    });
  });
});

describe('raw body for the webhook route', () => {
  it('the API bootstrap keeps the raw request bytes (NestFactory rawBody: true)', () => {
    const main = readFileSync(join(__dirname, '..', '..', 'main.ts'), 'utf8');
    expect(main).toMatch(
      /NestFactory\.create<NestExpressApplication>\(AppModule, \{[^}]*rawBody: true/s,
    );
  });

  it('the controller hands over req.rawBody and never a re-serialized body', () => {
    const src = readFileSync(
      join(__dirname, 'resend-webhook.controller.ts'),
      'utf8',
    );
    expect(src).toContain('req.rawBody');
    expect(src).not.toMatch(/JSON\.stringify|req\.body/);
  });
});
