import { Injectable, Logger, Optional } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { LlmRouterService } from '../ai/llm-router.service';
import { MetricsService } from '../observability/metrics.service';
import {
  OpsAlertService,
  OpsAlertSeverity,
} from '../observability/ops-alert.service';
import { OpsStateStore } from '../observability/ops-state.store';
import { activeFeedSources } from '../integrations/vauto/dial-difference-feed-map';
import { RESEND_MONITOR_STATE_KEY } from '../integrations/adf/resend-delivery-monitor.service';
import {
  OpsIncidentService,
  WatchdogCheckResult,
} from '../ops-alerts/ops-incident.service';
import {
  IncidentInput,
  incidentDedupeKey,
  toIncidentSeverity,
} from '../ops-alerts/ops-alert.types';

export const WORKER_HEARTBEAT_KEY = 'worker.heartbeat';

const MIN = 60_000;
const HOUR = 60 * MIN;
/** How far back "newly failed" looks. A row older than this no longer raises a condition. */
const EVENT_LOOKBACK_MS = 24 * HOUR;
/** Accepted-but-undelivered mail older than this is history, not an open condition. */
const ACCEPTED_LOOKBACK_MS = 7 * 24 * HOUR;
const MONITOR_STATE_FRESH_MS = 24 * HOUR;
const SAMPLE_IDS = 5;

export type WatchdogScope = {
  /** null/undefined = every tenant (the worker tick, or a SUPER_ADMIN read). */
  tenantId?: string | null;
  locationId?: string | null;
};

export type OpsCondition = {
  code: string;
  severity: OpsAlertSeverity;
  tenantId: string | null;
  tenantSlug: string | null;
  /** Feed key / provider id when one tenant can hold several instances of a condition. */
  subject: string | null;
  summary: string;
  /** Slugs, counts, ids and ages only. Never customer data. */
  context: Record<string, string | number | boolean | null>;
  /**
   * Set for event-type conditions (something newly failed). The alert repeats only when
   * something newer than the last alert exists; state-type conditions repeat each window.
   */
  newestAt?: Date;
};

export type FeedHealth = {
  feedSourceKey: string;
  tenantId: string;
  tenantSlug: string;
  lastSuccessAt: Date | null;
  lastSuccessAgeMinutes: number | null;
  lastRunAt: Date | null;
  stale: boolean;
};

export type WatchdogConfig = {
  enabled: boolean;
  acceptedStaleMs: number;
  escalationUnnotifiedMs: number;
  feedStaleMs: number;
  heartbeatStaleMs: number;
  realertMs: number;
};

