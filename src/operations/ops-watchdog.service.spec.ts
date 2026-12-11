import {
  OpsCondition,
  OpsWatchdogService,
  readWatchdogConfig,
  WORKER_HEARTBEAT_KEY,
} from './ops-watchdog.service';

const NOW = new Date('2026-12-09T12:00:00Z');
const ago = (min: number) => new Date(NOW.getTime() - min * 60_000);
const cfg = readWatchdogConfig({});

function healthyLlm() {
  return {
    status: jest.fn().mockResolvedValue({
      budgetExhausted: false,
      tokensUsedToday: 10,
      dailyTokenBudget: 1000,
      providers: [
        {
          provider: 'anthropic',
          configured: true,
          circuitOpen: false,
          failures: 0,
        },
      ],
      spend: { groupCapExhausted: false, tenantDailyCapUsd: null },
    }),
    tenantSpendToday: jest.fn(),
  };
}

function setup(
  over: {
    leadGroups?: unknown[];
    leadSample?: unknown[];
    accepted?: unknown[];
    outbox?: unknown[];
    escalations?: unknown[];
    slaBreaches?: unknown[];
    notifyFailed?: unknown[];
    noRecipient?: unknown[];
    verifiedRecipients?: unknown[];
    incidents?: unknown;
    tenants?: Array<{ id: string; slug: string }>;
    runsOk?: unknown[];
    runsAny?: unknown[];
    state?: Record<string, { value: Record<string, unknown>; at: Date }>;
    reviewGroups?: unknown[];
    reviewRoutes?: unknown[];
    webhook?: boolean;
    notify?: jest.Mock;
    llm?: ReturnType<typeof healthyLlm>;
  } = {},
) {
  const leadGroupBy = jest.fn(async (args: { by: string[] }) =>
    args.by.includes('status')
      ? (over.leadGroups ?? [])
      : (over.accepted ?? []),
  );
  const runGroupBy = jest.fn(async (args: { where: { status?: string } }) =>
    args.where.status ? (over.runsOk ?? []) : (over.runsAny ?? []),
  );
  const prisma = {
    leadDelivery: {
      groupBy: leadGroupBy,
      findMany: jest.fn().mockResolvedValue(over.leadSample ?? []),
    },
    leadDeliveryRoute: {
      groupBy: jest.fn().mockResolvedValue(over.reviewGroups ?? []),
      findMany: jest.fn().mockResolvedValue(over.reviewRoutes ?? []),
    },
    outboxEvent: { groupBy: jest.fn().mockResolvedValue(over.outbox ?? []) },
    escalation: {
      // One mock, four checks: the unnotified check filters on `notifiedAt: null`, the SLA check
      // on `slaDueAt`, the failed-notification check on FAILED and the recipient check on NOT_SENT.
      groupBy: jest.fn(
        async (args: {
          where: {
            notifiedAt?: null;
            slaDueAt?: unknown;
            notificationStatus?: unknown;
          };
        }) => {
          if (args.where.notifiedAt === null) return over.escalations ?? [];
          if (args.where.slaDueAt) return over.slaBreaches ?? [];
          if (args.where.notificationStatus === 'FAILED')
            return over.notifyFailed ?? [];
          return over.noRecipient ?? [];
        },
      ),
    },
    escalationRecipient: {
      groupBy: jest.fn().mockResolvedValue(over.verifiedRecipients ?? []),
    },
    tenant: {
      findMany: jest.fn(
        async (args: { where?: { slug?: unknown; id?: { in: string[] } } }) => {
          const all = over.tenants ?? [{ id: 't1', slug: 'store-one' }];
          if (args.where?.slug)
            return all.filter((t) => t.slug.startsWith('dial-'));
          return all;
        },
      ),
    },
    location: { findFirst: jest.fn().mockResolvedValue(null) },
    inventoryImportRun: { groupBy: runGroupBy },
  };
  const claimed = new Map<string, Date>();
  const state = {
    get: jest.fn(async (key: string) => over.state?.[key] ?? null),
    set: jest.fn().mockResolvedValue(undefined),
    claim: jest.fn(
      async (
        key: string,
        windowMs: number,
        now: Date,
        newestAt?: Date | null,
      ) => {
        const prev = claimed.get(key);
        if (prev && now.getTime() - prev.getTime() < windowMs) return false;
        if (prev && newestAt && newestAt.getTime() <= prev.getTime())
          return false;
        claimed.set(key, now);
        return { previousAt: prev ?? null };
      },
    ),
    release: jest.fn(async (key: string) => {
      claimed.delete(key);
    }),
  };
  const notify =
    over.notify ?? jest.fn().mockResolvedValue({ delivered: true });
  const alerts = {
    webhookConfigured: jest.fn().mockReturnValue(over.webhook ?? true),
    notify,
  };
  const svc = new OpsWatchdogService(
    prisma as never,
    alerts as never,
    state as never,
    (over.llm ?? healthyLlm()) as never,
    { increment: jest.fn() } as never,
    over.incidents as never,
  );
  const warn = jest
    .spyOn((svc as unknown as { logger: { warn: () => void } }).logger, 'warn')
    .mockImplementation(() => undefined);
  return { svc, prisma, state, alerts, notify, warn };
}

