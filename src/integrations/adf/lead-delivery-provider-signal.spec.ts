import { LeadDeliveryService } from './lead-delivery.service';
import { ProviderSignal, PROVIDER_RETRY_CAP } from './provider-events';

type Row = Record<string, unknown> & {
  id: string;
  tenantId: string;
  status: string;
};

/** Minimal in-memory stand-in for the four tables recordProviderSignal touches. */
function fakeDb(delivery: Partial<Row> = {}) {
  const row: Row = {
    id: 'del_fake_1',
    tenantId: 'tenant_a',
    status: 'ACCEPTED',
    routeId: 'route_a',
    destinationFingerprint: 'fp_a',
    outboxEventId: 'obx_1',
    idempotencyKey: 'lead:fake',
    replayCount: 0,
    providerRetryCount: 0,
    providerFailureReason: null,
    deliveredAt: null,
    ...delivery,
  };
  const events: Array<Record<string, unknown>> = [];
  const routeUpdates: Array<{
    where: Record<string, unknown>;
    data: Record<string, unknown>;
  }> = [];
  const outboxUpdates: Array<{
    where: Record<string, unknown>;
    data: Record<string, unknown>;
  }> = [];
  const db = {
    leadDelivery: {
      findFirst: jest.fn(
        async ({ where }: { where: Record<string, unknown> }) =>
          where.id === row.id && where.tenantId === row.tenantId
            ? { ...row }
            : null,
      ),
      updateMany: jest.fn(
        async ({
          where,
          data,
        }: {
          where: Record<string, unknown>;
          data: Record<string, unknown>;
        }) => {
          if (
            where.id !== row.id ||
            where.tenantId !== row.tenantId ||
            where.status !== row.status
          )
            return { count: 0 };
          for (const [k, v] of Object.entries(data))
            row[k] =
              v && typeof v === 'object' && 'increment' in (v as object)
                ? (row[k] as number) + (v as { increment: number }).increment
                : v;
          return { count: 1 };
        },
      ),
      update: jest.fn(),
    },
    leadDeliveryEvent: {
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
        events.push(data);
        return data;
      }),
    },
    leadDeliveryRoute: {
      updateMany: jest.fn(async (args: (typeof routeUpdates)[number]) => {
        routeUpdates.push(args);
        return { count: 1 };
      }),
    },
    outboxEvent: {
      updateMany: jest.fn(async (args: (typeof outboxUpdates)[number]) => {
        outboxUpdates.push(args);
        return { count: 1 };
      }),
      findFirst: jest.fn(),
    },
    $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn(db),
    ),
  };
  const logger = { warn: jest.fn(), log: jest.fn(), error: jest.fn() };
  const svc = new LeadDeliveryService(
    db as never,
    { enqueue: jest.fn() } as never,
    { registerAbandonHandler: jest.fn() } as never,
    {} as never,
    {} as never,
    { increment: jest.fn() } as never,
    {} as never,
    {} as never,
  );
  (svc as unknown as { logger: typeof logger }).logger = logger;
  return { svc, row, events, routeUpdates, outboxUpdates, logger, db };
}

const REF = { id: 'del_fake_1', tenantId: 'tenant_a' };
const DELIVERED: ProviderSignal = { kind: 'delivered' };
const HARD: ProviderSignal = {
  kind: 'failed',
  reason: 'hard_bounce',
  retryable: false,
  detailCode: 'bounce_permanent_general',
};
const SOFT: ProviderSignal = {
  kind: 'failed',
  reason: 'soft_bounce',
  retryable: true,
  detailCode: 'bounce_transient_mailboxfull',
};
const COMPLAINT: ProviderSignal = {
  kind: 'failed',
  reason: 'complaint',
  retryable: false,
  detailCode: null,
};
const FAILED: ProviderSignal = {
  kind: 'failed',
  reason: 'provider_failed',
  retryable: false,
  detailCode: 'reached_daily_quota',
};
const hook = (id = 'msg_fake_1', at?: Date) => ({
  source: 'webhook' as const,
  providerEventId: id,
  at,
});

