import { Prisma } from '@prisma/client';
import { parseWebhookSecrets, signSvixPayload } from './provider-events';
import { ResendWebhookService } from './resend-webhook.service';

// Obviously fake signing keys. Never a real secret.
const KEY_A = `whsec_${Buffer.from('fake-signing-key-aaaaaaaa').toString('base64')}`;
const KEY_B = `whsec_${Buffer.from('fake-signing-key-bbbbbbbb').toString('base64')}`;
const NOW = new Date('2026-12-10T12:00:00Z');
const TS = Math.floor(NOW.getTime() / 1000);
const EMAIL = '00000000-0000-4000-8000-000000000001';

const payload = (
  type = 'email.delivered',
  data: Record<string, unknown> = {},
) =>
  Buffer.from(
    JSON.stringify({
      type,
      created_at: '2026-12-10T11:59:58.000Z',
      data: {
        email_id: EMAIL,
        from: 'AMQUR <leads@example.com>',
        to: ['crm-inbox@example.com'],
        subject: 'New lead amqur-lead-fake',
        ...data,
      },
    }),
  );

function setup(
  over: {
    delivery?: { id: string; tenantId: string } | null;
    signal?: jest.Mock;
  } = {},
) {
  const stored = new Map<string, Record<string, unknown>>();
  const created: Array<Record<string, unknown>> = [];
  const prisma = {
    providerWebhookEvent: {
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const key = `${String(data.provider)}:${String(data.eventId)}`;
        if (stored.has(key))
          throw new Prisma.PrismaClientKnownRequestError('unique', {
            code: 'P2002',
            clientVersion: 'test',
          });
        const row = { id: `pwe_${stored.size + 1}`, attempts: 1, ...data };
        stored.set(key, row);
        created.push(row);
        return row;
      }),
      update: jest.fn(
        async ({
          where,
          data,
        }: {
          where: { id: string };
          data: Record<string, unknown>;
        }) => {
          const row = [...stored.values()].find((r) => r.id === where.id)!;
          for (const [k, v] of Object.entries(data))
            row[k] =
              v && typeof v === 'object' && 'increment' in (v as object)
                ? (row[k] as number) + 1
                : v;
          return row;
        },
      ),
      findMany: jest.fn(async (_args: { where: Record<string, unknown> }) => [
        ...stored.values(),
      ]),
    },
    leadDelivery: {
      findFirst: jest
        .fn()
        .mockResolvedValue(
          over.delivery === undefined
            ? { id: 'del_fake_1', tenantId: 'tenant_a' }
            : over.delivery,
        ),
    },
  };
  const recordProviderSignal =
    over.signal ?? jest.fn().mockResolvedValue('applied');
  const metrics = { increment: jest.fn() };
  const opsState = { set: jest.fn().mockResolvedValue(undefined) };
  const svc = new ResendWebhookService(
    prisma as never,
    { recordProviderSignal } as never,
    metrics as never,
    opsState as never,
  );
  const logger = { warn: jest.fn(), log: jest.fn(), error: jest.fn() };
  (svc as unknown as { logger: typeof logger }).logger = logger;
  const send = (
    o: {
      body?: Buffer;
      id?: string;
      key?: string;
      ts?: number;
      env?: Record<string, string | undefined>;
      signature?: string;
    } = {},
  ) => {
    const body = o.body ?? payload();
    const id = o.id ?? 'msg_fake_1';
    const ts = o.ts ?? TS;
    return svc.receive({
      rawBody: body,
      id,
      timestamp: String(ts),
      signature:
        o.signature ??
        signSvixPayload(body, parseWebhookSecrets(o.key ?? KEY_A)[0], id, ts),
      now: NOW,
      env: o.env ?? { RESEND_WEBHOOK_SECRET: KEY_A },
    });
  };
  return {
    svc,
    send,
    prisma,
    stored,
    created,
    recordProviderSignal,
    metrics,
    opsState,
    logger,
  };
}

const status = async (p: Promise<unknown>) =>
  p.then(
    () => 200,
    (e: { getStatus?: () => number; getResponse?: () => unknown }) => ({
      status: e.getStatus?.(),
      body: e.getResponse?.(),
    }),
  );

