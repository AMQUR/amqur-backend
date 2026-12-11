import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { MemoryTable } from '../../test/helpers/memory-db';
import { OpsAlertDestinationService } from './ops-alert-destination.service';
import {
  DELIVERY_SWEEP_CONCURRENCY,
  DELIVERY_SWEEP_LIMIT,
  OpsIncidentService,
} from './ops-incident.service';
import { OpsAlertsController } from './ops-alerts.controller';
import { ROLES_KEY } from '../common/decorators/roles.decorator';
import {
  AlertViewer,
  incidentDedupeKey,
  IncidentInput,
  nextDeliveryAttemptAt,
  sanitizeDetails,
  WATCHDOG_HEALTH_KEY,
} from './ops-alert.types';

const NOW = new Date('2026-12-10T12:00:00Z');
const later = (min: number) => new Date(NOW.getTime() + min * 60_000);
const HOUR = 60 * 60_000;

const superAdmin: AlertViewer = {
  sub: 'u-root',
  role: 'SUPER_ADMIN',
  tenantId: 't0',
};
const adminA: AlertViewer = { sub: 'u-a', role: 'ADMIN', tenantId: 'tA' };
const managerA: AlertViewer = { sub: 'u-ma', role: 'MANAGER', tenantId: 'tA' };
const staffA1: AlertViewer = {
  sub: 'u-sa',
  role: 'STAFF',
  tenantId: 'tA',
  locationId: 'lA1',
};
const adminB: AlertViewer = { sub: 'u-b', role: 'ADMIN', tenantId: 'tB' };

function setup(env: Record<string, string> = {}) {
  const prisma = {
    opsAlert: new MemoryTable(
      'alert',
      () => ({
        status: 'OPEN',
        occurrenceCount: 1,
        autoRecovered: false,
        subject: '',
        source: 'watchdog',
        locationId: null,
        acknowledgedBy: null,
        acknowledgedAt: null,
        resolvedAt: null,
        resolvedBy: null,
        resolutionNote: null,
      }),
      [['dedupeKey']],
    ),
    opsAlertDelivery: new MemoryTable('delivery', () => ({
      status: 'PENDING',
      attemptCount: 0,
      kind: 'ALERT',
      nextAttemptAt: null,
      lastErrorClass: null,
    })),
    opsAlertDestination: new MemoryTable('dest', () => ({
      enabled: true,
      verified: false,
      minSeverity: 'WARN',
      lastTestAt: null,
      lastTestOk: null,
      lastTestErrorClass: null,
    })),
    opsAlertUserState: new MemoryTable('read', undefined, [['userId']]),
    auditLog: new MemoryTable('audit'),
    tenant: {
      findUnique: jest.fn(async ({ where }: { where: { id: string } }) => ({
        slug: `slug-${where.id}`,
      })),
    },
  };
  // deliverDue() joins the alert; the fake table has no relations.
  const rawFindMany = prisma.opsAlertDelivery.findMany;
  prisma.opsAlertDelivery.findMany = jest.fn(async (args: any) => {
    const rows = await rawFindMany(args);
    return args?.include?.alert
      ? rows.map((r: any) => ({
          ...r,
          alert: prisma.opsAlert.rows.find((a) => a.id === r.alertId),
        }))
      : rows;
  }) as never;
  const vault = {
    isReady: jest.fn().mockReturnValue(true),
    encrypt: jest.fn((s: string) => ({
      ciphertext: `enc:${s}`,
      iv: 'i',
      authTag: 't',
    })),
    decrypt: jest.fn((p: { ciphertext: string }) => p.ciphertext.slice(4)),
  };
  const config = { get: jest.fn((k: string) => env[k]) };
  const stateRows = new Map<
    string,
    { value: Record<string, unknown>; at: Date }
  >();
  const state = {
    get: jest.fn(async (k: string) => stateRows.get(k) ?? null),
    set: jest.fn(
      async (k: string, value: Record<string, unknown>, at: Date) => {
        stateRows.set(k, { value, at });
      },
    ),
  };
  const destinations = new OpsAlertDestinationService(
    prisma as never,
    vault as never,
    config as never,
  );
  const post = jest.fn(async () => ({ ok: true as const, status: 200 }));
  destinations.post = post as never;
  // DNS is not available in unit tests: structural URL checks still run for real.
  (destinations as any).validateUrl = async (raw: string) => {
    const { parseWebhookUrl } = jest.requireActual(
      '../common/security/safe-webhook',
    );
    const p = parseWebhookUrl(raw);
    if (!p.ok) throw new BadRequestException('bad url');
    return p.url;
  };
  const incidents = new OpsIncidentService(
    prisma as never,
    destinations,
    state as never,
    config as never,
  );
  jest
    .spyOn((incidents as any).logger, 'warn')
    .mockImplementation(() => undefined);
  return { prisma, vault, state, destinations, incidents, post };
}