describe('LeadDeliveryService.recordProviderSignal', () => {
  it('delivered → DELIVERED, stamped with the provider time, with a webhook history row', async () => {
    const s = fakeDb();
    const at = new Date('2026-12-10T10:00:00Z');
    expect(
      await s.svc.recordProviderSignal(REF, DELIVERED, hook('msg_fake_1', at)),
    ).toBe('applied');
    expect(s.row.status).toBe('DELIVERED');
    expect(s.row.deliveredAt).toEqual(at);
    expect(s.events).toEqual([
      expect.objectContaining({
        fromStatus: 'ACCEPTED',
        toStatus: 'DELIVERED',
        source: 'webhook',
        providerEventId: 'msg_fake_1',
        actor: 'system',
      }),
    ]);
    expect(s.routeUpdates).toHaveLength(0);
  });

  it('the status poll goes through the same path and is labelled "poll"', async () => {
    const s = fakeDb();
    expect(
      await s.svc.recordProviderOutcome(
        s.row as never,
        'delivered',
        'resend:fake:delivered',
        'resend_delivered email_id=00000000-0000-4000-8000-000000000001',
      ),
    ).toBe(true);
    expect(s.row.status).toBe('DELIVERED');
    expect(s.events[0]).toMatchObject({
      source: 'poll',
      toStatus: 'DELIVERED',
    });
    const b = fakeDb();
    await b.svc.recordProviderOutcome(
      b.row as never,
      'bounced',
      'resend:fake:bounced',
      'resend_bounced',
    );
    expect(b.row).toMatchObject({
      status: 'FAILED',
      providerFailureReason: 'hard_bounce',
    });
    expect(b.events[0]).toMatchObject({ source: 'poll', toStatus: 'FAILED' });
  });

  it('hard bounce → FAILED(hard_bounce); the destination is flagged, not disabled; no re-send', async () => {
    const s = fakeDb();
    expect(await s.svc.recordProviderSignal(REF, HARD, hook())).toBe('applied');
    expect(s.row).toMatchObject({
      status: 'FAILED',
      providerFailureReason: 'hard_bounce',
      lastErrorCode: 'provider_hard_bounce',
      providerRetryCount: 0,
    });
    expect(s.events).toHaveLength(1);
    expect(s.events[0]).toMatchObject({
      toStatus: 'FAILED',
      reasonCode: 'provider_hard_bounce:bounce_permanent_general',
      source: 'webhook',
    });
    expect(s.routeUpdates).toEqual([
      {
        where: {
          id: 'route_a',
          tenantId: 'tenant_a',
          destinationFingerprint: 'fp_a',
        },
        data: expect.objectContaining({
          needsReview: true,
          needsReviewReason: 'hard_bounce',
        }),
      },
    ]);
    // Flagged only: nothing touches enabled / verified / productionEnabled.
    expect(Object.keys(s.routeUpdates[0].data).sort()).toEqual([
      'needsReview',
      'needsReviewAt',
      'needsReviewReason',
    ]);
    expect(s.outboxUpdates).toHaveLength(0);
  });

  it('complaint → FAILED(complaint) and flags the destination, even after DELIVERED', async () => {
    const s = fakeDb({ status: 'DELIVERED' });
    expect(await s.svc.recordProviderSignal(REF, COMPLAINT, hook())).toBe(
      'applied',
    );
    expect(s.row).toMatchObject({
      status: 'FAILED',
      providerFailureReason: 'complaint',
    });
    expect(s.routeUpdates[0].data).toMatchObject({
      needsReviewReason: 'complaint',
    });
  });

  it('provider failure → FAILED(provider_failed); the destination is not blamed', async () => {
    const s = fakeDb();
    expect(await s.svc.recordProviderSignal(REF, FAILED, hook())).toBe(
      'applied',
    );
    expect(s.row).toMatchObject({
      status: 'FAILED',
      providerFailureReason: 'provider_failed',
    });
    expect(s.events[0]).toMatchObject({
      reasonCode: 'provider_provider_failed:reached_daily_quota',
    });
    expect(s.routeUpdates).toHaveLength(0);
    expect(s.outboxUpdates).toHaveLength(0);
  });

  it('soft bounce → FAILED then re-queued through the SAME outbox event with backoff', async () => {
    const s = fakeDb();
    const before = Date.now();
    expect(await s.svc.recordProviderSignal(REF, SOFT, hook())).toBe('applied');
    expect(s.row).toMatchObject({ status: 'QUEUED', providerRetryCount: 1 });
    expect(s.events.map((e) => [e.fromStatus, e.toStatus, e.source])).toEqual([
      ['ACCEPTED', 'FAILED', 'webhook'],
      ['FAILED', 'QUEUED', 'system'],
    ]);
    expect(s.routeUpdates).toHaveLength(0);
    expect(s.outboxUpdates).toHaveLength(1);
    expect(s.outboxUpdates[0].where).toMatchObject({
      id: 'obx_1',
      tenantId: 'tenant_a',
    });
    const next = (s.outboxUpdates[0].data.nextAttemptAt as Date).getTime();
    expect(next - before).toBeGreaterThanOrEqual(15 * 60_000);
    expect(next - before).toBeLessThan(16 * 60_000);
  });

  it('backs off further on each soft bounce and goes DEAD once the cap is used up', async () => {
    const s = fakeDb();
    const delays: number[] = [];
    for (let i = 1; i <= PROVIDER_RETRY_CAP; i += 1) {
      const t = Date.now();
      expect(
        await s.svc.recordProviderSignal(REF, SOFT, hook(`msg_fake_${i}`)),
      ).toBe('applied');
      delays.push(
        Math.round(
          ((s.outboxUpdates[i - 1].data.nextAttemptAt as Date).getTime() - t) /
            60_000,
        ),
      );
      expect(s.row).toMatchObject({ status: 'QUEUED', providerRetryCount: i });
      s.row.status = 'ACCEPTED'; // the re-send was accepted again
    }
    expect(delays).toEqual([15, 30, 60]);
    expect(
      await s.svc.recordProviderSignal(REF, SOFT, hook('msg_fake_last')),
    ).toBe('applied');
    expect(s.row).toMatchObject({
      status: 'DEAD',
      providerRetryCount: PROVIDER_RETRY_CAP,
      lastErrorCode: 'provider_retry_cap',
      providerFailureReason: 'soft_bounce',
    });
    expect(s.outboxUpdates).toHaveLength(PROVIDER_RETRY_CAP);
    expect(
      s.events.slice(-2).map((e) => [e.fromStatus, e.toStatus, e.reasonCode]),
    ).toEqual([
      [
        'ACCEPTED',
        'FAILED',
        'provider_soft_bounce:bounce_transient_mailboxfull',
      ],
      ['FAILED', 'DEAD', 'provider_retry_cap'],
    ]);
  });

  it('out of order: a bounce older than DELIVERED changes nothing', async () => {
    const s = fakeDb({ status: 'DELIVERED' });
    for (const sig of [HARD, SOFT, FAILED])
      expect(await s.svc.recordProviderSignal(REF, sig, hook())).toBe('noop');
    expect(s.row.status).toBe('DELIVERED');
    expect(s.events).toHaveLength(0);
    expect(s.routeUpdates).toHaveLength(0);
  });

  it('out of order: "delivered" after a recorded failure is ignored, never a promotion', async () => {
    for (const status of ['FAILED', 'DEAD', 'BLOCKED', 'CRM_REJECTED']) {
      const s = fakeDb({ status });
      expect(await s.svc.recordProviderSignal(REF, DELIVERED, hook())).toBe(
        'ignored',
      );
      expect(s.row.status).toBe(status);
      expect(s.events).toHaveLength(0);
    }
  });

  it('nothing from the provider can change a delivery with CRM evidence', async () => {
    for (const status of ['CRM_PARSED', 'CRM_MATCHED', 'CRM_REJECTED'])
      for (const sig of [HARD, SOFT, COMPLAINT, FAILED, DELIVERED]) {
        const s = fakeDb({ status });
        expect(['noop', 'ignored']).toContain(
          await s.svc.recordProviderSignal(REF, sig, hook()),
        );
        expect(s.row.status).toBe(status);
        expect(s.events).toHaveLength(0);
      }
  });

  it('a duplicate "delivered" is a no-op', async () => {
    const s = fakeDb({ status: 'DELIVERED' });
    expect(await s.svc.recordProviderSignal(REF, DELIVERED, hook())).toBe(
      'noop',
    );
    expect(s.events).toHaveLength(0);
  });

  it('an event that raced the acceptance write waits; it is never applied to QUEUED / SENT', async () => {
    for (const status of ['QUEUED', 'SENT'])
      for (const sig of [
        DELIVERED,
        HARD,
        { kind: 'delayed' } as ProviderSignal,
      ]) {
        const s = fakeDb({ status });
        expect(await s.svc.recordProviderSignal(REF, sig, hook())).toBe(
          'pending',
        );
        expect(s.row.status).toBe(status);
      }
  });

  it('"delayed" is a history note only: no state change, no re-send', async () => {
    const s = fakeDb();
    expect(
      await s.svc.recordProviderSignal(REF, { kind: 'delayed' }, hook()),
    ).toBe('noop');
    expect(s.row.status).toBe('ACCEPTED');
    expect(s.events).toEqual([
      expect.objectContaining({
        fromStatus: 'ACCEPTED',
        toStatus: 'ACCEPTED',
        reasonCode: 'provider_delivery_delayed',
        source: 'webhook',
      }),
    ]);
    expect(s.outboxUpdates).toHaveLength(0);
  });

  it('"sent" tells us nothing new', async () => {
    const s = fakeDb();
    expect(
      await s.svc.recordProviderSignal(REF, { kind: 'sent' }, hook()),
    ).toBe('noop');
    expect(s.db.leadDelivery.findFirst).not.toHaveBeenCalled();
  });

  it('looks the delivery up inside its own tenant only', async () => {
    const s = fakeDb();
    expect(
      await s.svc.recordProviderSignal(
        { id: 'del_fake_1', tenantId: 'tenant_b' },
        HARD,
        hook(),
      ),
    ).toBe('ignored');
    expect(s.row.status).toBe('ACCEPTED');
    expect(s.routeUpdates).toHaveLength(0);
  });

  it('logs ids and codes only', async () => {
    const s = fakeDb();
    await s.svc.recordProviderSignal(REF, HARD, {
      ...hook(),
      rawStatus: 'resend_bounced to=leads@example.com',
    });
    const text = JSON.stringify(s.logger.warn.mock.calls);
    expect(text).toContain('reason=hard_bounce');
    expect(text).not.toContain('@');
    expect(String(s.row.providerRawStatus)).not.toContain('example.com');
  });
});
