import { SystemStatusService } from './system-status.service';

const NOW = new Date('2026-12-09T12:00:00Z');
const ago = (min: number) => new Date(NOW.getTime() - min * 60_000);

function setup(over: { monitor?: unknown; dbDown?: boolean } = {}) {
  const prisma = {
    $queryRaw: jest.fn(() =>
      over.dbDown ? Promise.reject(new Error('x')) : Promise.resolve([1]),
    ),
    leadDelivery: {
      groupBy: jest.fn().mockResolvedValue([
        { status: 'ACCEPTED', _count: { _all: 7 } },
        { status: 'DELIVERED', _count: { _all: 2 } },
        { status: 'BLOCKED', _count: { _all: 1 } },
      ]),
      findFirst: jest.fn().mockResolvedValue({
        id: 'd1',
        status: 'ACCEPTED',
        queuedAt: ago(900),
      }),
    },
    escalation: {
      aggregate: jest.fn().mockResolvedValue({
        _count: { _all: 25 },
        _min: { createdAt: ago(3000) },
      }),
    },
    outboxEvent: { count: jest.fn().mockResolvedValue(3) },
  };
  const watchdog = {
    heartbeat: jest.fn().mockResolvedValue({
      lastBeatAt: ago(2),
      ageSeconds: 120,
      stale: false,
      role: 'worker',
    }),
    feedHealth: jest.fn().mockResolvedValue([
      {
        feedSourceKey: 'chevy/new',
        tenantId: 'tc',
        tenantSlug: 'dial-chevy-of-chicago',
        lastSuccessAt: ago(30),
        lastSuccessAgeMinutes: 30,
        lastRunAt: ago(30),
        stale: false,
      },
    ]),
    evaluate: jest.fn().mockResolvedValue([
      {
        code: 'escalation.unnotified',
        severity: 'critical',
        tenantId: 't1',
        tenantSlug: 'store-one',
        subject: null,
        summary: 's',
        context: { count: 25 },
      },
    ]),
  };
  const svc = new SystemStatusService(
    prisma as never,
    { isRedisHealthy: () => true } as never,
    { webhookConfigured: () => false } as never,
    { get: jest.fn().mockResolvedValue(over.monitor ?? null) } as never,
    watchdog as never,
  );
  return { svc, prisma, watchdog };
}

describe('SystemStatusService.status', () => {
  it('reports each delivery status separately, never one success number', async () => {
    const s = setup();
    const out = await s.svc.status({ tenantId: 't1', locationId: null }, NOW);
    expect(out.leadDeliveries).toEqual({
      window: '7d',
      byStatus: { ACCEPTED: 7, DELIVERED: 2, BLOCKED: 1 },
      oldestNonTerminal: { id: 'd1', status: 'ACCEPTED', ageMinutes: 900 },
    });
  });

  it('carries worker, feeds, unnotified handoffs, dead letters and active conditions', async () => {
    const s = setup();
    const out = await s.svc.status({ tenantId: 't1', locationId: null }, NOW);
    expect(out.worker).toMatchObject({ ageSeconds: 120, stale: false });
    expect(out.feeds).toEqual([
      {
        feedSourceKey: 'chevy/new',
        tenant: 'dial-chevy-of-chicago',
        lastSuccessAt: ago(30),
        lastSuccessAgeMinutes: 30,
        lastRunAt: ago(30),
        stale: false,
      },
    ]);
    expect(out.escalations).toEqual({
      openUnnotified: 25,
      oldestAgeMinutes: 3000,
    });
    expect(out.outbox.dead).toBe(3);
    expect(out.alerting.webhookConfigured).toBe(false);
    expect(out.conditions).toEqual([
      {
        code: 'escalation.unnotified',
        severity: 'critical',
        tenant: 'store-one',
        subject: null,
        summary: 's',
        context: { count: 25 },
      },
    ]);
    expect(out.release).toEqual(
      expect.objectContaining({
        commitSha: expect.any(String),
        version: expect.any(String),
      }),
    );
  });

  it('says when delivery monitoring cannot read status, and "unknown" before the monitor reports', async () => {
    expect(
      (await setup().svc.status({ tenantId: 't1', locationId: null }, NOW))
        .deliveryMonitor.state,
    ).toBe('unknown');
    const s = setup({
      monitor: {
        value: { state: 'unauthorized', httpStatus: 401 },
        at: ago(9),
      },
    });
    expect(
      (await s.svc.status({ tenantId: 't1', locationId: null }, NOW))
        .deliveryMonitor,
    ).toMatchObject({ state: 'unauthorized', observedAt: ago(9) });
  });

  it('confines a tenant caller to their tenant and rooftop', async () => {
    const s = setup();
    await s.svc.status({ tenantId: 't1', locationId: 'l1' }, NOW);
    expect(s.prisma.leadDelivery.groupBy.mock.calls[0][0].where).toMatchObject({
      tenantId: 't1',
      locationId: 'l1',
    });
    expect(s.prisma.escalation.aggregate.mock.calls[0][0].where).toMatchObject({
      tenantId: 't1',
      locationId: 'l1',
    });
    expect(s.prisma.outboxEvent.count.mock.calls[0][0].where).toEqual({
      tenantId: 't1',
      status: 'DEAD',
    });
    expect(s.watchdog.evaluate.mock.calls[0][0]).toEqual({
      tenantId: 't1',
      locationId: 'l1',
    });
  });

  it('lets a platform admin read across tenants', async () => {
    const s = setup();
    const out = await s.svc.status({ tenantId: null, locationId: null }, NOW);
    expect(out.scope.allTenants).toBe(true);
    expect(
      s.prisma.leadDelivery.groupBy.mock.calls[0][0].where,
    ).not.toHaveProperty('tenantId');
  });

  it('reports not_ready when the database does not answer', async () => {
    const s = setup({ dbDown: true });
    const out = await s.svc.status({ tenantId: 't1', locationId: null }, NOW);
    expect(out.readiness).toMatchObject({
      status: 'not_ready',
      database: 'down',
    });
  });
});