const fresh = {
  [WORKER_HEARTBEAT_KEY]: { value: { role: 'worker' }, at: ago(1) },
};
const codes = (cs: OpsCondition[]) => cs.map((c) => c.code).sort();

describe('OpsWatchdogService.evaluate', () => {
  it('is quiet when nothing is wrong', async () => {
    const s = setup({ state: fresh });
    expect(await s.svc.evaluate({}, NOW, cfg)).toEqual([]);
  });

  it('raises DEAD, FAILED and BLOCKED lead deliveries as separate conditions with ids, not contact data', async () => {
    const s = setup({
      state: fresh,
      leadGroups: [
        {
          tenantId: 't1',
          status: 'DEAD',
          _count: { _all: 2 },
          _max: { updatedAt: ago(10) },
        },
        {
          tenantId: 't1',
          status: 'FAILED',
          _count: { _all: 1 },
          _max: { updatedAt: ago(4) },
        },
        {
          tenantId: 't1',
          status: 'BLOCKED',
          _count: { _all: 3 },
          _max: { updatedAt: ago(30) },
        },
      ],
      leadSample: [
        { id: 'd-dead-1', tenantId: 't1', status: 'DEAD' },
        { id: 'd-dead-2', tenantId: 't1', status: 'DEAD' },
        { id: 'd-failed-1', tenantId: 't1', status: 'FAILED' },
      ],
    });
    const out = await s.svc.evaluate({}, NOW, cfg);
    expect(codes(out)).toEqual([
      'lead_delivery.blocked',
      'lead_delivery.dead',
      'lead_delivery.failed',
    ]);
    const dead = out.find((c) => c.code === 'lead_delivery.dead')!;
    expect(dead).toMatchObject({
      severity: 'critical',
      tenantId: 't1',
      tenantSlug: 'store-one',
      context: {
        count: 2,
        deliveryIds: 'd-dead-1,d-dead-2',
        newestAgeMinutes: 10,
      },
    });
    expect(dead.newestAt).toEqual(ago(10));
    expect(Object.keys(dead.context).sort()).toEqual([
      'count',
      'deliveryIds',
      'newestAgeMinutes',
      'windowHours',
    ]);
  });

  it('raises mail accepted but not delivered after the threshold (default 2h), live resend only', async () => {
    const s = setup({
      state: fresh,
      accepted: [
        { tenantId: 't1', _count: { _all: 4 }, _min: { acceptedAt: ago(600) } },
      ],
    });
    const out = await s.svc.evaluate({}, NOW, cfg);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      code: 'lead_delivery.accepted_not_delivered',
      context: { count: 4, thresholdHours: 2, oldestAgeMinutes: 600 },
    });
    const where = s.prisma.leadDelivery.groupBy.mock.calls.find(
      (c) => !c[0].by.includes('status'),
    )![0] as unknown as { where: Record<string, unknown> };
    expect(where.where).toMatchObject({
      status: 'ACCEPTED',
      deliveryMode: 'live',
      providerName: 'resend',
      acceptedAt: { lt: ago(120) },
    });
  });

  it('raises a distinct condition when the provider key cannot read delivery status', async () => {
    const s = setup({
      state: {
        ...fresh,
        'resend.delivery_monitor': {
          value: { state: 'unauthorized', httpStatus: 401 },
          at: ago(20),
        },
      },
    });
    const out = await s.svc.evaluate({}, NOW, cfg);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      code: 'lead_delivery.monitor_unavailable',
      tenantId: null,
      context: {
        provider: 'resend',
        httpStatus: 401,
        lastObservedAgeMinutes: 20,
      },
    });
    expect(out[0].summary).toMatch(/^Delivery monitoring unavailable/);
  });

  it('raises a condition per tenant for lead destinations flagged after a bounce or complaint', async () => {
    const s = setup({
      state: fresh,
      reviewGroups: [
        {
          tenantId: 't1',
          _count: { _all: 2 },
          _max: { needsReviewAt: ago(30) },
        },
      ],
      reviewRoutes: [
        { id: 'route_1', tenantId: 't1', needsReviewReason: 'hard_bounce' },
        { id: 'route_2', tenantId: 't1', needsReviewReason: 'complaint' },
        { id: 'route_9', tenantId: 't2', needsReviewReason: 'hard_bounce' },
      ],
    });
    const out = await s.svc.evaluate({}, NOW, cfg);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      code: 'lead_delivery.destination_needs_review',
      severity: 'critical',
      tenantId: 't1',
      context: {
        count: 2,
        routeIds: 'route_1,route_2',
        reasons: 'complaint,hard_bounce',
      },
      newestAt: ago(30),
    });
    // Ids and reason codes only: never the destination address.
    expect(JSON.stringify(out)).not.toContain('@');
    expect(s.prisma.leadDeliveryRoute.groupBy.mock.calls[0][0].where).toEqual({
      needsReview: true,
    });
  });

  it('scopes the destination-review condition to the tenant being evaluated', async () => {
    const s = setup({ state: fresh });
    await s.svc.evaluate({ tenantId: 't1' }, NOW, cfg);
    expect(
      s.prisma.leadDeliveryRoute.groupBy.mock.calls[0][0].where,
    ).toMatchObject({ tenantId: 't1', needsReview: true });
  });

  it('does not keep raising the monitor condition once the monitor reads again', async () => {
    const s = setup({
      state: {
        ...fresh,
        'resend.delivery_monitor': { value: { state: 'ok' }, at: ago(5) },
      },
    });
    expect(await s.svc.evaluate({}, NOW, cfg)).toEqual([]);
  });

  it('raises outbox dead letters per tenant with topics and counts', async () => {
    const s = setup({
      state: fresh,
      outbox: [
        {
          tenantId: 't1',
          topic: 'lead.delivery',
          _count: { _all: 2 },
          _max: { updatedAt: ago(8) },
        },
        {
          tenantId: 't1',
          topic: 'escalation.notify',
          _count: { _all: 1 },
          _max: { updatedAt: ago(3) },
        },
      ],
    });
    const out = await s.svc.evaluate({}, NOW, cfg);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      code: 'outbox.dead',
      severity: 'critical',
      context: { count: 3, topics: 'escalation.notify:1,lead.delivery:2' },
      newestAt: ago(3),
    });
  });

  it('raises open escalations nobody was notified about after 15 minutes', async () => {
    const s = setup({
      state: fresh,
      escalations: [
        {
          tenantId: 't1',
          _count: { _all: 25 },
          _min: { createdAt: ago(3000) },
        },
      ],
    });
    const out = await s.svc.evaluate({}, NOW, cfg);
    expect(out[0]).toMatchObject({
      code: 'escalation.unnotified',
      severity: 'critical',
      context: { count: 25, thresholdMinutes: 15, oldestAgeMinutes: 3000 },
    });
    expect(s.prisma.escalation.groupBy.mock.calls[0][0].where).toMatchObject({
      status: 'OPEN',
      notifiedAt: null,
      createdAt: { lt: ago(15) },
    });
  });

  it('raises a feed whose last successful import is older than 3h, and not a fresh one', async () => {
    const s = setup({
      state: fresh,
      tenants: [{ id: 'tc', slug: 'dial-chevy-of-chicago' }],
      runsOk: [
        {
          tenantId: 'tc',
          feedSourceKey: 'chevy/new',
          _max: { completedAt: ago(200) },
        },
        {
          tenantId: 'tc',
          feedSourceKey: 'chevy/used',
          _max: { completedAt: ago(40) },
        },
      ],
      runsAny: [
        {
          tenantId: 'tc',
          feedSourceKey: 'chevy/new',
          _max: { startedAt: ago(200) },
        },
        {
          tenantId: 'tc',
          feedSourceKey: 'chevy/used',
          _max: { startedAt: ago(40) },
        },
      ],
    });
    const out = await s.svc.evaluate({}, NOW, cfg);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      code: 'inventory.feed_stale',
      tenantId: 'tc',
      tenantSlug: 'dial-chevy-of-chicago',
      subject: 'chevy/new',
      context: {
        lastSuccessAgeMinutes: 200,
        thresholdHours: 3,
        everSucceeded: true,
      },
    });
  });

  it('does not call a feed stale where it never ran and ingestion is off in this process', async () => {
    const before = process.env.AMQUR_VAUTO_SFTP_ENABLED;
    delete process.env.AMQUR_VAUTO_SFTP_ENABLED;
    const s = setup({
      state: fresh,
      tenants: [{ id: 'tc', slug: 'dial-chevy-of-chicago' }],
    });
    expect(await s.svc.evaluate({}, NOW, cfg)).toEqual([]);
    process.env.AMQUR_VAUTO_SFTP_ENABLED = 'true';
    expect(codes(await s.svc.evaluate({}, NOW, cfg))).toEqual([
      'inventory.feed_stale',
      'inventory.feed_stale',
    ]);
    if (before === undefined) delete process.env.AMQUR_VAUTO_SFTP_ENABLED;
    else process.env.AMQUR_VAUTO_SFTP_ENABLED = before;
  });

  it('raises an exhausted model budget and an open provider circuit', async () => {
    const llm = healthyLlm();
    llm.status.mockResolvedValue({
      budgetExhausted: true,
      tokensUsedToday: 2_000_000,
      dailyTokenBudget: 2_000_000,
      providers: [
        {
          provider: 'anthropic',
          configured: true,
          circuitOpen: true,
          failures: 5,
        },
        {
          provider: 'openai',
          configured: false,
          circuitOpen: true,
          failures: 9,
        },
      ],
      spend: { groupCapExhausted: false, tenantDailyCapUsd: null },
    });
    const s = setup({ state: fresh, llm });
    const out = await s.svc.evaluate({}, NOW, cfg);
    expect(codes(out)).toEqual(['llm.budget_exhausted', 'llm.circuit_open']);
    expect(out.find((c) => c.code === 'llm.circuit_open')!.subject).toBe(
      'anthropic',
    );
  });

  it('raises a stale worker heartbeat', async () => {
    const s = setup({
      state: {
        [WORKER_HEARTBEAT_KEY]: { value: { role: 'worker' }, at: ago(40) },
      },
    });
    const out = await s.svc.evaluate({}, NOW, cfg);
    expect(out[0]).toMatchObject({
      code: 'worker.heartbeat_stale',
      severity: 'critical',
      context: { thresholdMinutes: 15, ageMinutes: 40 },
    });
  });

  it('a failing check does not hide the others', async () => {
    const s = setup({
      state: fresh,
      escalations: [
        { tenantId: 't1', _count: { _all: 1 }, _min: { createdAt: ago(60) } },
      ],
    });
    s.prisma.outboxEvent.groupBy.mockRejectedValue(new Error('db'));
    expect(codes(await s.svc.evaluate({}, NOW, cfg))).toEqual([
      'escalation.unnotified',
    ]);
  });

  it('scopes every tenant-owned query to the requested tenant and rooftop', async () => {
    const s = setup({ state: fresh });
    await s.svc.evaluate({ tenantId: 't9', locationId: 'l9' }, NOW, cfg);
    for (const call of s.prisma.leadDelivery.groupBy.mock.calls)
      expect((call[0] as unknown as { where: object }).where).toMatchObject({
        tenantId: 't9',
        locationId: 'l9',
      });
    expect(s.prisma.escalation.groupBy.mock.calls[0][0].where).toMatchObject({
      tenantId: 't9',
      locationId: 'l9',
    });
    // The outbox has no rooftop column: tenant scope only.
    const outboxWhere = s.prisma.outboxEvent.groupBy.mock.calls[0][0].where;
    expect(outboxWhere).toMatchObject({ tenantId: 't9' });
    expect(outboxWhere).not.toHaveProperty('locationId');
  });
});

