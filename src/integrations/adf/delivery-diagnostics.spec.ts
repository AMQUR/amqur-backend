import {
  buildTimeline,
  ChannelHealth,
  DiagnosticDelivery,
  DiagnosticEvent,
  receiptUnknown,
  receiptUnknownReason,
  receiptUnknownThresholdMs,
  summarize,
} from './delivery-diagnostics';
import { DeliveryDiagnosticsService } from './delivery-diagnostics.service';
import { DeliveryDiagnosticsController } from './delivery-diagnostics.controller';

const NOW = new Date('2026-12-10T12:00:00Z');
const ago = (min: number) => new Date(NOW.getTime() - min * 60_000);
const TWO_H = 2 * 60 * 60_000;
const BOTH: ChannelHealth = { webhookSeen: true, apiKeyCanReadStatus: 'yes' };
const NONE: ChannelHealth = { webhookSeen: false, apiKeyCanReadStatus: 'no' };

const delivery = (
  over: Partial<DiagnosticDelivery> = {},
): DiagnosticDelivery => ({
  id: 'del_fake_1',
  status: 'ACCEPTED',
  deliveryMode: 'live',
  providerName: 'resend',
  providerFailureReason: null,
  providerRetryCount: 0,
  crmRecordRef: null,
  blockedReason: null,
  lastErrorCode: null,
  createdAt: ago(200),
  queuedAt: ago(200),
  sentAt: ago(199),
  acceptedAt: ago(198),
  deliveredAt: null,
  crmParsedAt: null,
  crmMatchedAt: null,
  crmRejectedAt: null,
  failedAt: null,
  deadAt: null,
  blockedAt: null,
  ...over,
});
const ev = (
  fromStatus: string | null,
  toStatus: string,
  source: string,
  min: number,
  reasonCode: string | null = null,
): DiagnosticEvent => ({
  fromStatus,
  toStatus,
  source,
  reasonCode,
  providerEventId: source === 'webhook' ? 'msg_fake_1' : null,
  createdAt: ago(min),
});
const BASE = [
  ev(null, 'QUEUED', 'system', 200),
  ev('QUEUED', 'SENT', 'system', 199),
  ev('SENT', 'ACCEPTED', 'system', 198),
];
const timeline = (
  d: DiagnosticDelivery,
  events: DiagnosticEvent[] = BASE,
  health: ChannelHealth = BOTH,
) => buildTimeline(d, events, { now: NOW, thresholdMs: TWO_H, health });
const step = (steps: ReturnType<typeof timeline>, key: string) =>
  steps.find((s) => s.key === key)!;