function positive(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function readWatchdogConfig(
  env: Record<string, string | undefined> = process.env,
): WatchdogConfig {
  return {
    enabled: env.OPS_WATCHDOG_ENABLED !== 'false',
    acceptedStaleMs: positive(env.OPS_WATCHDOG_ACCEPTED_STALE_HOURS, 2) * HOUR,
    escalationUnnotifiedMs:
      positive(env.OPS_WATCHDOG_ESCALATION_UNNOTIFIED_MINUTES, 15) * MIN,
    feedStaleMs: positive(env.OPS_WATCHDOG_FEED_STALE_HOURS, 3) * HOUR,
    heartbeatStaleMs:
      positive(env.OPS_WATCHDOG_HEARTBEAT_STALE_MINUTES, 15) * MIN,
    // Never more often than hourly per condition + tenant.
    realertMs:
      Math.max(60, positive(env.OPS_WATCHDOG_REALERT_MINUTES, 60)) * MIN,
  };
}

/** Handoff states that still need a person. */
const ESCALATION_ACTIVE = ['OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS'] as const;
/** Notification states that mean somebody outside the console was reached, or none was due. */
const ESCALATION_REACHED = ['SENT', 'DELIVERED', 'SUPPRESSED'] as const;

/** The incident a condition maps to in the staff notification center. */
export function conditionToIncident(c: OpsCondition): IncidentInput {
  return {
    code: c.code,
    severity: toIncidentSeverity(c.severity),
    source: 'watchdog',
    tenantId: c.tenantId,
    locationId: null,
    subject: c.subject,
    summary: c.summary,
    details: c.context,
  };
}

const ageMin = (from: Date | null | undefined, now: Date): number | null =>
  from ? Math.max(0, Math.round((now.getTime() - from.getTime()) / MIN)) : null;

/**
 * Operations watchdog. One scheduled tick looks for conditions nobody would otherwise hear
 * about — leads that did not reach the store, handoffs nobody was told about, a feed that
 * stopped arriving, a model budget that ran out — and raises each at most once per hour per
 * condition and tenant. With OPS_ALERT_WEBHOOK_URL unset it still writes one structured WARN
 * per condition per hour, and `evaluate()` backs the staff System status endpoint.
 */
@Injectable()
export class OpsWatchdogService {
  private readonly logger = new Logger(OpsWatchdogService.name);
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly alerts: OpsAlertService,
    private readonly state: OpsStateStore,
    private readonly llm: LlmRouterService,
    private readonly metrics: MetricsService,
    /** Persistent incidents + notification center. Absent only in older unit tests. */
    @Optional() private readonly incidents?: OpsIncidentService,
  ) {}

  /** Runs in the process that owns background work (same gate as the other worker crons). */
  @Cron(CronExpression.EVERY_5_MINUTES)
  async tick(): Promise<void> {
    const cfg = readWatchdogConfig();
    if (!cfg.enabled || this.running) return;
    this.running = true;
    try {
      if (process.env.OUTBOX_PROCESSOR_ENABLED === 'false') {
        // An API replica cannot vouch for the worker's data sweeps, but it is the only process
        // left to notice that the worker itself has stopped.
        const now = new Date();
        const started = Date.now();
        const stale = await this.heartbeatCondition(now, cfg);
        const synced = await this.syncIncidents(
          stale ? [stale] : [],
          [
            {
              name: 'heartbeat',
              ok: true,
              durationMs: Date.now() - started,
              conditions: stale ? 1 : 0,
              codes: ['worker.heartbeat_stale'],
            },
          ],
          now,
          cfg,
        );
        if (stale)
          await this.raise(
            stale,
            now,
            cfg,
            synced?.get(incidentDedupeKey(conditionToIncident(stale))),
          );
        // With the worker down this replica is the only process left to post the alert.
        if (this.incidents)
          await this.incidents
            .deliverDue(now)
            .catch(() =>
              this.metrics.increment('ops.watchdog.delivery_failed'),
            );
        return;
      }
      await this.beat();
      await this.run(new Date(), cfg);
    } catch {
      this.logger.warn('ops watchdog tick failed');
    } finally {
      this.running = false;
    }
  }

  /** Liveness beat of the process that runs background work. */
  async beat(now: Date = new Date()): Promise<void> {
    await this.state.set(
      WORKER_HEARTBEAT_KEY,
      { role: process.env.PROCESS_ROLE || 'all' },
      now,
    );
  }

  async run(
    now: Date = new Date(),
    cfg: WatchdogConfig = readWatchdogConfig(),
  ): Promise<{ conditions: number; raised: number }> {
    const { conditions, checks } = await this.evaluateDetailed({}, now, cfg);
    // Incidents first: they are the record. The log line and the optional env webhook follow.
    const synced = await this.syncIncidents(conditions, checks, now, cfg);
    if (this.incidents) {
      await this.incidents
        .recordWatchdogHealth(checks, now)
        .catch(() =>
          this.metrics.increment('ops.watchdog.health_write_failed'),
        );
    }
    let raised = 0;
    for (const c of conditions)
      if (
        await this.raise(
          c,
          now,
          cfg,
          synced?.get(incidentDedupeKey(conditionToIncident(c))),
        )
      )
        raised++;
    // Last, and bounded: external posts must never delay the incident record or the log lines.
    if (this.incidents)
      await this.incidents
        .deliverDue(now)
        .catch(() => this.metrics.increment('ops.watchdog.delivery_failed'));
    this.metrics.increment('ops.watchdog.ticks');
    if (raised) this.metrics.increment('ops.watchdog.raised', raised);
    return { conditions: conditions.length, raised };
  }

  /** Upsert incidents and auto-resolve recovered ones. Never fails the tick. */
  private async syncIncidents(
    conditions: OpsCondition[],
    checks: WatchdogCheckResult[],
    now: Date,
    cfg: WatchdogConfig,
  ): Promise<Map<string, string> | null> {
    if (!this.incidents) return null;
    try {
      const r = await this.incidents.syncWatchdog(
        conditions.map(conditionToIncident),
        checks,
        now,
        cfg.realertMs,
      );
      if (r.opened) this.metrics.increment('ops.incident.opened', r.opened);
      if (r.recovered)
        this.metrics.increment('ops.incident.recovered', r.recovered);
      return r.alertIdByKey;
    } catch {
      this.metrics.increment('ops.incident.sync_failed');
      return null;
    }
  }

  private cooldownKey(c: OpsCondition): string {
    return `alert:${c.code}:${c.tenantId ?? 'global'}${c.subject ? `:${c.subject}` : ''}`;
  }

  /** Log + alert one condition if its hourly slot is free. Returns whether it was raised. */
  async raise(
    c: OpsCondition,
    now: Date,
    cfg: WatchdogConfig = readWatchdogConfig(),
    /** Incident this condition belongs to, so the env-webhook attempt is recorded beside it. */
    alertId?: string,
  ): Promise<boolean> {
    const key = this.cooldownKey(c);
    const claim = await this.state.claim(
      key,
      cfg.realertMs,
      now,
      c.newestAt ?? null,
    );
    if (!claim) return false;
    const context = {
      tenant: c.tenantSlug,
      ...(c.subject ? { subject: c.subject } : {}),
      ...c.context,
    };
    this.logger.warn(
      `ops_condition ${JSON.stringify({ code: c.code, severity: c.severity, ...context })}`,
    );
    if (!this.alerts.webhookConfigured()) return true;
    const sent = await this.alerts.notify({
      code: c.code,
      severity: c.severity,
      summary: c.summary,
      context,
    });
    if (alertId && this.incidents)
      await this.incidents
        .recordEnvDelivery(alertId, sent, now)
        .catch(() => undefined);
    // A webhook outage must not swallow the alert for a whole hour.
    if (!sent.delivered && sent.reason === 'delivery_failed')
      await this.state
        .release(key, now, claim.previousAt)
        .catch(() => undefined);
    return true;
  }

  /**
   * Current conditions for a scope. Read-only; safe to call from a request. A check that
   * fails is skipped (and counted) rather than hiding the others.
   */
  async evaluate(
    scope: WatchdogScope = {},
    now: Date = new Date(),
    cfg: WatchdogConfig = readWatchdogConfig(),
  ): Promise<OpsCondition[]> {
    return (await this.evaluateDetailed(scope, now, cfg)).conditions;
  }

  /**
   * `evaluate` plus what each check did: whether it ran, how long it took, and which condition
   * codes it owns. Recovery is only ever inferred from a check that ran successfully.
   */
  async evaluateDetailed(
    scope: WatchdogScope = {},
    now: Date = new Date(),
    cfg: WatchdogConfig = readWatchdogConfig(),
  ): Promise<{ conditions: OpsCondition[]; checks: WatchdogCheckResult[] }> {
    const checks: Array<{
      name: string;
      codes: string[];
      run: () => Promise<OpsCondition[]>;
    }> = [
      {
        name: 'lead_delivery_failures',
        codes: [
          'lead_delivery.dead',
          'lead_delivery.failed',
          'lead_delivery.blocked',
        ],
        run: () => this.deliveryFailures(scope, now),
      },
      {
        name: 'lead_delivery_accepted',
        codes: ['lead_delivery.accepted_not_delivered'],
        run: () => this.acceptedNotDelivered(scope, now, cfg),
      },
      {
        name: 'delivery_monitor',
        codes: ['lead_delivery.monitor_unavailable'],
        run: () => this.monitorUnavailable(now),
      },
      {
        name: 'delivery_destinations',
        codes: ['lead_delivery.destination_needs_review'],
        run: () => this.destinationsNeedingReview(scope),
      },
      {
        name: 'outbox_dead',
        codes: ['outbox.dead'],
        run: () => this.outboxDead(scope, now),
      },
      {
        name: 'escalation_unnotified',
        codes: ['escalation.unnotified'],
        run: () => this.unnotifiedEscalations(scope, now, cfg),
      },
      {
        name: 'escalation_sla',
        codes: ['escalation.sla_breached'],
        run: () => this.escalationSlaBreaches(scope, now),
      },
      {
        name: 'escalation_notification_failed',
        codes: ['escalation.notification_failed'],
        run: () => this.escalationNotificationFailures(scope, now),
      },
      {
        name: 'escalation_recipients',
        codes: ['escalation.no_verified_recipient'],
        run: () => this.escalationsWithoutRecipient(scope, now),
      },
      {
        name: 'inventory_feeds',
        codes: ['inventory.feed_stale'],
        run: async () =>
          this.feedConditions(await this.feedHealth(scope, now, cfg), cfg),
      },
      {
        name: 'llm',
        codes: ['llm.budget_exhausted', 'llm.circuit_open'],
        run: () => this.llmConditions(scope),
      },
      {
        name: 'worker_heartbeat',
        codes: ['worker.heartbeat_stale'],
        run: async () => {
          const c = await this.heartbeatCondition(now, cfg);
          return c ? [c] : [];
        },
      },
    ];
    const out: OpsCondition[] = [];
    const results: WatchdogCheckResult[] = [];
    for (const check of checks) {
      const started = Date.now();
      try {
        const found = await check.run();
        out.push(...found);
        results.push({
          name: check.name,
          ok: true,
          durationMs: Date.now() - started,
          conditions: found.length,
          codes: check.codes,
        });
      } catch {
        this.metrics.increment('ops.watchdog.check_failed');
        results.push({
          name: check.name,
          ok: false,
          durationMs: Date.now() - started,
          conditions: 0,
          codes: check.codes,
        });
      }
    }
    const slugs = await this.slugs(out.map((c) => c.tenantId));
    for (const c of out)
      if (c.tenantId && !c.tenantSlug)
        c.tenantSlug = slugs.get(c.tenantId) ?? null;
    return { conditions: out, checks: results };
  }

  private async slugs(ids: Array<string | null>): Promise<Map<string, string>> {
    const wanted = [...new Set(ids.filter((x): x is string => !!x))];
    if (!wanted.length) return new Map();
    const rows = await this.prisma.tenant.findMany({
      where: { id: { in: wanted } },
      select: { id: true, slug: true },
    });
    return new Map(rows.map((t) => [t.id, t.slug]));
  }

  private where(scope: WatchdogScope, withLocation = true) {
    return {
      ...(scope.tenantId ? { tenantId: scope.tenantId } : {}),
      ...(withLocation && scope.locationId
        ? { locationId: scope.locationId }
        : {}),
    };
  }

  /** LeadDelivery rows that newly ended up DEAD, FAILED or BLOCKED. */
  private async deliveryFailures(
    scope: WatchdogScope,
    now: Date,
  ): Promise<OpsCondition[]> {
    const where: Prisma.LeadDeliveryWhereInput = {
      ...this.where(scope),
      // Test-traffic deliveries are BLOCKED by design and are not a delivery problem.
      isSynthetic: false,
      status: { in: ['DEAD', 'FAILED', 'BLOCKED'] },
      updatedAt: { gte: new Date(now.getTime() - EVENT_LOOKBACK_MS) },
    };
    const groups = await this.prisma.leadDelivery.groupBy({
      by: ['tenantId', 'status'],
      where,
      _count: { _all: true },
      _max: { updatedAt: true },
    });
    if (!groups.length) return [];
    const sample = await this.prisma.leadDelivery.findMany({
      where,
      orderBy: { updatedAt: 'desc' },
      take: 60,
      select: { id: true, tenantId: true, status: true },
    });
    const meta = {
      DEAD: {
        code: 'lead_delivery.dead',
        severity: 'critical' as const,
        summary:
          'Lead deliveries stopped retrying. These leads did not reach the store.',
      },
      FAILED: {
        code: 'lead_delivery.failed',
        severity: 'warning' as const,
        summary: 'Lead deliveries failed to send and are waiting to retry.',
      },
      BLOCKED: {
        code: 'lead_delivery.blocked',
        severity: 'warning' as const,
        summary: 'Lead deliveries were blocked before sending.',
      },
    };
    return groups.map((g) => {
      const m = meta[g.status as keyof typeof meta];
      const newest = g._max.updatedAt ?? now;
      return {
        code: m.code,
        severity: m.severity,
        tenantId: g.tenantId,
        tenantSlug: null,
        subject: null,
        summary: m.summary,
        context: {
          count: g._count._all,
          windowHours: EVENT_LOOKBACK_MS / HOUR,
          newestAgeMinutes: ageMin(newest, now),
          deliveryIds: sample
            .filter((s) => s.tenantId === g.tenantId && s.status === g.status)
            .slice(0, SAMPLE_IDS)
            .map((s) => s.id)
            .join(','),
        },
        newestAt: newest,
      };
    });
  }

  /** Mail a provider accepted that it has not reported delivered after the threshold. */
  private async acceptedNotDelivered(
    scope: WatchdogScope,
    now: Date,
    cfg: WatchdogConfig,
  ): Promise<OpsCondition[]> {
    const groups = await this.prisma.leadDelivery.groupBy({
      by: ['tenantId'],
      where: {
        ...this.where(scope),
        isSynthetic: false,
        status: 'ACCEPTED',
        deliveryMode: 'live',
        // Only a provider whose delivery status AMQUR can read. Plain SMTP never reports it.
        providerName: 'resend',
        acceptedAt: {
          gte: new Date(now.getTime() - ACCEPTED_LOOKBACK_MS),
          lt: new Date(now.getTime() - cfg.acceptedStaleMs),
        },
      },
      _count: { _all: true },
      _min: { acceptedAt: true },
    });
    return groups.map((g) => ({
      code: 'lead_delivery.accepted_not_delivered',
      severity: 'warning' as const,
      tenantId: g.tenantId,
      tenantSlug: null,
      subject: null,
      summary:
        'Lead deliveries were accepted by the mail provider but are not confirmed delivered.',
      context: {
        count: g._count._all,
        thresholdHours: cfg.acceptedStaleMs / HOUR,
        oldestAgeMinutes: ageMin(g._min.acceptedAt, now),
      },
    }));
  }

  /**
   * closure-delivery: lead destinations flagged `needsReview` after a hard bounce or a spam
   * complaint. The route keeps sending; someone has to look at the address.
   */
  private async destinationsNeedingReview(
    scope: WatchdogScope,
  ): Promise<OpsCondition[]> {
    const groups = await this.prisma.leadDeliveryRoute.groupBy({
      by: ['tenantId'],
      where: { ...this.where(scope), needsReview: true },
      _count: { _all: true },
      _max: { needsReviewAt: true },
    });
    if (!groups.length) return [];
    const sample = await this.prisma.leadDeliveryRoute.findMany({
      where: { ...this.where(scope), needsReview: true },
      orderBy: { needsReviewAt: 'desc' },
      take: 60,
      select: { id: true, tenantId: true, needsReviewReason: true },
    });
    return groups.map((g) => {
      const mine = sample.filter((r) => r.tenantId === g.tenantId);
      return {
        code: 'lead_delivery.destination_needs_review',
        severity: 'critical' as const,
        tenantId: g.tenantId,
        tenantSlug: null,
        subject: null,
        summary:
          'A lead destination bounced or was reported as spam by its mailbox. Leads sent there may not be arriving; the destination needs review.',
        context: {
          count: g._count._all,
          routeIds: mine
            .slice(0, SAMPLE_IDS)
            .map((r) => r.id)
            .join(','),
          reasons: [
            ...new Set(mine.map((r) => r.needsReviewReason ?? 'unknown')),
          ]
            .sort()
            .join(','),
        },
        ...(g._max.needsReviewAt ? { newestAt: g._max.needsReviewAt } : {}),
      };
    });
  }

  /** The delivery monitor said its key cannot read message status. */
  private async monitorUnavailable(now: Date): Promise<OpsCondition[]> {
    const row = await this.state.get(RESEND_MONITOR_STATE_KEY);
    if (
      row?.value.state !== 'unauthorized' ||
      now.getTime() - row.at.getTime() > MONITOR_STATE_FRESH_MS
    )
      return [];
    return [
      {
        code: 'lead_delivery.monitor_unavailable',
        severity: 'warning',
        tenantId: null,
        tenantSlug: null,
        subject: 'resend',
        summary:
          'Delivery monitoring unavailable: the mail provider key cannot read message status. Accepted mail will never show as delivered until the key is replaced.',
        context: {
          provider: 'resend',
          httpStatus:
            typeof row.value.httpStatus === 'number'
              ? row.value.httpStatus
              : null,
          lastObservedAgeMinutes: ageMin(row.at, now),
        },
      },
    ];
  }

  private async outboxDead(
    scope: WatchdogScope,
    now: Date,
  ): Promise<OpsCondition[]> {
    const groups = await this.prisma.outboxEvent.groupBy({
      by: ['tenantId', 'topic'],
      where: {
        ...this.where(scope, false),
        status: 'DEAD',
        updatedAt: { gte: new Date(now.getTime() - EVENT_LOOKBACK_MS) },
      },
      _count: { _all: true },
      _max: { updatedAt: true },
    });
    const byTenant = new Map<
      string,
      { count: number; newest: Date; topics: string[] }
    >();
    for (const g of groups) {
      const t = byTenant.get(g.tenantId) ?? {
        count: 0,
        newest: new Date(0),
        topics: [],
      };
      t.count += g._count._all;
      if (g._max.updatedAt && g._max.updatedAt > t.newest)
        t.newest = g._max.updatedAt;
      t.topics.push(`${g.topic}:${g._count._all}`);
      byTenant.set(g.tenantId, t);
    }
    return [...byTenant].map(([tenantId, t]) => ({
      code: 'outbox.dead',
      severity: 'critical' as const,
      tenantId,
      tenantSlug: null,
      subject: null,
      summary:
        'Background jobs were dead-lettered after exhausting their retries.',
      context: {
        count: t.count,
        windowHours: EVENT_LOOKBACK_MS / HOUR,
        topics: t.topics.sort().slice(0, 10).join(','),
        newestAgeMinutes: ageMin(t.newest, now),
      },
      newestAt: t.newest,
    }));
  }

  /**
   * Handoffs that are open and that nobody outside the console has been told about: no legacy
   * webhook delivery, and a notification state that is not SENT/DELIVERED (or SUPPRESSED, which
   * is test traffic). In-app-only handoffs count — a row in the console is not a person told.
   */
  private async unnotifiedEscalations(
    scope: WatchdogScope,
    now: Date,
    cfg: WatchdogConfig,
  ): Promise<OpsCondition[]> {
    const groups = await this.prisma.escalation.groupBy({
      by: ['tenantId'],
      where: {
        ...this.where(scope),
        // A test-traffic handoff never notifies anyone, on purpose.
        isSynthetic: false,
        status: 'OPEN',
        notifiedAt: null,
        notificationStatus: { notIn: [...ESCALATION_REACHED] },
        createdAt: {
          lt: new Date(now.getTime() - cfg.escalationUnnotifiedMs),
        },
      },
      _count: { _all: true },
      _min: { createdAt: true },
    });
    return groups.map((g) => ({
      code: 'escalation.unnotified',
      severity: 'critical' as const,
      tenantId: g.tenantId,
      tenantSlug: null,
      subject: null,
      summary:
        'Customer handoffs are open and no one has been notified about them.',
      context: {
        count: g._count._all,
        thresholdMinutes: cfg.escalationUnnotifiedMs / MIN,
        oldestAgeMinutes: ageMin(g._min.createdAt, now),
      },
    }));
  }

  /** Open handoffs nobody acknowledged before their SLA time. Rows without an SLA never count. */
  private async escalationSlaBreaches(
    scope: WatchdogScope,
    now: Date,
  ): Promise<OpsCondition[]> {
    const groups = await this.prisma.escalation.groupBy({
      by: ['tenantId'],
      where: {
        ...this.where(scope),
        status: 'OPEN',
        acknowledgedAt: null,
        slaDueAt: { lt: now },
      },
      _count: { _all: true },
      _min: { slaDueAt: true },
    });
    return groups.map((g) => ({
      code: 'escalation.sla_breached',
      severity: 'critical' as const,
      tenantId: g.tenantId,
      tenantSlug: null,
      subject: null,
      summary:
        'Customer handoffs passed their response time without being acknowledged.',
      context: {
        count: g._count._all,
        oldestOverdueMinutes: ageMin(g._min.slaDueAt, now),
      },
    }));
  }

  /** Handoffs whose staff notification failed after every retry. */
  private async escalationNotificationFailures(
    scope: WatchdogScope,
    now: Date,
  ): Promise<OpsCondition[]> {
    const groups = await this.prisma.escalation.groupBy({
      by: ['tenantId'],
      where: {
        ...this.where(scope),
        status: { in: [...ESCALATION_ACTIVE] },
        notificationStatus: 'FAILED',
      },
      _count: { _all: true },
      _max: { notificationUpdatedAt: true },
    });
    return groups.map((g) => ({
      code: 'escalation.notification_failed',
      severity: 'critical' as const,
      tenantId: g.tenantId,
      tenantSlug: null,
      subject: null,
      summary:
        'Staff notifications for open customer handoffs failed and are no longer retrying.',
      context: {
        count: g._count._all,
        newestAgeMinutes: ageMin(g._max.notificationUpdatedAt, now),
      },
      newestAt: g._max.notificationUpdatedAt ?? now,
    }));
  }

  /**
   * Dealerships with open handoffs and not one verified notification recipient: their handoffs
   * are visible in the console only. Historical items waiting for manager review are counted
   * separately so the number is not mistaken for new traffic.
   */
  private async escalationsWithoutRecipient(
    scope: WatchdogScope,
    now: Date,
  ): Promise<OpsCondition[]> {
    const groups = await this.prisma.escalation.groupBy({
      by: ['tenantId', 'needsManagerReview'],
      where: {
        ...this.where(scope),
        status: { in: [...ESCALATION_ACTIVE] },
        notificationStatus: 'NOT_SENT',
      },
      _count: { _all: true },
      _min: { createdAt: true },
    });
    if (!groups.length) return [];
    const tenantIds = [...new Set(groups.map((g) => g.tenantId))];
    const verified = await this.prisma.escalationRecipient.groupBy({
      by: ['tenantId'],
      where: { tenantId: { in: tenantIds }, enabled: true, verified: true },
      _count: { _all: true },
    });
    const covered = new Set(verified.map((v) => v.tenantId));
    return tenantIds
      .filter((id) => !covered.has(id))
      .map((tenantId) => {
        const mine = groups.filter((g) => g.tenantId === tenantId);
        const oldest = mine
          .map((g) => g._min.createdAt)
          .filter((d): d is Date => !!d)
          .sort((a, b) => a.getTime() - b.getTime())[0];
        return {
          code: 'escalation.no_verified_recipient',
          severity: 'warning' as const,
          tenantId,
          tenantSlug: null,
          subject: null,
          summary:
            'Open customer handoffs are visible in the console only: this dealership has no verified notification recipient.',
          context: {
            count: mine.reduce((n, g) => n + g._count._all, 0),
            awaitingManagerReview: mine
              .filter((g) => g.needsManagerReview)
              .reduce((n, g) => n + g._count._all, 0),
            oldestAgeMinutes: ageMin(oldest, now),
          },
        };
      });
  }

  /**
   * Last successful import per expected vAuto feed. A feed is expected when its rooftop exists
   * here and either ingestion is enabled in this process or the feed has run before (the API
   * replica may not carry the worker's SFTP switch). An unchanged vendor export writes no new
   * run, so the threshold must stay above the vendor's export interval.
   */
  async feedHealth(
    scope: WatchdogScope = {},
    now: Date = new Date(),
    cfg: WatchdogConfig = readWatchdogConfig(),
  ): Promise<FeedHealth[]> {
    const tenants = await this.prisma.tenant.findMany({
      where: {
        slug: {
          in: [...new Set(activeFeedSources().map((f) => f.tenantSlug))],
        },
        ...(scope.tenantId ? { id: scope.tenantId } : {}),
      },
      select: { id: true, slug: true },
    });
    if (!tenants.length) return [];
    const bySlug = new Map(tenants.map((t) => [t.slug, t.id]));
    let feeds = activeFeedSources().filter((f) => bySlug.has(f.tenantSlug));
    if (scope.locationId) {
      const loc = await this.prisma.location.findFirst({
        where: { id: scope.locationId, ...this.where(scope, false) },
        select: { slug: true, tenantId: true },
      });
      feeds = feeds.filter(
        (f) =>
          loc?.slug === f.locationSlug &&
          bySlug.get(f.tenantSlug) === loc.tenantId,
      );
    }
    if (!feeds.length) return [];
    const base = {
      tenantId: { in: tenants.map((t) => t.id) },
      feedSourceKey: { in: feeds.map((f) => f.feedSourceKey) },
    };
    const [ok, any] = await Promise.all([
      this.prisma.inventoryImportRun.groupBy({
        by: ['tenantId', 'feedSourceKey'],
        where: { ...base, status: 'SUCCEEDED' },
        _max: { completedAt: true },
      }),
      this.prisma.inventoryImportRun.groupBy({
        by: ['tenantId', 'feedSourceKey'],
        where: base,
        _max: { startedAt: true },
      }),
    ]);
    const k = (tenantId: string, key: string | null) => `${tenantId}|${key}`;
    const okAt = new Map(
      ok.map((r) => [k(r.tenantId, r.feedSourceKey), r._max.completedAt]),
    );
    const anyAt = new Map(
      any.map((r) => [k(r.tenantId, r.feedSourceKey), r._max.startedAt]),
    );
    const ingestHere = process.env.AMQUR_VAUTO_SFTP_ENABLED === 'true';
    const out: FeedHealth[] = [];
    for (const f of feeds) {
      const tenantId = bySlug.get(f.tenantSlug)!;
      const lastSuccessAt = okAt.get(k(tenantId, f.feedSourceKey)) ?? null;
      const lastRunAt = anyAt.get(k(tenantId, f.feedSourceKey)) ?? null;
      const expected = ingestHere || lastRunAt !== null;
      out.push({
        feedSourceKey: f.feedSourceKey,
        tenantId,
        tenantSlug: f.tenantSlug,
        lastSuccessAt,
        lastSuccessAgeMinutes: ageMin(lastSuccessAt, now),
        lastRunAt,
        stale:
          expected &&
          (!lastSuccessAt ||
            now.getTime() - lastSuccessAt.getTime() > cfg.feedStaleMs),
      });
    }
    return out;
  }

  private feedConditions(
    feeds: FeedHealth[],
    cfg: WatchdogConfig,
  ): OpsCondition[] {
    return feeds
      .filter((f) => f.stale)
      .map((f) => ({
        code: 'inventory.feed_stale',
        severity: 'critical' as const,
        tenantId: f.tenantId,
        tenantSlug: f.tenantSlug,
        subject: f.feedSourceKey,
        summary:
          'An inventory feed has not imported successfully within the expected time.',
        context: {
          feedSourceKey: f.feedSourceKey,
          thresholdHours: cfg.feedStaleMs / HOUR,
          lastSuccessAgeMinutes: f.lastSuccessAgeMinutes,
          everSucceeded: f.lastSuccessAt !== null,
        },
      }));
  }

  /** Spend counters and circuit breakers live in the shared cache, so the worker can see them. */
  private async llmConditions(scope: WatchdogScope): Promise<OpsCondition[]> {
    const out: OpsCondition[] = [];
    const s = await this.llm.status();
    if (s.budgetExhausted || s.spend.groupCapExhausted)
      out.push({
        code: 'llm.budget_exhausted',
        severity: 'critical',
        tenantId: null,
        tenantSlug: null,
        subject: null,
        summary:
          'The daily AI model budget is used up. Customers get scripted replies until it resets.',
        context: {
          tokensUsedToday: s.tokensUsedToday,
          dailyTokenBudget: s.dailyTokenBudget,
          dollarCapExhausted: s.spend.groupCapExhausted,
        },
      });
    for (const p of s.providers)
      if (p.configured && p.circuitOpen)
        out.push({
          code: 'llm.circuit_open',
          severity: 'warning',
          tenantId: null,
          tenantSlug: null,
          subject: p.provider,
          summary:
            'An AI model provider is failing and its circuit breaker is open.',
          context: { provider: p.provider, failures: p.failures },
        });
    if (s.spend.tenantDailyCapUsd !== null) {
      const tenants = await this.prisma.tenant.findMany({
        where: scope.tenantId ? { id: scope.tenantId } : {},
        select: { id: true, slug: true },
        take: 200,
      });
      for (const t of tenants) {
        const spend = await this.llm.tenantSpendToday(t.id);
        if (spend.capExhausted)
          out.push({
            code: 'llm.budget_exhausted',
            severity: 'critical',
            tenantId: t.id,
            tenantSlug: t.slug,
            subject: null,
            summary:
              "This store's daily AI model budget is used up. Customers get scripted replies until it resets.",
            context: {
              microUsdUsedToday: spend.microUsdUsedToday,
              capMicroUsd: spend.capMicroUsd,
            },
          });
      }
    }
    return out;
  }

  async heartbeat(
    now: Date = new Date(),
    cfg: WatchdogConfig = readWatchdogConfig(),
  ): Promise<{
    lastBeatAt: Date | null;
    ageSeconds: number | null;
    stale: boolean;
    role: string | null;
  }> {
    const row = await this.state.get(WORKER_HEARTBEAT_KEY);
    if (!row)
      return {
        lastBeatAt: null,
        ageSeconds: null,
        // No beat has ever been written: only call it stale once this process has been up
        // longer than the threshold, so a fresh deployment does not page on boot.
        stale: process.uptime() * 1000 > cfg.heartbeatStaleMs,
        role: null,
      };
    const age = Math.max(0, now.getTime() - row.at.getTime());
    return {
      lastBeatAt: row.at,
      ageSeconds: Math.round(age / 1000),
      stale: age > cfg.heartbeatStaleMs,
      role: typeof row.value.role === 'string' ? row.value.role : null,
    };
  }

  private async heartbeatCondition(
    now: Date,
    cfg: WatchdogConfig,
  ): Promise<OpsCondition | null> {
    const h = await this.heartbeat(now, cfg);
    if (!h.stale) return null;
    return {
      code: 'worker.heartbeat_stale',
      severity: 'critical',
      tenantId: null,
      tenantSlug: null,
      subject: null,
      summary:
        'The background worker has stopped reporting. Lead delivery, imports and alerts may be paused.',
      context: {
        thresholdMinutes: cfg.heartbeatStaleMs / MIN,
        ageMinutes:
          h.ageSeconds === null ? null : Math.round(h.ageSeconds / 60),
      },
    };
  }
}