const cond = (over: Partial<IncidentInput> = {}): IncidentInput => ({
  code: 'escalation.unnotified',
  severity: 'CRITICAL',
  source: 'watchdog',
  tenantId: 'tA',
  subject: null,
  summary:
    'Customer handoffs are open and no one has been notified about them.',
  details: { count: 25, oldestAgeMinutes: 3000 },
  ...over,
});

const check = (codes: string[], ok = true) => ({
  name: codes[0],
  ok,
  durationMs: 3,
  conditions: 0,
  codes,
});

describe('ops alert helpers', () => {
  it('dedupes on code + scope + subject', () => {
    expect(incidentDedupeKey({ code: 'x', tenantId: null })).toBe(
      'x|platform|',
    );
    expect(
      incidentDedupeKey({ code: 'x', tenantId: 't1', subject: 'feed/a' }),
    ).toBe('x|t:t1|feed/a');
    expect(
      incidentDedupeKey({ code: 'x', tenantId: 't1', locationId: 'l1' }),
    ).toBe('x|t:t1/l:l1|');
  });

  it('backs off 1, 5, 15, 60 minutes and stops after five attempts', () => {
    const mins = [1, 2, 3, 4].map(
      (n) =>
        (nextDeliveryAttemptAt(n, NOW)!.getTime() - NOW.getTime()) / 60_000,
    );
    expect(mins).toEqual([1, 5, 15, 60]);
    expect(nextDeliveryAttemptAt(5, NOW)).toBeNull();
  });

  it('strips contact-shaped keys and values from alert details', () => {
    expect(
      sanitizeDetails({
        count: 3,
        deliveryIds: 'cm1,cm2',
        customerName: 'someone',
        email: 'x',
        note: 'reach me at person@example.test',
        callback: '(555) 010-0199',
        nested: { a: 1 },
        ok: true,
      }),
    ).toEqual({ count: 3, deliveryIds: 'cm1,cm2', ok: true });
  });
});