/** Alerts sent for one code (later runs in a test also see the fixture heartbeat go stale). */
const sent = (notify: jest.Mock, code: string) =>
  notify.mock.calls.filter((c) => (c[0] as { code: string }).code === code)
    .length;

describe('OpsWatchdogService alerts', () => {
  const escalations = [
    { tenantId: 't1', _count: { _all: 25 }, _min: { createdAt: ago(3000) } },
  ];

  it('alerts at most once per hour per condition and tenant', async () => {
    const s = setup({ state: fresh, escalations });
    for (const min of [0, 5, 30, 55])
      await s.svc.run(new Date(NOW.getTime() + min * 60_000), cfg);
    expect(sent(s.notify, 'escalation.unnotified')).toBe(1);
    await s.svc.run(new Date(NOW.getTime() + 61 * 60_000), cfg);
    expect(sent(s.notify, 'escalation.unnotified')).toBe(2);
  });

  it('sends slug, counts and ages only', async () => {
    const s = setup({ state: fresh, escalations });
    await s.svc.run(NOW, cfg);
    expect(s.notify).toHaveBeenCalledWith({
      code: 'escalation.unnotified',
      severity: 'critical',
      summary:
        'Customer handoffs are open and no one has been notified about them.',
      context: {
        tenant: 'store-one',
        count: 25,
        thresholdMinutes: 15,
        oldestAgeMinutes: 3000,
      },
    });
  });

  it('without a webhook it still writes one structured WARN per condition per hour', async () => {
    const s = setup({ state: fresh, escalations, webhook: false });
    for (const min of [0, 5, 10])
      await s.svc.run(new Date(NOW.getTime() + min * 60_000), cfg);
    expect(s.notify).not.toHaveBeenCalled();
    expect(s.warn).toHaveBeenCalledTimes(1);
    const line = (s.warn.mock.calls[0] as unknown as [string])[0];
    expect(line.startsWith('ops_condition ')).toBe(true);
    expect(JSON.parse(line.slice('ops_condition '.length))).toEqual({
      code: 'escalation.unnotified',
      severity: 'critical',
      tenant: 'store-one',
      count: 25,
      thresholdMinutes: 15,
      oldestAgeMinutes: 3000,
    });
  });

  it('does not repeat an event-type alert when nothing new has failed since the last one', async () => {
    const s = setup({
      state: fresh,
      leadGroups: [
        {
          tenantId: 't1',
          status: 'DEAD',
          _count: { _all: 1 },
          _max: { updatedAt: ago(10) },
        },
      ],
    });
    await s.svc.run(NOW, cfg);
    await s.svc.run(new Date(NOW.getTime() + 2 * 3_600_000), cfg);
    expect(sent(s.notify, 'lead_delivery.dead')).toBe(1);
  });

  it('retries on the next tick when the webhook could not be reached', async () => {
    const notify = jest
      .fn()
      .mockResolvedValueOnce({ delivered: false, reason: 'delivery_failed' })
      .mockResolvedValue({ delivered: true });
    const s = setup({ state: fresh, escalations, notify });
    await s.svc.run(NOW, cfg);
    await s.svc.run(new Date(NOW.getTime() + 5 * 60_000), cfg);
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it('keeps separate cooldowns for two feeds of one tenant', async () => {
    const s = setup({
      state: fresh,
      tenants: [{ id: 'tc', slug: 'dial-chevy-of-chicago' }],
      runsAny: [
        {
          tenantId: 'tc',
          feedSourceKey: 'chevy/new',
          _max: { startedAt: ago(900) },
        },
        {
          tenantId: 'tc',
          feedSourceKey: 'chevy/used',
          _max: { startedAt: ago(900) },
        },
      ],
    });
    await s.svc.run(NOW, cfg);
    expect(s.notify).toHaveBeenCalledTimes(2);
  });
});

describe('OpsWatchdogService.tick', () => {
  const env = { ...process.env };
  afterEach(() => {
    process.env = { ...env };
  });

  it('beats and evaluates in the process that owns background work', async () => {
    delete process.env.OUTBOX_PROCESSOR_ENABLED;
    const s = setup({ state: fresh });
    await s.svc.tick();
    expect(s.state.set).toHaveBeenCalledWith(
      WORKER_HEARTBEAT_KEY,
      expect.objectContaining({ role: expect.any(String) }),
      expect.any(Date),
    );
    expect(s.prisma.escalation.groupBy).toHaveBeenCalled();
  });

  it('on an API replica only watches the worker heartbeat', async () => {
    process.env.OUTBOX_PROCESSOR_ENABLED = 'false';
    const s = setup({
      state: {
        [WORKER_HEARTBEAT_KEY]: {
          value: { role: 'worker' },
          at: new Date(Date.now() - 60 * 60_000),
        },
      },
    });
    await s.svc.tick();
    expect(s.state.set).not.toHaveBeenCalled();
    expect(s.prisma.escalation.groupBy).not.toHaveBeenCalled();
    expect(s.notify).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'worker.heartbeat_stale' }),
    );
  });

  it('can be switched off', async () => {
    process.env.OPS_WATCHDOG_ENABLED = 'false';
    const s = setup({ state: fresh });
    await s.svc.tick();
    expect(s.state.set).not.toHaveBeenCalled();
  });
});

