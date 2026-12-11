import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { ConfigCacheService } from '../cache/config-cache.service';
import { OpsAlertService } from '../observability/ops-alert.service';
import { OpsStateStore } from '../observability/ops-state.store';
import { VersionController } from '../health/version.controller';
import { RESEND_MONITOR_STATE_KEY } from '../integrations/adf/resend-delivery-monitor.service';
import { OpsWatchdogService, readWatchdogConfig } from './ops-watchdog.service';

/** Delivery states that still expect something to happen next. */
const NON_TERMINAL = ['QUEUED', 'SENT', 'ACCEPTED', 'FAILED'] as const;
const WINDOW_DAYS = 7;
const MIN = 60_000;

export type SystemStatusScope = {
  /** null = every tenant (SUPER_ADMIN without ?tenantId=). */
  tenantId: string | null;
  locationId: string | null;
};

/**
 * One staff-facing read of "is the platform doing its job right now": release identity,
 * readiness, worker liveness, feeds, lead delivery, unnotified handoffs, dead letters and the
 * watchdog's current conditions. Counts, ids and ages only — no customer data, no secrets.
 */
@Injectable()
export class SystemStatusService {
  private readonly release = new VersionController();

  constructor(
    private readonly prisma: PrismaService,
    private readonly cache: ConfigCacheService,
    private readonly alerts: OpsAlertService,
    private readonly state: OpsStateStore,
    private readonly watchdog: OpsWatchdogService,
  ) {}

  async status(scope: SystemStatusScope, now: Date = new Date()) {
    const cfg = readWatchdogConfig();
    const where = {
      ...(scope.tenantId ? { tenantId: scope.tenantId } : {}),
      ...(scope.locationId ? { locationId: scope.locationId } : {}),
    };
    const since = new Date(now.getTime() - WINDOW_DAYS * 86_400_000);
    const [
      database,
      worker,
      feeds,
      byStatus,
      oldest,
      monitor,
      unnotified,
      outboxDead,
      conditions,
    ] = await Promise.all([
      this.prisma.$queryRaw`SELECT 1`.then(
        () => 'up' as const,
        () => 'down' as const,
      ),
      this.watchdog.heartbeat(now, cfg),
      this.watchdog.feedHealth(scope, now, cfg),
      this.prisma.leadDelivery.groupBy({
        by: ['status'],
        where: { ...where, isSynthetic: false, createdAt: { gte: since } },
        _count: { _all: true },
      }),
      this.prisma.leadDelivery.findFirst({
        where: {
          ...where,
          isSynthetic: false,
          status: { in: [...NON_TERMINAL] },
        },
        orderBy: { queuedAt: 'asc' },
        select: { id: true, status: true, queuedAt: true },
      }),
      this.state.get(RESEND_MONITOR_STATE_KEY),
      this.prisma.escalation.aggregate({
        where: {
          ...where,
          isSynthetic: false,
          status: 'OPEN',
          notifiedAt: null,
        },
        _count: { _all: true },
        _min: { createdAt: true },
      }),
      this.prisma.outboxEvent.count({
        where: {
          ...(scope.tenantId ? { tenantId: scope.tenantId } : {}),
          status: 'DEAD',
        },
      }),
      this.watchdog.evaluate(scope, now, cfg),
    ]);
    const v = this.release.version();
    const redis = process.env.REDIS_URL?.trim()
      ? this.cache.isRedisHealthy()
        ? 'up'
        : 'down'
      : 'not_configured';
    const age = (d: Date | null | undefined) =>
      d ? Math.max(0, Math.round((now.getTime() - d.getTime()) / MIN)) : null;
    return {
      asOf: now.toISOString(),
      scope: {
        allTenants: scope.tenantId === null,
        locationId: scope.locationId,
      },
      release: {
        version: v.version,
        commitSha: v.commitSha,
        deploymentTier: v.deploymentTier,
        buildTime: v.buildTime,
      },
      readiness: {
        status:
          database === 'down'
            ? 'not_ready'
            : redis === 'down'
              ? 'degraded'
              : 'ready',
        database,
        redis,
      },
      worker: {
        lastBeatAt: worker.lastBeatAt,
        ageSeconds: worker.ageSeconds,
        stale: worker.stale,
        role: worker.role,
        staleAfterMinutes: cfg.heartbeatStaleMs / MIN,
      },
      feeds: feeds.map((f) => ({
        feedSourceKey: f.feedSourceKey,
        tenant: f.tenantSlug,
        lastSuccessAt: f.lastSuccessAt,
        lastSuccessAgeMinutes: f.lastSuccessAgeMinutes,
        lastRunAt: f.lastRunAt,
        stale: f.stale,
      })),
      feedStaleAfterHours: cfg.feedStaleMs / 3_600_000,
      leadDeliveries: {
        window: `${WINDOW_DAYS}d`,
        byStatus: Object.fromEntries(
          byStatus.map((r) => [r.status, r._count._all]),
        ),
        oldestNonTerminal: oldest
          ? {
              id: oldest.id,
              status: oldest.status,
              ageMinutes: age(oldest.queuedAt),
            }
          : null,
      },
      deliveryMonitor: {
        provider: 'resend',
        keyConfigured: !!process.env.RESEND_API_KEY?.trim(),
        // 'unauthorized' = the key can send but cannot read status: nothing will ever move
        // from ACCEPTED to DELIVERED. 'unknown' = the monitor has not reported yet.
        state:
          monitor?.value.state === 'ok' ||
          monitor?.value.state === 'unauthorized'
            ? monitor.value.state
            : 'unknown',
        observedAt: monitor?.at ?? null,
      },
      escalations: {
        openUnnotified: unnotified._count._all,
        oldestAgeMinutes: age(unnotified._min.createdAt),
      },
      outbox: { dead: outboxDead, scope: 'tenant' as const },
      alerting: {
        webhookConfigured: this.alerts.webhookConfigured(),
        realertMinutes: cfg.realertMs / MIN,
      },
      conditions: conditions.map((c) => ({
        code: c.code,
        severity: c.severity,
        tenant: c.tenantSlug,
        subject: c.subject,
        summary: c.summary,
        context: c.context,
      })),
    };
  }
}