describe('delivery timeline', () => {
  it('always has the six steps in order', () => {
    expect(timeline(delivery()).map((s) => s.key)).toEqual([
      'created',
      'queued',
      'submitted',
      'provider_accepted',
      'provider_outcome',
      'crm_acknowledged',
    ]);
  });

  it('keeps provider acceptance, delivery and CRM confirmation as three separate facts', () => {
    const t = timeline(
      delivery({
        status: 'CRM_MATCHED',
        deliveredAt: ago(190),
        crmMatchedAt: ago(60),
        crmRecordRef: 'CRM-FAKE-1',
      }),
      [
        ...BASE,
        ev('ACCEPTED', 'DELIVERED', 'webhook', 190),
        ev('DELIVERED', 'CRM_MATCHED', 'staff', 60),
      ],
    );
    expect(step(t, 'provider_accepted')).toMatchObject({
      label: 'Accepted by mail provider',
      state: 'done',
      evidenceSource: 'system',
    });
    expect(step(t, 'provider_outcome')).toMatchObject({
      label: 'Delivered to recipient’s mail server',
      state: 'done',
      evidenceSource: 'webhook',
      at: ago(190),
    });
    expect(step(t, 'crm_acknowledged')).toMatchObject({
      label: 'Confirmed in CRM (manually confirmed by staff)',
      state: 'done',
      evidenceSource: 'staff',
    });
    expect(step(t, 'crm_acknowledged').evidence).toContain('CRM-FAKE-1');
  });

  it('never says "success" and never implies a later step from an earlier one', () => {
    const cases = [
      timeline(delivery()),
      timeline(delivery({ status: 'DELIVERED', deliveredAt: ago(100) }), [
        ...BASE,
        ev('ACCEPTED', 'DELIVERED', 'poll', 100),
      ]),
      timeline(
        delivery({
          status: 'FAILED',
          providerFailureReason: 'hard_bounce',
          failedAt: ago(5),
        }),
      ),
    ];
    expect(JSON.stringify(cases)).not.toMatch(/success/i);
    // Delivered is not CRM-confirmed.
    expect(step(cases[1], 'crm_acknowledged')).toMatchObject({
      state: 'not_reached',
      evidenceSource: null,
      at: null,
    });
    expect(step(cases[1], 'provider_outcome').evidenceSource).toBe('poll');
  });

  it('labels an old accepted delivery "Receipt unknown" and says why', () => {
    const none = step(timeline(delivery(), BASE, NONE), 'provider_outcome');
    expect(none).toMatchObject({
      label: 'Receipt unknown',
      state: 'unknown',
      at: null,
      evidenceSource: null,
    });
    expect(none.evidence).toMatch(/No delivery report can arrive/);
    const quiet = step(timeline(delivery(), BASE, BOTH), 'provider_outcome');
    expect(quiet.label).toBe('Receipt unknown');
    expect(quiet.evidence).toMatch(/has not reported/);
    // Still "accepted" — the accepted step is untouched and nothing is promoted.
    expect(
      step(timeline(delivery(), BASE, NONE), 'provider_accepted').state,
    ).toBe('done');
  });

  it('a recent accepted delivery is waiting, not unknown', () => {
    const t = timeline(delivery({ acceptedAt: ago(30) }));
    expect(step(t, 'provider_outcome')).toMatchObject({
      label: 'Delivered to recipient’s mail server',
      state: 'waiting',
    });
  });

  it('shows each typed provider failure with its evidence source', () => {
    const failed = (reason: string, source = 'webhook') =>
      step(
        timeline(
          delivery({
            status: 'FAILED',
            providerFailureReason: reason,
            failedAt: ago(5),
          }),
          [...BASE, ev('ACCEPTED', 'FAILED', source, 5, `provider_${reason}`)],
        ),
        'provider_outcome',
      );
    expect(failed('hard_bounce')).toMatchObject({
      label: 'Bounced',
      state: 'failed',
      evidenceSource: 'webhook',
      at: ago(5),
    });
    expect(failed('hard_bounce').evidence).toMatch(/needs review/);
    expect(failed('soft_bounce', 'poll')).toMatchObject({
      label: 'Bounced',
      evidenceSource: 'poll',
    });
    expect(failed('complaint').label).toBe('Reported as spam by the recipient');
    expect(failed('provider_failed').label).toBe('Failed at the mail provider');
  });

  it('says when the automatic re-sends ran out', () => {
    const t = timeline(
      delivery({
        status: 'DEAD',
        providerFailureReason: 'soft_bounce',
        providerRetryCount: 3,
        deadAt: ago(1),
      }),
      [
        ...BASE,
        ev('ACCEPTED', 'FAILED', 'webhook', 1),
        ev('FAILED', 'DEAD', 'system', 1),
      ],
    );
    expect(step(t, 'provider_outcome').evidence).toMatch(/re-sends ran out/);
  });

  it('a transport failure fails the submit step and reaches nothing after it', () => {
    const t = timeline(
      delivery({
        status: 'DEAD',
        sentAt: ago(199),
        acceptedAt: null,
        deadAt: ago(100),
        lastErrorCode: 'smtp_timeout',
      }),
      [
        ev(null, 'QUEUED', 'system', 200),
        ev('QUEUED', 'SENT', 'system', 199),
        ev('SENT', 'DEAD', 'system', 100),
      ],
    );
    expect(step(t, 'submitted')).toMatchObject({
      state: 'failed',
      at: ago(100),
    });
    expect(step(t, 'provider_accepted').state).toBe('not_reached');
    expect(step(t, 'provider_outcome').state).toBe('not_reached');
  });

  it('a blocked delivery stops at the queue step', () => {
    const t = timeline(
      delivery({
        status: 'BLOCKED',
        queuedAt: null,
        sentAt: null,
        acceptedAt: null,
        blockedAt: ago(200),
        blockedReason: 'route_not_verified',
      }),
      [ev(null, 'BLOCKED', 'system', 200)],
    );
    expect(step(t, 'queued')).toMatchObject({ state: 'failed' });
    expect(step(t, 'queued').evidence).toContain('route_not_verified');
    expect(step(t, 'submitted').state).toBe('not_reached');
  });

  it('a sandbox hand-off is never described as reaching a mail provider or a store', () => {
    const t = timeline(
      delivery({ deliveryMode: 'sandbox', providerName: 'sink' }),
    );
    expect(step(t, 'provider_accepted').label).toBe(
      'Accepted by test transport (not sent to the store)',
    );
    expect(step(t, 'provider_outcome')).toMatchObject({ state: 'not_reached' });
  });

  it('CRM states say they were recorded by a person', () => {
    const parsed = step(
      timeline(
        delivery({
          status: 'CRM_PARSED',
          deliveredAt: ago(100),
          crmParsedAt: ago(50),
        }),
        [
          ...BASE,
          ev('ACCEPTED', 'DELIVERED', 'webhook', 100),
          ev('DELIVERED', 'CRM_PARSED', 'staff', 50),
        ],
      ),
      'crm_acknowledged',
    );
    expect(parsed).toMatchObject({ state: 'done', evidenceSource: 'staff' });
    expect(parsed.label).toMatch(/recorded by staff/);
    const rejected = step(
      timeline(delivery({ status: 'CRM_REJECTED', crmRejectedAt: ago(10) })),
      'crm_acknowledged',
    );
    expect(rejected).toMatchObject({
      state: 'failed',
      evidenceSource: 'staff',
    });
    const none = step(timeline(delivery()), 'crm_acknowledged');
    expect(none.evidence).toMatch(/no automatic acknowledgement/);
  });
});