describe('Resend webhook intake', () => {
  it('answers 503 not_configured without a signing secret and processes nothing', async () => {
    for (const env of [
      {},
      { RESEND_WEBHOOK_SECRET: '' },
      { RESEND_WEBHOOK_SECRET: 'whsec_short' },
    ]) {
      const s = setup();
      expect(await status(s.send({ env }))).toMatchObject({
        status: 503,
        body: { reason: 'not_configured' },
      });
      expect(s.prisma.providerWebhookEvent.create).not.toHaveBeenCalled();
      expect(s.recordProviderSignal).not.toHaveBeenCalled();
    }
  });

  it('503 comes before any look at the request (an unsigned event is never processed)', async () => {
    const s = setup();
    const r = await status(
      s.svc.receive({ rawBody: payload(), now: NOW, env: {} }),
    );
    expect(r).toMatchObject({ status: 503 });
  });

  it('refuses when the raw body is not available', async () => {
    const s = setup();
    for (const rawBody of [undefined, Buffer.alloc(0)])
      expect(
        await status(
          s.svc.receive({
            rawBody,
            id: 'msg_fake_1',
            timestamp: String(TS),
            signature: 'v1,AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
            now: NOW,
            env: { RESEND_WEBHOOK_SECRET: KEY_A },
          }),
        ),
      ).toMatchObject({
        status: 400,
        body: { reason: 'raw_body_unavailable' },
      });
    expect(s.prisma.providerWebhookEvent.create).not.toHaveBeenCalled();
  });

  it('rejects an invalid signature with 401 and stores nothing', async () => {
    const s = setup();
    expect(await status(s.send({ key: KEY_B }))).toMatchObject({
      status: 401,
      body: { reason: 'bad_signature' },
    });
    expect(
      await status(
        s.send({
          signature: undefined,
          body: payload(),
          id: 'msg_fake_1',
          key: KEY_A,
          ts: TS - 301,
        }),
      ),
    ).toMatchObject({
      status: 401,
      body: { reason: 'timestamp_out_of_tolerance' },
    });
    expect(s.prisma.providerWebhookEvent.create).not.toHaveBeenCalled();
    expect(s.recordProviderSignal).not.toHaveBeenCalled();
  });

  it('rejects a missing signature header', async () => {
    const s = setup();
    const r = await status(
      s.svc.receive({
        rawBody: payload(),
        id: 'msg_fake_1',
        timestamp: String(TS),
        now: NOW,
        env: { RESEND_WEBHOOK_SECRET: KEY_A },
      }),
    );
    expect(r).toMatchObject({
      status: 401,
      body: { reason: 'missing_headers' },
    });
  });

  it('accepts the previous key during a rotation', async () => {
    const s = setup();
    const env = { RESEND_WEBHOOK_SECRET: `${KEY_B},${KEY_A}` };
    expect(await s.send({ env, key: KEY_A })).toMatchObject({
      ok: true,
      outcome: 'applied',
    });
    expect(await s.send({ env, key: KEY_B, id: 'msg_fake_2' })).toMatchObject({
      ok: true,
    });
  });

  it('rejects a body that verifies but is not JSON', async () => {
    const s = setup();
    expect(
      await status(s.send({ body: Buffer.from('not json') })),
    ).toMatchObject({
      status: 400,
      body: { reason: 'invalid_json' },
    });
  });

  it('reconciles a delivered event by provider message id, as webhook evidence', async () => {
    const s = setup();
    expect(await s.send()).toEqual({
      ok: true,
      duplicate: false,
      outcome: 'applied',
    });
    expect(s.prisma.leadDelivery.findFirst.mock.calls[0][0].where).toEqual({
      providerName: 'resend',
      OR: [
        { providerEmailId: EMAIL },
        {
          providerEmailId: null,
          providerRawStatus: { contains: `email_id=${EMAIL}` },
        },
      ],
    });
    expect(s.recordProviderSignal).toHaveBeenCalledWith(
      { id: 'del_fake_1', tenantId: 'tenant_a' },
      { kind: 'delivered' },
      {
        source: 'webhook',
        providerEventId: 'msg_fake_1',
        at: new Date('2026-12-10T11:59:58.000Z'),
        rawStatus: `resend_delivered email_id=${EMAIL}`,
      },
    );
    expect(s.created[0]).toMatchObject({
      provider: 'resend',
      eventId: 'msg_fake_1',
      eventType: 'email.delivered',
      providerMessageId: EMAIL,
      outcome: 'applied',
      tenantId: 'tenant_a',
      deliveryId: 'del_fake_1',
    });
    expect(s.opsState.set).toHaveBeenCalledWith(
      'resend.webhook_last_event',
      { eventType: 'email.delivered' },
      NOW,
    );
  });

  it('replay: the same event id is acknowledged and ignored', async () => {
    const s = setup();
    await s.send();
    expect(await s.send()).toEqual({
      ok: true,
      duplicate: true,
      outcome: 'duplicate',
    });
    // Same id with a different (validly signed) body is still a replay.
    expect(await s.send({ body: payload('email.bounced') })).toMatchObject({
      duplicate: true,
    });
    expect(s.recordProviderSignal).toHaveBeenCalledTimes(1);
    expect(s.stored.size).toBe(1);
  });

  it('an unknown message id is stored and counted, not an error', async () => {
    const s = setup({ delivery: null });
    expect(await s.send()).toEqual({
      ok: true,
      duplicate: false,
      outcome: 'unmatched',
    });
    expect(s.created[0]).toMatchObject({
      outcome: 'unmatched',
      providerMessageId: EMAIL,
    });
    expect(s.created[0].deliveryId).toBeUndefined();
    expect(s.metrics.increment).toHaveBeenCalledWith(
      'adf.webhook.outcome.unmatched',
    );
    expect(s.recordProviderSignal).not.toHaveBeenCalled();
    expect(s.logger.error).not.toHaveBeenCalled();
  });

  it('an event type the pipeline does not act on is stored as unsupported', async () => {
    const s = setup();
    expect(await s.send({ body: payload('email.opened') })).toMatchObject({
      outcome: 'unsupported',
    });
    expect(s.prisma.leadDelivery.findFirst).not.toHaveBeenCalled();
  });

  it('passes the typed bounce through and stores its class as a code', async () => {
    const s = setup();
    await s.send({
      body: payload('email.bounced', {
        bounce: {
          type: 'Transient',
          subType: 'MailboxFull',
          message: 'mailbox of crm-inbox@example.com is full',
        },
      }),
    });
    expect(s.recordProviderSignal.mock.calls[0][1]).toEqual({
      kind: 'failed',
      reason: 'soft_bounce',
      retryable: true,
      detailCode: 'bounce_transient_mailboxfull',
    });
    expect(s.created[0]).toMatchObject({
      detailCode: 'soft_bounce:bounce_transient_mailboxfull',
      retryable: true,
    });
  });

  it('a reconciliation error leaves the stored event pending and still acknowledges', async () => {
    const s = setup({
      signal: jest.fn().mockRejectedValue(new Error('delivery_in_flight')),
    });
    expect(await s.send()).toMatchObject({ ok: true, outcome: 'pending' });
    expect(s.created[0].outcome).toBe('pending');
  });

  it('retries pending and unmatched events later, without re-verifying or duplicating', async () => {
    const signal = jest
      .fn()
      .mockResolvedValueOnce('pending')
      .mockResolvedValue('applied');
    const s = setup({ signal });
    await s.send();
    expect(s.created[0].outcome).toBe('pending');
    expect(await s.svc.retryUnsettled(NOW)).toBe(1);
    expect(s.created[0]).toMatchObject({ outcome: 'applied', attempts: 2 });
    expect(signal).toHaveBeenLastCalledWith(
      { id: 'del_fake_1', tenantId: 'tenant_a' },
      { kind: 'delivered' },
      expect.objectContaining({
        source: 'webhook',
        providerEventId: 'msg_fake_1',
      }),
    );
    expect(
      s.prisma.providerWebhookEvent.findMany.mock.calls[0][0].where,
    ).toMatchObject({
      provider: 'resend',
      outcome: { in: ['pending', 'unmatched', 'received'] },
      attempts: { lt: 12 },
    });
  });

  it('never stores or logs a recipient, sender, subject or body', async () => {
    const s = setup();
    await s.send();
    await s.send({
      id: 'msg_fake_2',
      body: payload('email.bounced', {
        bounce: {
          type: 'Permanent',
          message: 'crm-inbox@example.com mailbox-said-no',
        },
      }),
    });
    await status(s.send({ id: 'msg_fake_3', key: KEY_B }));
    const everything = JSON.stringify([
      s.created,
      s.logger.log.mock.calls,
      s.logger.warn.mock.calls,
      s.metrics.increment.mock.calls,
      s.opsState.set.mock.calls,
      s.recordProviderSignal.mock.calls,
    ]);
    for (const secretish of [
      'example.com',
      'amqur-lead-fake',
      'AMQUR <',
      'whsec_',
      'mailbox-said-no',
    ])
      expect(everything).not.toContain(secretish);
  });
});