describe('OpsIncidentService incidents', () => {
  it('opens one incident and records an in-app delivery with no external destination at all', async () => {
    const s = setup();
    const r = await s.incidents.upsert(cond(), NOW);
    expect(r).toMatchObject({ created: true, notified: true });
    expect(s.prisma.opsAlert.rows).toHaveLength(1);
    expect(s.prisma.opsAlertDelivery.rows).toEqual([
      expect.objectContaining({
        destinationType: 'IN_APP',
        status: 'DELIVERED',
        kind: 'ALERT',
        attemptCount: 1,
      }),
    ]);
    expect(s.post).not.toHaveBeenCalled();
  });

  it('counts a repeat as another occurrence of the same incident, not a new one', async () => {
    const s = setup();
    await s.incidents.upsert(cond(), NOW);
    const again = await s.incidents.upsert(
      cond({ details: { count: 26 } }),
      later(5),
    );
    expect(again).toMatchObject({ created: false, notified: false });
    expect(s.prisma.opsAlert.rows).toHaveLength(1);
    expect(s.prisma.opsAlert.rows[0]).toMatchObject({
      occurrenceCount: 2,
      firstSeenAt: NOW,
      lastSeenAt: later(5),
      details: { count: 26 },
    });
    expect(s.prisma.opsAlertDelivery.rows).toHaveLength(1);
  });

  it('keeps tenants, subjects and platform scope apart', async () => {
    const s = setup();
    await s.incidents.upsert(cond(), NOW);
    await s.incidents.upsert(cond({ tenantId: 'tB' }), NOW);
    await s.incidents.upsert(cond({ subject: 'feed/a' }), NOW);
    await s.incidents.upsert(
      cond({ code: 'worker.heartbeat_stale', tenantId: null }),
      NOW,
    );
    expect(s.prisma.opsAlert.rows).toHaveLength(4);
  });

  it('auto-resolves when the condition is gone and records a recovery notification', async () => {
    const s = setup();
    await s.incidents.syncWatchdog(
      [cond()],
      [check(['escalation.unnotified'])],
      NOW,
    );
    const r = await s.incidents.syncWatchdog(
      [],
      [check(['escalation.unnotified'])],
      later(10),
    );
    expect(r.recovered).toBe(1);
    expect(s.prisma.opsAlert.rows[0]).toMatchObject({
      status: 'RESOLVED',
      autoRecovered: true,
      resolvedAt: later(10),
      dedupeKey: null,
    });
    expect(
      s.prisma.opsAlertDelivery.rows.map(
        (d) => `${d.destinationType}:${d.kind}`,
      ),
    ).toEqual(['IN_APP:ALERT', 'IN_APP:RECOVERY']);
  });

  it('does NOT resolve an incident whose check failed this tick', async () => {
    const s = setup();
    await s.incidents.syncWatchdog(
      [cond()],
      [check(['escalation.unnotified'])],
      NOW,
    );
    const r = await s.incidents.syncWatchdog(
      [],
      [check(['escalation.unnotified'], false), check(['outbox.dead'])],
      later(10),
    );
    expect(r.recovered).toBe(0);
    expect(s.prisma.opsAlert.rows[0].status).toBe('OPEN');
  });

  it('never auto-resolves a handoff incident from the watchdog sweep', async () => {
    const s = setup();
    await s.incidents.upsert(
      cond({ code: 'escalation.open', source: 'escalation', subject: 'esc1' }),
      NOW,
    );
    await s.incidents.syncWatchdog([], [check(['escalation.open'])], later(10));
    expect(s.prisma.opsAlert.rows[0].status).toBe('OPEN');
  });

  it('opens a new incident when a resolved condition comes back', async () => {
    const s = setup();
    const checks = [check(['escalation.unnotified'])];
    await s.incidents.syncWatchdog([cond()], checks, NOW);
    await s.incidents.syncWatchdog([], checks, later(10));
    await s.incidents.syncWatchdog([cond()], checks, later(20));
    expect(s.prisma.opsAlert.rows.map((a) => a.status)).toEqual([
      'RESOLVED',
      'OPEN',
    ]);
  });

  it('re-alerts an OPEN incident after the window but leaves an acknowledged one quiet', async () => {
    const s = setup();
    const { alert } = await s.incidents.upsert(cond(), NOW);
    expect((await s.incidents.upsert(cond(), later(30), HOUR)).notified).toBe(
      false,
    );
    expect((await s.incidents.upsert(cond(), later(61), HOUR)).notified).toBe(
      true,
    );
    await s.incidents.acknowledge(adminA, alert.id, later(62));
    expect((await s.incidents.upsert(cond(), later(200), HOUR)).notified).toBe(
      false,
    );
  });

  it('notifies again when severity rises', async () => {
    const s = setup();
    await s.incidents.upsert(cond({ severity: 'WARN' }), NOW);
    const r = await s.incidents.upsert(
      cond({ severity: 'CRITICAL' }),
      later(1),
    );
    expect(r.notified).toBe(true);
    expect(r.alert.severity).toBe('CRITICAL');
  });

  it('stores per-check watchdog health and reads it back', async () => {
    const s = setup();
    await s.incidents.recordWatchdogHealth(
      [
        { ...check(['outbox.dead']), name: 'outbox_dead', durationMs: 12 },
        { ...check(['llm.circuit_open'], false), name: 'llm' },
      ],
      NOW,
    );
    expect(s.state.set.mock.calls[0][0]).toBe(WATCHDOG_HEALTH_KEY);
    const h = await s.incidents.watchdogHealth(later(2));
    expect(h.lastTickAgeSeconds).toBe(120);
    expect(h.checks).toEqual([
      { name: 'llm', ok: false, durationMs: 3, conditions: 0 },
      { name: 'outbox_dead', ok: true, durationMs: 12, conditions: 0 },
    ]);
  });

  it('records the legacy env webhook attempt as a delivery row', async () => {
    const s = setup();
    const { alert } = await s.incidents.upsert(cond(), NOW);
    await s.incidents.recordEnvDelivery(alert.id, { delivered: true }, NOW);
    await s.incidents.recordEnvDelivery(
      alert.id,
      { delivered: false, reason: 'delivery_failed' },
      NOW,
    );
    expect(
      s.prisma.opsAlertDelivery.rows
        .filter((d) => d.destinationType === 'ENV_WEBHOOK')
        .map((d) => [d.status, d.lastErrorClass]),
    ).toEqual([
      ['DELIVERED', null],
      ['FAILED', 'delivery_failed'],
    ]);
  });
});