describe('receipt unknown', () => {
  it('applies only to live ACCEPTED deliveries older than the threshold', () => {
    expect(receiptUnknown(delivery(), NOW, TWO_H)).toBe(true);
    expect(receiptUnknown(delivery({ acceptedAt: ago(119) }), NOW, TWO_H)).toBe(
      false,
    );
    expect(
      receiptUnknown(delivery({ deliveryMode: 'sandbox' }), NOW, TWO_H),
    ).toBe(false);
    for (const status of [
      'DELIVERED',
      'FAILED',
      'QUEUED',
      'CRM_MATCHED',
    ] as const)
      expect(receiptUnknown(delivery({ status }), NOW, TWO_H)).toBe(false);
  });

  it('distinguishes "no channel can report" from "nothing reported yet"', () => {
    expect(receiptUnknownReason(NONE)).toBe('no_evidence_channel');
    expect(
      receiptUnknownReason({
        webhookSeen: false,
        apiKeyCanReadStatus: 'unknown',
      }),
    ).toBe('no_evidence_channel');
    expect(
      receiptUnknownReason({ webhookSeen: true, apiKeyCanReadStatus: 'no' }),
    ).toBe('no_provider_report');
    expect(
      receiptUnknownReason({ webhookSeen: false, apiKeyCanReadStatus: 'yes' }),
    ).toBe('no_provider_report');
  });

  it('uses the watchdog threshold, two hours by default', () => {
    expect(receiptUnknownThresholdMs({})).toBe(TWO_H);
    expect(
      receiptUnknownThresholdMs({ OPS_WATCHDOG_ACCEPTED_STALE_HOURS: '6' }),
    ).toBe(3 * TWO_H);
    expect(
      receiptUnknownThresholdMs({ OPS_WATCHDOG_ACCEPTED_STALE_HOURS: 'x' }),
    ).toBe(TWO_H);
  });
});