describe('OpsWatchdogService handoff queue conditions', () => {
  it('raises SLA breaches, failed notifications and a dealership without a verified recipient', async () => {
    const s = setup({
      state: fresh,
      slaBreaches: [
        { tenantId: 't1', _count: { _all: 2 }, _min: { slaDueAt: ago(90) } },
      ],
      notifyFailed: [
        {
          tenantId: 't1',
          _count: { _all: 1 },
          _max: { notificationUpdatedAt: ago(5) },
        },
      ],
      noRecipient: [
        {
          tenantId: 't1',
          needsManagerReview: true,
          _count: { _all: 25 },
          _min: { createdAt: ago(3000) },
        },
        {
          tenantId: 't1',
          needsManagerReview: false,
          _count: { _all: 2 },
          _min: { createdAt: ago(20) },
        },
      ],
    });
    const out = await s.svc.evaluate({}, NOW, cfg);
    expect(codes(out)).toEqual([
      'escalation.no_verified_recipient',
      'escalation.notification_failed',
      'escalation.sla_breached',
    ]);
    expect(
      out.find((c) => c.code === 'escalation.sla_breached')?.context,
    ).toEqual({ count: 2, oldestOverdueMinutes: 90 });
    expect(
      out.find((c) => c.code === 'escalation.no_verified_recipient')?.context,
    ).toEqual({ count: 27, awaitingManagerReview: 25, oldestAgeMinutes: 3000 });
  });

  it('does not raise the recipient condition once a verified recipient exists', async () => {
    const s = setup({
      state: fresh,
      noRecipient: [
        {
          tenantId: 't1',
          needsManagerReview: false,
          _count: { _all: 2 },
          _min: { createdAt: ago(20) },
        },
      ],
      verifiedRecipients: [{ tenantId: 't1', _count: { _all: 1 } }],
    });
    expect(codes(await s.svc.evaluate({}, NOW, cfg))).toEqual([]);
    expect(
      s.prisma.escalationRecipient.groupBy.mock.calls[0][0].where,
    ).toMatchObject({ enabled: true, verified: true });
  });

  it('treats SENT, DELIVERED and SUPPRESSED handoffs as not unnotified, and never counts rows without an SLA', async () => {
    const s = setup({ state: fresh });
    await s.svc.evaluate({ tenantId: 't9' }, NOW, cfg);
    const calls = s.prisma.escalation.groupBy.mock.calls.map(
      (c) => (c[0] as { where: Record<string, unknown> }).where,
    );
    expect(calls[0]).toMatchObject({
      tenantId: 't9',
      notificationStatus: { notIn: ['SENT', 'DELIVERED', 'SUPPRESSED'] },
    });
    expect(calls[1]).toMatchObject({
      tenantId: 't9',
      status: 'OPEN',
      acknowledgedAt: null,
      slaDueAt: { lt: NOW },
    });
    for (const where of calls) expect(where).toMatchObject({ tenantId: 't9' });
  });
});