describe('OpsIncidentService tenant isolation and roles', () => {
  async function seeded() {
    const s = setup();
    await s.incidents.upsert(cond({ tenantId: 'tA' }), NOW);
    await s.incidents.upsert(cond({ tenantId: 'tB' }), NOW);
    await s.incidents.upsert(
      cond({ code: 'worker.heartbeat_stale', tenantId: null }),
      NOW,
    );
    await s.incidents.upsert(
      cond({
        code: 'escalation.open',
        source: 'escalation',
        tenantId: 'tA',
        locationId: 'lA1',
        subject: 'e1',
      }),
      NOW,
    );
    await s.incidents.upsert(
      cond({
        code: 'escalation.open',
        source: 'escalation',
        tenantId: 'tA',
        locationId: 'lA2',
        subject: 'e2',
      }),
      NOW,
    );
    return s;
  }
  const scopes = (r: {
    alerts: Array<{ tenantId: string | null; locationId: string | null }>;
  }) =>
    r.alerts
      .map((a) => `${a.tenantId ?? 'platform'}/${a.locationId ?? '-'}`)
      .sort();

  it('a tenant admin sees only their tenant and never platform incidents', async () => {
    const s = await seeded();
    expect(scopes(await s.incidents.list(adminA))).toEqual([
      'tA/-',
      'tA/lA1',
      'tA/lA2',
    ]);
    expect(scopes(await s.incidents.list(adminB))).toEqual(['tB/-']);
  });

  it('store-bound staff see only their own store', async () => {
    const s = await seeded();
    expect(scopes(await s.incidents.list(staffA1))).toEqual(['tA/lA1']);
  });

  it('a store-bound manager is confined to their store; an unbound one is refused', async () => {
    const s = await seeded();
    const bound: AlertViewer = { ...managerA, locationId: 'lA2' };
    expect(scopes(await s.incidents.list(bound))).toEqual(['tA/lA2']);
    expect(await s.incidents.unreadCount(bound)).toMatchObject({
      unread: 1,
      active: 1,
    });
    const otherStore = s.prisma.opsAlert.rows.find(
      (a) => a.locationId === 'lA1',
    )!;
    const tenantWide = s.prisma.opsAlert.rows.find(
      (a) => a.tenantId === 'tA' && !a.locationId,
    )!;
    for (const id of [otherStore.id, tenantWide.id]) {
      await expect(s.incidents.get(bound, id)).rejects.toThrow(
        'Alert not found',
      );
      await expect(s.incidents.acknowledge(bound, id)).rejects.toThrow(
        'Alert not found',
      );
      await expect(s.incidents.resolve(bound, id, 'not mine')).rejects.toThrow(
        'Alert not found',
      );
    }
    await expect(s.incidents.list(managerA)).rejects.toThrow(
      'Location binding required',
    );
    // ADMIN stays tenant-wide even when the token carries a store.
    expect(
      scopes(await s.incidents.list({ ...adminA, locationId: 'lA2' })),
    ).toHaveLength(3);
  });

  it('watchdog health is platform-admin only', () => {
    expect(
      Reflect.getMetadata(
        ROLES_KEY,
        OpsAlertsController.prototype.watchdogHealth,
      ),
    ).toEqual(['SUPER_ADMIN']);
    expect(
      Reflect.getMetadata(
        ROLES_KEY,
        OpsAlertsController.prototype.verifyDestination,
      ),
    ).toEqual(['SUPER_ADMIN']);
  });

  it('a platform admin sees everything, or one tenant on request', async () => {
    const s = await seeded();
    expect((await s.incidents.list(superAdmin)).alerts).toHaveLength(5);
    expect(
      scopes(await s.incidents.list(superAdmin, { tenantId: 'tB' })),
    ).toEqual(['tB/-']);
  });

  it('refuses a cross-tenant filter and hides other tenants on direct access', async () => {
    const s = await seeded();
    await expect(
      s.incidents.list(adminA, { tenantId: 'tB' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    const foreign = s.prisma.opsAlert.rows.find((a) => a.tenantId === 'tB')!;
    await expect(s.incidents.get(adminA, foreign.id)).rejects.toThrow(
      'Alert not found',
    );
    await expect(s.incidents.acknowledge(adminA, foreign.id)).rejects.toThrow(
      'Alert not found',
    );
    await expect(
      s.incidents.resolve(adminA, foreign.id, 'not mine'),
    ).rejects.toThrow('Alert not found');
    const platform = s.prisma.opsAlert.rows.find((a) => a.tenantId === null)!;
    await expect(s.incidents.get(adminA, platform.id)).rejects.toThrow(
      'Alert not found',
    );
  });

  it('rejects widget tokens', async () => {
    const s = await seeded();
    await expect(
      s.incidents.list({ sub: 'w', role: 'widget', tenantId: 'tA' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('counts unread per user and clears on mark-read; a recovery is unread again', async () => {
    const s = await seeded();
    expect(await s.incidents.unreadCount(adminA)).toMatchObject({
      unread: 3,
      active: 3,
    });
    expect(await s.incidents.unreadCount(adminB)).toMatchObject({ unread: 1 });
    await s.incidents.markRead(adminA, later(1));
    expect((await s.incidents.unreadCount(adminA)).unread).toBe(0);
    expect((await s.incidents.unreadCount(staffA1)).unread).toBe(1);
    await s.incidents.recover(
      incidentDedupeKey(cond({ tenantId: 'tA' })),
      later(5),
    );
    expect(await s.incidents.unreadCount(adminA)).toMatchObject({
      unread: 1,
      active: 2,
    });
  });

  it('acknowledge and resolve are manager actions, audited, and resolve needs a note', async () => {
    const s = await seeded();
    const mine = s.prisma.opsAlert.rows.find((a) => a.locationId === 'lA2')!;
    const bound = { ...managerA, locationId: 'lA2' };
    const tenantWide = s.prisma.opsAlert.rows.find(
      (a) => a.tenantId === 'tA' && !a.locationId,
    )!;
    await expect(
      s.incidents.acknowledge(staffA1, mine.id),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(s.incidents.acknowledge(managerA, mine.id)).rejects.toThrow(
      'Location binding required',
    );
    await expect(s.incidents.acknowledge(bound, tenantWide.id)).rejects.toThrow(
      'Alert not found',
    );
    await s.incidents.acknowledge(bound, mine.id, later(1));
    await expect(
      s.incidents.resolve(bound, mine.id, ' '),
    ).rejects.toBeInstanceOf(BadRequestException);
    const done = await s.incidents.resolve(
      bound,
      mine.id,
      'Recipients configured',
      later(2),
    );
    expect(done).toMatchObject({
      status: 'RESOLVED',
      resolvedBy: 'u-ma',
      resolutionNote: 'Recipients configured',
      autoRecovered: false,
      acknowledgedBy: 'u-ma',
    });
    expect(s.prisma.auditLog.rows.map((a) => a.action)).toEqual([
      'ops_alert.acknowledge',
      'ops_alert.resolve',
    ]);
    expect(s.prisma.auditLog.rows.every((a) => a.tenantId === 'tA')).toBe(true);
  });
});

describe('OpsAlertDestinationService', () => {
  const URL_OK = 'https://hooks.example.com/services/T000/B000/secret-token';

  it('stores the URL encrypted, shows only the host, and returns the signing secret once', async () => {
    const s = setup();
    const created = await s.destinations.create(adminA, {
      label: 'Ops',
      url: URL_OK,
    });
    expect(created.signingSecret).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(created.destination)).not.toContain('secret-token');
    expect(created.destination).toMatchObject({
      urlHost: 'hooks.example.com',
      scope: 'tenant',
      tenantId: 'tA',
      verified: false,
    });
    const listed = await s.destinations.list(adminA);
    expect(JSON.stringify(listed)).not.toContain('secret-token');
    expect(JSON.stringify(listed)).not.toContain(created.signingSecret);
    expect(listed.envWebhook).toBeNull();
    expect(s.prisma.auditLog.rows[0]).toMatchObject({
      action: 'ops_alert_destination.create',
      tenantId: 'tA',
    });
    expect(JSON.stringify(s.prisma.auditLog.rows)).not.toContain(
      'secret-token',
    );
  });

  it.each([
    'http://hooks.example.com/x',
    'https://localhost/x',
    'https://10.0.0.8/x',
  ])('refuses %s', async (url) => {
    const s = setup();
    await expect(
      s.destinations.create(adminA, { label: 'Ops', url }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(s.prisma.opsAlertDestination.rows).toHaveLength(0);
  });

  it('fails closed when secret storage is not configured', async () => {
    const s = setup();
    s.vault.isReady.mockReturnValue(false);
    await expect(
      s.destinations.create(adminA, { label: 'Ops', url: URL_OK }),
    ).rejects.toThrow('Secret storage is not configured');
  });

  it('an admin cannot create for, see, test or change another tenant’s destination', async () => {
    const s = setup();
    const { destination } = await s.destinations.create(adminA, {
      label: 'A',
      url: URL_OK,
    });
    await expect(
      s.destinations.create(adminB, {
        label: 'x',
        url: URL_OK,
        tenantId: 'tA',
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect((await s.destinations.list(adminB)).destinations).toEqual([]);
    await expect(
      s.destinations.sendTest(adminB, destination.id),
    ).rejects.toThrow('Destination not found');
    await expect(
      s.destinations.update(adminB, destination.id, { enabled: false }),
    ).rejects.toThrow('Destination not found');
    await expect(s.destinations.list(managerA)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('is verified only by a platform admin after a recent successful signed test ping', async () => {
    const s = setup();
    const { destination, signingSecret } = await s.destinations.create(adminA, {
      label: 'Ops',
      url: URL_OK,
    });
    await expect(
      s.destinations.verify(adminA, destination.id),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      s.destinations.verify(superAdmin, destination.id, NOW),
    ).rejects.toThrow('Send a successful test ping first');

    s.post.mockResolvedValueOnce({
      ok: false,
      errorClass: 'http_500',
      retryable: true,
    } as never);
    expect(
      await s.destinations.sendTest(adminA, destination.id, NOW),
    ).toMatchObject({
      ok: false,
      errorClass: 'http_500',
    });
    await expect(
      s.destinations.verify(superAdmin, destination.id, NOW),
    ).rejects.toThrow('Send a successful test ping first');

    expect(
      await s.destinations.sendTest(adminA, destination.id, NOW),
    ).toMatchObject({ ok: true });
    const [url, body, headers] = s.post.mock.calls[1] as unknown as [
      string,
      string,
      Record<string, string>,
    ];
    expect(url).toBe(URL_OK);
    expect(JSON.parse(body)).toMatchObject({
      event: 'test',
      source: 'amqur-ops',
    });
    expect(headers['x-amqur-signature']).toMatch(/^v1=[0-9a-f]{64}$/);
    expect(body).not.toContain(signingSecret);

    await expect(
      s.destinations.verify(superAdmin, destination.id, later(25 * 60)),
    ).rejects.toThrow('Send a successful test ping first');
    expect(
      await s.destinations.verify(superAdmin, destination.id, later(5)),
    ).toMatchObject({
      verified: true,
    });
  });

  it('changing the URL drops verification', async () => {
    const s = setup();
    const { destination } = await s.destinations.create(adminA, {
      label: 'Ops',
      url: URL_OK,
    });
    await s.destinations.sendTest(adminA, destination.id, NOW);
    await s.destinations.verify(superAdmin, destination.id, NOW);
    const changed = await s.destinations.update(adminA, destination.id, {
      url: 'https://other.example.com/hook',
    });
    expect(changed).toMatchObject({
      verified: false,
      lastTestOk: null,
      urlHost: 'other.example.com',
    });
  });

  async function verifiedDest(
    s: ReturnType<typeof setup>,
    who: AlertViewer,
    opts: { minSeverity?: string } = {},
  ) {
    const { destination } = await s.destinations.create(who, {
      label: 'd',
      url: URL_OK,
      ...opts,
    });
    await s.destinations.sendTest(who, destination.id, NOW);
    await s.destinations.verify(superAdmin, destination.id, NOW);
    s.post.mockClear();
    return destination;
  }

  it('sends alerts only to enabled, verified destinations of the right tenant and severity', async () => {
    const s = setup();
    await s.destinations.create(adminA, { label: 'unverified', url: URL_OK });
    const a = await verifiedDest(s, adminA);
    await verifiedDest(s, adminB);
    await verifiedDest(s, adminA, { minSeverity: 'CRITICAL' });
    const platform = await verifiedDest(s, superAdmin);

    await s.incidents.upsert(cond({ tenantId: 'tA', severity: 'WARN' }), NOW);
    // Opening the incident only queues the posts; nothing has left the process yet.
    expect(s.post).not.toHaveBeenCalled();
    expect(await s.incidents.deliverDue(NOW)).toBe(2);
    const sent = s.prisma.opsAlertDelivery.rows.filter(
      (d) => d.destinationType === 'WEBHOOK',
    );
    expect(sent.map((d) => d.destinationId).sort()).toEqual(
      [a.id, platform.id].sort(),
    );
    expect(
      sent.every((d) => d.status === 'DELIVERED' && d.attemptCount === 1),
    ).toBe(true);
    const payload = JSON.parse(
      (s.post.mock.calls[0] as unknown as [string, string])[1],
    );
    expect(payload).toMatchObject({
      event: 'alert',
      code: 'escalation.unnotified',
      tenant: 'slug-tA',
      details: { count: 25 },
    });
  });

  it('a tenant destination never receives platform or other-tenant alerts', async () => {
    const s = setup();
    const a = await verifiedDest(s, adminA);
    await s.incidents.upsert(cond({ tenantId: 'tB' }), NOW);
    await s.incidents.upsert(
      cond({ code: 'worker.heartbeat_stale', tenantId: null }),
      NOW,
    );
    await s.incidents.deliverDue(NOW);
    expect(
      s.prisma.opsAlertDelivery.rows.filter((d) => d.destinationId === a.id),
    ).toEqual([]);
    expect(s.post).not.toHaveBeenCalled();
  });

  it('records every failed attempt, retries with back-off and stops at the cap', async () => {
    const s = setup();
    await verifiedDest(s, adminA);
    s.post.mockResolvedValue({
      ok: false,
      errorClass: 'http_503',
      retryable: true,
    } as never);
    await s.incidents.upsert(cond(), NOW);
    await s.incidents.deliverDue(NOW);
    const row = () =>
      s.prisma.opsAlertDelivery.rows.find(
        (d) => d.destinationType === 'WEBHOOK',
      )!;
    expect(row()).toMatchObject({
      status: 'FAILED',
      attemptCount: 1,
      lastErrorClass: 'http_503',
      nextAttemptAt: later(1),
    });
    expect(await s.incidents.deliverDue(NOW)).toBe(0);
    let t = NOW;
    for (let i = 0; i < 6; i++) {
      t = new Date(t.getTime() + 2 * HOUR);
      await s.incidents.deliverDue(t);
    }
    expect(row()).toMatchObject({
      status: 'FAILED',
      attemptCount: 5,
      nextAttemptAt: null,
    });
    expect(s.post).toHaveBeenCalledTimes(5);
  });

  it('does not retry a permanent failure, and a later success is recorded', async () => {
    const s = setup();
    await verifiedDest(s, adminA);
    s.post.mockResolvedValueOnce({
      ok: false,
      errorClass: 'blocked_address',
      retryable: false,
    } as never);
    await s.incidents.upsert(cond(), NOW);
    await s.incidents.deliverDue(NOW);
    expect(await s.incidents.deliverDue(later(600))).toBe(0);

    s.post.mockResolvedValueOnce({
      ok: false,
      errorClass: 'timeout',
      retryable: true,
    } as never);
    await s.incidents.upsert(cond({ tenantId: 'tA', subject: 'second' }), NOW);
    await s.incidents.deliverDue(NOW);
    s.post.mockResolvedValue({ ok: true, status: 200 } as never);
    expect(await s.incidents.deliverDue(later(2))).toBe(1);
    expect(
      s.prisma.opsAlertDelivery.rows
        .filter((d) => d.destinationType === 'WEBHOOK')
        .map((d) => [d.status, d.attemptCount]),
    ).toEqual([
      ['FAILED', 1],
      ['DELIVERED', 2],
    ]);
  });

  it('never posts while storing an incident, and bounds each sweep in rows and concurrency', async () => {
    const s = setup();
    await verifiedDest(s, adminA);
    let inFlight = 0;
    let peak = 0;
    s.post.mockImplementation((async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 2));
      inFlight--;
      return { ok: true, status: 200 };
    }) as never);
    for (let i = 0; i < DELIVERY_SWEEP_LIMIT + 7; i++)
      await s.incidents.upsert(cond({ subject: `s${i}` }), NOW);
    expect(s.post).not.toHaveBeenCalled();
    expect(await s.incidents.deliverDue(NOW)).toBe(DELIVERY_SWEEP_LIMIT);
    expect(peak).toBeLessThanOrEqual(DELIVERY_SWEEP_CONCURRENCY);
    expect(peak).toBeGreaterThan(1);
    // The rest waits for the next sweep instead of stretching this one.
    expect(await s.incidents.deliverDue(NOW)).toBe(7);
  });

  it('stops starting new posts once the sweep budget is spent', async () => {
    const s = setup();
    await verifiedDest(s, adminA);
    for (let i = 0; i < 12; i++)
      await s.incidents.upsert(cond({ subject: `s${i}` }), NOW);
    s.post.mockImplementation((async () => {
      await new Promise((r) => setTimeout(r, 15));
      return { ok: true, status: 200 };
    }) as never);
    expect(await s.incidents.deliverDue(NOW, 10)).toBe(
      DELIVERY_SWEEP_CONCURRENCY,
    );
    expect(
      s.prisma.opsAlertDelivery.rows.filter((d) => d.status === 'PENDING'),
    ).toHaveLength(12 - DELIVERY_SWEEP_CONCURRENCY);
  });

  it('a disabled destination receives nothing', async () => {
    const s = setup();
    const a = await verifiedDest(s, adminA);
    await s.destinations.update(adminA, a.id, { enabled: false });
    await s.incidents.upsert(cond(), NOW);
    await s.incidents.deliverDue(NOW);
    expect(s.post).not.toHaveBeenCalled();
  });

  it('shows the env webhook to the platform admin only', async () => {
    const s = setup({ OPS_ALERT_WEBHOOK_URL: 'https://hooks.example.com/env' });
    expect((await s.destinations.list(superAdmin)).envWebhook).toEqual({
      configured: true,
    });
    expect((await s.destinations.list(adminA)).envWebhook).toBeNull();
  });
});