describe('delivery summary', () => {
  const row = (
    locationId: string,
    routeId: string,
    status: DiagnosticDelivery['status'],
    acceptedMin: number | null,
    deliveryMode = 'live',
  ) => ({
    locationId,
    routeId,
    status,
    deliveryMode,
    acceptedAt: acceptedMin === null ? null : ago(acceptedMin),
  });

  it('counts by state per store and route without merging states', () => {
    const s = summarize(
      [
        row('loc_n', 'r1', 'ACCEPTED', 300),
        row('loc_n', 'r1', 'ACCEPTED', 500),
        row('loc_n', 'r1', 'ACCEPTED', 10),
        row('loc_n', 'r1', 'DELIVERED', 400),
        row('loc_n', 'r2', 'FAILED', 50),
        row('loc_s', 'r3', 'CRM_MATCHED', 900),
        row('loc_s', 'r3', 'BLOCKED', null),
      ],
      [{ locationId: 'loc_n', routeId: 'r2' }],
      NOW,
      TWO_H,
    );
    expect(s.overall).toMatchObject({
      total: 7,
      byStatus: {
        ACCEPTED: 3,
        DELIVERED: 1,
        FAILED: 1,
        CRM_MATCHED: 1,
        BLOCKED: 1,
      },
      everAccepted: 6,
      bounced: 1,
      bounceRate: 0.167,
      receiptUnknown: 2,
      oldestReceiptUnknownAgeMinutes: 500,
    });
    expect(s.byLocation.loc_n).toMatchObject({
      total: 5,
      receiptUnknown: 2,
      oldestReceiptUnknownAgeMinutes: 500,
      bounced: 1,
      bounceRate: 0.2,
    });
    // The two rooftops never share a bucket.
    expect(s.byLocation.loc_s).toMatchObject({
      total: 2,
      byStatus: { CRM_MATCHED: 1, BLOCKED: 1 },
      receiptUnknown: 0,
      oldestReceiptUnknownAgeMinutes: null,
      bounced: 0,
      bounceRate: 0,
    });
    expect(s.byRoute.r2).toMatchObject({ total: 1, bounced: 1, bounceRate: 1 });
    expect(s.byRoute.r1.byStatus).toEqual({ ACCEPTED: 3, DELIVERED: 1 });
  });

  it('has no bounce rate when nothing was ever accepted', () => {
    const s = summarize([row('loc_n', 'r1', 'QUEUED', null)], [], NOW, TWO_H);
    expect(s.overall.bounceRate).toBeNull();
  });

  it('does not count sandbox hand-offs as receipt unknown', () => {
    const s = summarize(
      [row('loc_n', 'r1', 'ACCEPTED', 900, 'sandbox')],
      [],
      NOW,
      TWO_H,
    );
    expect(s.overall.receiptUnknown).toBe(0);
  });
});

// ───────────────────────────────────────── service: tenant scoping, masking, health