describe('OpsWatchdogService incidents', () => {
  const incidents = () => ({
    syncWatchdog: jest.fn(async (conds: Array<{ code: string }>) => ({
      opened: conds.length,
      recovered: 0,
      alertIdByKey: new Map(
        conds.map((c) => [`${c.code}|t:t1|`, `alert-${c.code}`]),
      ),
    })),
    recordWatchdogHealth: jest.fn().mockResolvedValue(undefined),
    deliverDue: jest.fn().mockResolvedValue(0),
    recordEnvDelivery: jest.fn().mockResolvedValue(undefined),
  });
  const escalations = [
    { tenantId: 't1', _count: { _all: 25 }, _min: { createdAt: ago(3000) } },
  ];

  it('stores every condition as an incident even with no webhook configured', async () => {
    const inc = incidents();
    const s = setup({
      state: fresh,
      escalations,
      webhook: false,
      incidents: inc,
    });
    await s.svc.run(NOW, cfg);
    expect(s.notify).not.toHaveBeenCalled();
    const [conds, checks] = inc.syncWatchdog.mock.calls[0] as unknown as [
      Array<Record<string, unknown>>,
      Array<{ name: string; ok: boolean; codes: string[] }>,
    ];
    expect(conds).toEqual([
      expect.objectContaining({
        code: 'escalation.unnotified',
        severity: 'CRITICAL',
        source: 'watchdog',
        tenantId: 't1',
        details: expect.objectContaining({ count: 25 }),
      }),
    ]);
    expect(checks.map((c) => c.name)).toContain('escalation_unnotified');
    expect(checks.every((c) => c.ok)).toBe(true);
    expect(inc.recordWatchdogHealth).toHaveBeenCalledWith(checks, NOW);
    expect(inc.deliverDue).toHaveBeenCalledWith(NOW);
  });

  it('reports a failed check as not ok so its incidents are never auto-resolved', async () => {
    const inc = incidents();
    const s = setup({ state: fresh, incidents: inc });
    s.prisma.outboxEvent.groupBy.mockRejectedValue(new Error('db'));
    await s.svc.run(NOW, cfg);
    const checks = (
      inc.syncWatchdog.mock.calls[0] as unknown as [
        unknown,
        Array<{ name: string; ok: boolean; codes: string[] }>,
      ]
    )[1];
    expect(checks.find((c) => c.name === 'outbox_dead')).toMatchObject({
      ok: false,
      codes: ['outbox.dead'],
    });
  });

  it('records the env-webhook attempt beside the incident', async () => {
    const inc = incidents();
    const s = setup({ state: fresh, escalations, incidents: inc });
    await s.svc.run(NOW, cfg);
    expect(inc.recordEnvDelivery).toHaveBeenCalledWith(
      'alert-escalation.unnotified',
      { delivered: true },
      NOW,
    );
  });

  it('a failing incident store does not stop the log line or the webhook', async () => {
    const inc = incidents();
    inc.syncWatchdog.mockRejectedValue(new Error('db'));
    const s = setup({ state: fresh, escalations, incidents: inc });
    const out = await s.svc.run(NOW, cfg);
    expect(out.raised).toBe(1);
    expect(s.notify).toHaveBeenCalledTimes(1);
  });
});