function service(
  over: {
    monitor?: unknown;
    lastEvent?: unknown;
    route?: unknown;
    delivery?: unknown;
  } = {},
) {
  const prisma = {
    leadDelivery: {
      findFirst: jest.fn().mockResolvedValue(over.delivery ?? null),
      findMany: jest.fn().mockResolvedValue([]),
    },
    leadDeliveryEvent: { findMany: jest.fn().mockResolvedValue([]) },
    leadDeliveryRoute: {
      findFirst: jest.fn().mockResolvedValue(over.route ?? null),
      findMany: jest.fn().mockResolvedValue(over.route ? [over.route] : []),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    location: {
      findMany: jest
        .fn()
        .mockResolvedValue([{ id: 'loc_n', name: 'North Store' }]),
    },
    providerWebhookEvent: {
      findFirst: jest.fn().mockResolvedValue(over.lastEvent ?? null),
      groupBy: jest.fn().mockResolvedValue([
        { outcome: 'applied', _count: { _all: 4 } },
        { outcome: 'unmatched', _count: { _all: 2 } },
        { outcome: 'pending', _count: { _all: 1 } },
      ]),
    },
    auditLog: { create: jest.fn().mockResolvedValue({}) },
    $transaction: jest.fn().mockResolvedValue([]),
  };
  const routes = {
    revealDestination: jest.fn().mockReturnValue('leads@store.example.com'),
  };
  const opsState = { get: jest.fn().mockResolvedValue(over.monitor ?? null) };
  const svc = new DeliveryDiagnosticsService(
    prisma as never,
    routes as never,
    opsState as never,
  );
  return { svc, prisma, routes, opsState };
}

const ROUTE = {
  id: 'route_a',
  tenantId: 'tenant_a',
  locationId: 'loc_n',
  department: 'sales',
  environment: 'production',
  enabled: true,
  verified: true,
  productionEnabled: true,
  destinationMasked: 'l***@s***.com',
  destinationFingerprint: 'fp_a',
  needsReview: true,
  needsReviewAt: ago(5),
  needsReviewReason: 'hard_bounce',
};
const STORED = {
  ...delivery(),
  tenantId: 'tenant_a',
  locationId: 'loc_n',
  leadId: 'lead_fake_1',
  department: 'sales',
  routeId: 'route_a',
  destinationMasked: 'l***@s***.com',
  destinationFingerprint: 'fp_a',
  attempts: 1,
  replayCount: 0,
  events: BASE.map((e, i) => ({ id: `ev_${i}`, ...e })),
};

describe('DeliveryDiagnosticsService', () => {
  it('confines the timeline query to the caller tenant and rooftop; anything else is a 404', async () => {
    const s = service();
    await expect(
      s.svc.timeline(
        { tenantId: 'tenant_b', locationId: 'loc_x' },
        'del_fake_1',
        'ADMIN',
        NOW,
      ),
    ).rejects.toMatchObject({ status: 404 });
    expect(s.prisma.leadDelivery.findFirst.mock.calls[0][0].where).toEqual({
      id: 'del_fake_1',
      tenantId: 'tenant_b',
      locationId: 'loc_x',
    });
  });

  it('confines every summary query to the tenant and rooftop', async () => {
    const s = service({ route: ROUTE });
    await s.svc.summary(
      { tenantId: 'tenant_a', locationId: 'loc_n' },
      'STAFF',
      30,
      NOW,
    );
    expect(s.prisma.leadDelivery.findMany.mock.calls[0][0].where).toMatchObject(
      {
        tenantId: 'tenant_a',
        locationId: 'loc_n',
      },
    );
    expect(
      s.prisma.leadDeliveryEvent.findMany.mock.calls[0][0].where,
    ).toMatchObject({
      tenantId: 'tenant_a',
      delivery: { tenantId: 'tenant_a', locationId: 'loc_n' },
    });
    expect(s.prisma.leadDeliveryRoute.findMany.mock.calls[0][0].where).toEqual({
      tenantId: 'tenant_a',
      locationId: 'loc_n',
    });
    expect(s.prisma.location.findMany.mock.calls[0][0].where).toEqual({
      tenantId: 'tenant_a',
      id: 'loc_n',
    });
  });

  it('masks the destination for staff and managers; shows it to ADMIN and above', async () => {
    for (const [role, shown, masked] of [
      ['STAFF', 'l***@store.example.com', true],
      ['MANAGER', 'l***@store.example.com', true],
      ['ADMIN', 'leads@store.example.com', false],
      ['SUPER_ADMIN', 'leads@store.example.com', false],
    ] as const) {
      const s = service({ route: ROUTE, delivery: STORED });
      const t = await s.svc.timeline(
        { tenantId: 'tenant_a', locationId: null },
        'del_fake_1',
        role,
        NOW,
      );
      expect(t.delivery).toMatchObject({
        destination: shown,
        destinationIsMasked: masked,
      });
      expect(JSON.stringify(t).includes('leads@store.example.com')).toBe(
        !masked,
      );
      expect(JSON.stringify(t)).not.toContain('fp_a');
      const sum = await s.svc.summary(
        { tenantId: 'tenant_a', locationId: null },
        role,
        30,
        NOW,
      );
      expect(sum.routes[0]).toMatchObject({
        destination: shown,
        destinationIsMasked: masked,
        needsReview: true,
        needsReviewReason: 'hard_bounce',
      });
    }
  });

  it('does not show the address of a route that was re-pointed after the delivery', async () => {
    const s = service({
      route: { ...ROUTE, destinationFingerprint: 'fp_other' },
      delivery: STORED,
    });
    const t = await s.svc.timeline(
      { tenantId: 'tenant_a', locationId: null },
      'del_fake_1',
      'ADMIN',
      NOW,
    );
    expect(t.delivery).toMatchObject({
      destination: 'l***@s***.com',
      destinationIsMasked: true,
    });
  });

  it('returns the timeline with the receipt-unknown label and reason', async () => {
    const s = service({ route: ROUTE, delivery: STORED });
    const t = await s.svc.timeline(
      { tenantId: 'tenant_a', locationId: null },
      'del_fake_1',
      'STAFF',
      NOW,
    );
    expect(t).toMatchObject({
      receiptUnknown: true,
      receiptUnknownReason: 'no_evidence_channel',
    });
    expect(t.steps.map((x) => x.label)).toContain('Receipt unknown');
    expect(t.delivery.status).toBe('ACCEPTED');
  });

  it('health reports presence and timestamps, never a value', async () => {
    const s = service({
      monitor: {
        value: { state: 'unauthorized', httpStatus: 401 },
        at: ago(20),
      },
      lastEvent: { receivedAt: ago(3), eventType: 'email.delivered' },
    });
    const secret = `whsec_${Buffer.from('fake-signing-key-aaaaaaaa').toString('base64')}`;
    const h = await s.svc.health(NOW, {
      RESEND_WEBHOOK_SECRET: `${secret},${secret}`,
      RESEND_API_KEY: 're_fake_not_a_real_key',
    });
    expect(h).toMatchObject({
      webhook: {
        secretConfigured: true,
        secretMalformed: false,
        signingKeys: 2,
        lastEventReceivedAt: ago(3),
        lastEventType: 'email.delivered',
        eventsLast24h: 7,
        unmatchedLast24h: 2,
        waitingLast24h: 1,
      },
      apiKey: {
        configured: true,
        canReadStatus: 'no',
        statusCheckedAt: ago(20),
      },
      noEvidenceChannel: false,
      receiptUnknownAfterMinutes: 120,
    });
    const text = JSON.stringify(h);
    expect(text).not.toContain('whsec_');
    expect(text).not.toContain('re_fake');
    expect(text).not.toContain(secret.slice(6));
  });

  it('health says so when nothing is configured and no channel can report', async () => {
    const s = service();
    const h = await s.svc.health(NOW, {});
    expect(h).toMatchObject({
      webhook: {
        secretConfigured: false,
        signingKeys: 0,
        lastEventReceivedAt: null,
      },
      apiKey: { configured: false, canReadStatus: 'unknown' },
      noEvidenceChannel: true,
    });
    expect(
      (await s.svc.health(NOW, { RESEND_WEBHOOK_SECRET: 'whsec_short' }))
        .webhook,
    ).toMatchObject({
      secretConfigured: false,
      secretMalformed: true,
    });
  });

  it('a stale "ok" from the status monitor is reported as unknown, not yes', async () => {
    const s = service({
      monitor: { value: { state: 'ok' }, at: ago(60 * 30) },
    });
    expect((await s.svc.channelHealth(NOW)).apiKeyCanReadStatus).toBe(
      'unknown',
    );
    const f = service({ monitor: { value: { state: 'ok' }, at: ago(10) } });
    expect((await f.svc.channelHealth(NOW)).apiKeyCanReadStatus).toBe('yes');
  });

  it('clearing a review flag is tenant-scoped and audited', async () => {
    const s = service();
    await expect(
      s.svc.clearRouteReview(
        { tenantId: 'tenant_b', locationId: null },
        'route_a',
        'user_fake_1',
      ),
    ).rejects.toMatchObject({ status: 404 });
    expect(s.prisma.$transaction).not.toHaveBeenCalled();
    const ok = service({ route: ROUTE });
    await ok.svc.clearRouteReview(
      { tenantId: 'tenant_a', locationId: null },
      'route_a',
      'user_fake_1',
    );
    expect(
      ok.prisma.leadDeliveryRoute.findFirst.mock.calls[0][0].where,
    ).toEqual({
      id: 'route_a',
      tenantId: 'tenant_a',
    });
    expect(
      ok.prisma.leadDeliveryRoute.updateMany.mock.calls[0][0],
    ).toMatchObject({
      where: { id: 'route_a', tenantId: 'tenant_a' },
      data: { needsReview: false },
    });
    expect(ok.prisma.auditLog.create.mock.calls[0][0].data).toMatchObject({
      tenantId: 'tenant_a',
      userId: 'user_fake_1',
      action: 'lead_delivery_route.review_cleared',
      resourceId: 'route_a',
    });
  });
});

describe('DeliveryDiagnosticsController scoping', () => {
  const user = (over: Record<string, unknown>) =>
    ({
      sub: 'user_fake_1',
      role: 'STAFF',
      tenantId: 'tenant_a',
      locationId: null,
      ...over,
    }) as never;
  const make = () => {
    const diagnostics = {
      health: jest.fn(),
      summary: jest.fn(),
      timeline: jest.fn(),
      clearRouteReview: jest.fn(),
    };
    return {
      c: new DeliveryDiagnosticsController(diagnostics as never),
      diagnostics,
    };
  };

  it('takes the tenant from the token; a non-super-admin cannot pick another tenant', () => {
    const { c, diagnostics } = make();
    try {
      c.timeline(user({}), 'del_fake_1', 'tenant_b');
    } catch {
      /* refusing outright is also acceptable */
    }
    for (const call of diagnostics.timeline.mock.calls)
      expect(call[0].tenantId).toBe('tenant_a');
    c.summary(user({}), undefined, undefined, undefined);
    expect(diagnostics.summary.mock.calls[0][0]).toMatchObject({
      tenantId: 'tenant_a',
    });
    expect(diagnostics.summary.mock.calls[0][1]).toBe('STAFF');
  });

  it('confines location-bound staff to their rooftop', () => {
    const { c, diagnostics } = make();
    try {
      c.summary(user({ locationId: 'loc_n' }), undefined, 'loc_s', undefined);
    } catch {
      /* refusing outright is also acceptable */
    }
    for (const call of diagnostics.summary.mock.calls)
      expect(call[0].locationId).toBe('loc_n');
    c.summary(user({ locationId: 'loc_n' }), undefined, undefined, undefined);
    expect(diagnostics.summary.mock.calls.at(-1)![0].locationId).toBe('loc_n');
  });

  it('rejects a caller that is not staff', () => {
    const { c, diagnostics } = make();
    expect(() => c.health(user({ role: 'widget' }))).toThrow();
    expect(() => c.timeline(user({ role: 'widget' }), 'del_fake_1')).toThrow();
    expect(diagnostics.health).not.toHaveBeenCalled();
    expect(diagnostics.timeline).not.toHaveBeenCalled();
  });
});
