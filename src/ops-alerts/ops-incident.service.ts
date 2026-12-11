import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { resolveLocationScope } from '../common/decorators/current-user.decorator';
import { OpsStateStore } from '../observability/ops-state.store';
import { OpsAlertDestinationService } from './ops-alert-destination.service';
import {
  AlertViewer,
  DELIVERY_MAX_ATTEMPTS,
  IncidentInput,
  incidentDedupeKey,
  nextDeliveryAttemptAt,
  sanitizeDetails,
  severityRank,
  WATCHDOG_HEALTH_KEY,
  WORKER_HEARTBEAT_STATE_KEY,
} from './ops-alert.types';

type AlertRow = Prisma.OpsAlertGetPayload<object>;

export type WatchdogCheckResult = {
  name: string;
  ok: boolean;
  durationMs: number;
  conditions: number;
  /** Condition codes this check can raise. Only codes of checks that ran OK may auto-resolve. */
  codes: string[];
};

export type ListAlertsQuery = {
  tenantId?: string | null;
  status?: string | null;
  severity?: string | null;
  code?: string | null;
  source?: string | null;
  from?: Date | null;
  to?: Date | null;
  limit?: number;
  cursor?: string | null;
};

const ACTIVE = ['OPEN', 'ACKNOWLEDGED'];
/** External deliveries per sweep, how many run at once, and when a sweep stops starting more. */
export const DELIVERY_SWEEP_LIMIT = 20;
export const DELIVERY_SWEEP_CONCURRENCY = 5;
export const DELIVERY_SWEEP_BUDGET_MS = 20_000;
const DEFAULT_REALERT_MS = 60 * 60_000;

/**
 * Persistent incidents for the staff notification center. Works with no external webhook:
 * every incident is stored, shown in-app and kept as history. External destinations are
 * optional extras and every attempt to reach one is recorded as an OpsAlertDelivery row.
 */
@Injectable()
export class OpsIncidentService {
  private readonly logger = new Logger(OpsIncidentService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly destinations: OpsAlertDestinationService,
    private readonly state: OpsStateStore,
    private readonly config: ConfigService,
  ) {}

  // ---------------------------------------------------------------- writes (system)

  /**
   * Open the incident for (code, scope, subject), or record another occurrence of the open one.
   * A new incident — and a still-OPEN one whose last notification is older than the re-alert
   * window, or whose severity rose — is delivered to the in-app center and to every eligible
   * external destination.
   */
  async upsert(
    input: IncidentInput,
    now: Date = new Date(),
    realertMs: number = DEFAULT_REALERT_MS,
  ): Promise<{ alert: AlertRow; created: boolean; notified: boolean }> {
    const key = incidentDedupeKey(input);
    const details = sanitizeDetails(input.details);
    const summary = input.summary.slice(0, 400);
    let existing = await this.prisma.opsAlert.findUnique({
      where: { dedupeKey: key },
    });
    if (!existing) {
      try {
        const alert = await this.prisma.opsAlert.create({
          data: {
            dedupeKey: key,
            code: input.code.slice(0, 80),
            severity: input.severity,
            source: input.source,
            tenantId: input.tenantId,
            locationId: input.locationId ?? null,
            subject: input.subject ?? '',
            summary,
            details,
            firstSeenAt: now,
            lastSeenAt: now,
            lastNotifiedAt: now,
          },
        });
        await this.fanOut(alert, 'ALERT', now);
        return { alert, created: true, notified: true };
      } catch (e) {
        if (
          !(
            e instanceof Prisma.PrismaClientKnownRequestError &&
            e.code === 'P2002'
          )
        )
          throw e;
        // Another process opened it between the read and the create.
        existing = await this.prisma.opsAlert.findUnique({
          where: { dedupeKey: key },
        });
        if (!existing) throw e;
      }
    }
    const escalated =
      severityRank(input.severity) > severityRank(existing.severity);
    const due =
      existing.status === 'OPEN' &&
      now.getTime() - existing.lastNotifiedAt.getTime() >= realertMs;
    const notify = escalated || due;
    const alert = await this.prisma.opsAlert.update({
      where: { id: existing.id },
      data: {
        lastSeenAt: now,
        occurrenceCount: { increment: 1 },
        summary,
        details,
        ...(escalated ? { severity: input.severity } : {}),
        ...(notify ? { lastNotifiedAt: now } : {}),
      },
    });
    if (notify) await this.fanOut(alert, 'REALERT', now, { inApp: false });
    return { alert, created: false, notified: notify };
  }

  /** Close the open incident for a key because its condition is no longer true. */
  async recover(key: string, now: Date = new Date()): Promise<AlertRow | null> {
    const existing = await this.prisma.opsAlert.findUnique({
      where: { dedupeKey: key },
    });
    if (!existing) return null;
    const closed = await this.prisma.opsAlert.updateMany({
      where: { id: existing.id, dedupeKey: key },
      data: {
        status: 'RESOLVED',
        resolvedAt: now,
        autoRecovered: true,
        dedupeKey: null,
        lastNotifiedAt: now,
      },
    });
    if (closed.count !== 1) return null;
    const alert = { ...existing, status: 'RESOLVED', resolvedAt: now };
    await this.fanOut(alert, 'RECOVERY', now);
    return alert;
  }

  /**
   * Bring watchdog incidents in line with one evaluation: upsert every current condition, then
   * auto-resolve open watchdog incidents whose condition is gone. An incident is only resolved
   * when the check that owns its code ran successfully this time — a check that failed proves
   * nothing, and must not look like a recovery.
   */
  async syncWatchdog(
    conditions: IncidentInput[],
    checks: WatchdogCheckResult[],
    now: Date = new Date(),
    realertMs: number = DEFAULT_REALERT_MS,
  ): Promise<{
    opened: number;
    recovered: number;
    alertIdByKey: Map<string, string>;
  }> {
    const alertIdByKey = new Map<string, string>();
    let opened = 0;
    for (const c of conditions) {
      try {
        const r = await this.upsert(c, now, realertMs);
        alertIdByKey.set(incidentDedupeKey(c), r.alert.id);
        if (r.created) opened++;
      } catch {
        this.logger.warn(`ops_incident_upsert_failed code=${c.code}`);
      }
    }
    const verifiedCodes = [
      ...new Set(checks.filter((c) => c.ok).flatMap((c) => c.codes)),
    ];
    let recovered = 0;
    if (verifiedCodes.length) {
      const stale = await this.prisma.opsAlert.findMany({
        where: {
          source: 'watchdog',
          status: { in: ACTIVE },
          code: { in: verifiedCodes },
          dedupeKey: { not: null },
        },
        select: { dedupeKey: true },
        take: 500,
      });
      for (const s of stale) {
        if (!s.dedupeKey || alertIdByKey.has(s.dedupeKey)) continue;
        try {
          if (await this.recover(s.dedupeKey, now)) recovered++;
        } catch {
          this.logger.warn('ops_incident_recover_failed');
        }
      }
    }
    return { opened, recovered, alertIdByKey };
  }

  /** Record what the watchdog learned about itself, for the health panel. */
  async recordWatchdogHealth(
    checks: WatchdogCheckResult[],
    now: Date = new Date(),
    mode: 'full' | 'heartbeat_only' = 'full',
  ): Promise<void> {
    const value: Record<string, string | number | boolean | null> = {
      mode,
      checks: checks.length,
      failed: checks.filter((c) => !c.ok).length,
    };
    for (const c of checks) {
      value[`check.${c.name}.ok`] = c.ok;
      value[`check.${c.name}.ms`] = c.durationMs;
      value[`check.${c.name}.conditions`] = c.conditions;
    }
    await this.state.set(WATCHDOG_HEALTH_KEY, value, now);
  }

  /** Result of the legacy OPS_ALERT_WEBHOOK_URL post, kept beside the other deliveries. */
  async recordEnvDelivery(
    alertId: string,
    result: { delivered: boolean; reason?: string },
    now: Date = new Date(),
  ): Promise<void> {
    await this.prisma.opsAlertDelivery.create({
      data: {
        alertId,
        destinationType: 'ENV_WEBHOOK',
        destinationId: 'env',
        kind: 'ALERT',
        status: result.delivered
          ? 'DELIVERED'
          : result.reason === 'delivery_failed'
            ? 'FAILED'
            : 'SKIPPED',
        attemptCount: result.reason === 'duplicate_suppressed' ? 0 : 1,
        lastErrorClass: result.delivered ? null : (result.reason ?? 'unknown'),
        lastAttemptAt: now,
        deliveredAt: result.delivered ? now : null,
      },
    });
  }

  private async fanOut(
    alert: AlertRow,
    kind: 'ALERT' | 'REALERT' | 'RECOVERY',
    now: Date,
    opts: { inApp?: boolean } = {},
  ): Promise<void> {
    try {
      if (opts.inApp !== false)
        await this.prisma.opsAlertDelivery.create({
          data: {
            alertId: alert.id,
            destinationType: 'IN_APP',
            destinationId: 'in_app',
            kind,
            status: 'DELIVERED',
            attemptCount: 1,
            lastAttemptAt: now,
            deliveredAt: now,
          },
        });
      const targets = await this.destinations.eligibleFor({
        tenantId: alert.tenantId,
        severity: alert.severity,
      });
      for (const t of targets) {
        const row = await this.prisma.opsAlertDelivery.create({
          data: {
            alertId: alert.id,
            destinationType: 'WEBHOOK',
            destinationId: t.id,
            kind,
            status: 'PENDING',
            // Queued, not sent here: `deliverDue` posts it, bounded and off the incident path,
            // so a slow receiver can never hold up storing or resolving incidents.
            nextAttemptAt: now,
          },
        });
      }
    } catch {
      // The incident itself is stored; a delivery bookkeeping failure must not undo that.
      this.logger.warn(`ops_alert_fanout_failed code=${alert.code}`);
    }
  }

  private async payload(alert: AlertRow, kind: string, now: Date) {
    const tenant = alert.tenantId
      ? await this.prisma.tenant.findUnique({
          where: { id: alert.tenantId },
          select: { slug: true },
        })
      : null;
    return {
      source: 'amqur-ops',
      event: kind.toLowerCase(),
      alertId: alert.id,
      code: alert.code,
      severity: alert.severity,
      status: alert.status,
      summary: alert.summary,
      scope: alert.tenantId ? 'tenant' : 'platform',
      tenant: tenant?.slug ?? null,
      subject: alert.subject || null,
      details: sanitizeDetails(alert.details as Record<string, unknown> | null),
      firstSeenAt: alert.firstSeenAt.toISOString(),
      lastSeenAt: alert.lastSeenAt.toISOString(),
      occurrenceCount: alert.occurrenceCount,
      at: now.toISOString(),
      deploymentTier: this.config.get<string>('DEPLOYMENT_TIER') ?? 'unknown',
    };
  }

  private async attempt(
    deliveryId: string,
    alert: AlertRow,
    destinationId: string,
    kind: string,
    attemptsMade: number,
    now: Date,
  ): Promise<void> {
    const result = await this.destinations.deliver(
      destinationId,
      await this.payload(alert, kind, now),
    );
    const attempts = attemptsMade + 1;
    await this.prisma.opsAlertDelivery.update({
      where: { id: deliveryId },
      data: result.ok
        ? {
            status: 'DELIVERED',
            attemptCount: attempts,
            lastAttemptAt: now,
            deliveredAt: now,
            lastErrorClass: null,
            nextAttemptAt: null,
          }
        : {
            status: 'FAILED',
            attemptCount: attempts,
            lastAttemptAt: now,
            lastErrorClass: result.errorClass,
            nextAttemptAt: result.retryable
              ? nextDeliveryAttemptAt(attempts, now)
              : null,
          },
    });
  }

  /**
   * Post queued external deliveries and retry failed ones whose back-off has elapsed.
   * Bounded three ways so it cannot stall the caller: at most DELIVERY_SWEEP_LIMIT rows, at most
   * DELIVERY_SWEEP_CONCURRENCY in flight, and no new batch after DELIVERY_SWEEP_BUDGET_MS (each
   * post has its own wall-clock deadline). Whatever is left waits for the next sweep.
   * Returns how many were tried.
   */
  async deliverDue(
    now: Date = new Date(),
    budgetMs: number = DELIVERY_SWEEP_BUDGET_MS,
  ): Promise<number> {
    const due = await this.prisma.opsAlertDelivery.findMany({
      where: {
        destinationType: 'WEBHOOK',
        status: { in: ['PENDING', 'FAILED'] },
        attemptCount: { lt: DELIVERY_MAX_ATTEMPTS },
        nextAttemptAt: { lte: now },
      },
      orderBy: { nextAttemptAt: 'asc' },
      take: DELIVERY_SWEEP_LIMIT,
      include: { alert: true },
    });
    const started = Date.now();
    let tried = 0;
    for (let i = 0; i < due.length; i += DELIVERY_SWEEP_CONCURRENCY) {
      if (Date.now() - started >= budgetMs) break;
      const batch = due.slice(i, i + DELIVERY_SWEEP_CONCURRENCY);
      tried += batch.length;
      await Promise.all(
        batch.map((d) =>
          this.attempt(
            d.id,
            d.alert,
            d.destinationId,
            d.kind,
            d.attemptCount,
            now,
          ).catch(() => this.logger.warn('ops_alert_delivery_failed')),
        ),
      );
    }
    return tried;
  }

  // ---------------------------------------------------------------- reads (staff)

  /**
   * Rows a viewer may see. SUPER_ADMIN: everything, or one tenant. ADMIN: their tenant.
   * MANAGER and STAFF: the store on their token only. An unbound manager or staff member has
   * no authorized location and is refused — never the whole tenant. Platform incidents
   * (no tenant) are only ever visible to SUPER_ADMIN.
   */
  scopeWhere(
    viewer: AlertViewer,
    requestedTenantId?: string | null,
  ): Prisma.OpsAlertWhereInput {
    if (viewer.role === 'SUPER_ADMIN')
      return requestedTenantId ? { tenantId: requestedTenantId } : {};
    if (requestedTenantId && requestedTenantId !== viewer.tenantId)
      throw new ForbiddenException('Cross-tenant access denied');
    if (viewer.role === 'ADMIN') return { tenantId: viewer.tenantId };
    if (viewer.role === 'MANAGER' || viewer.role === 'STAFF') {
      const locationId = resolveLocationScope(viewer);
      if (!locationId)
        throw new ForbiddenException('Location binding required');
      return { tenantId: viewer.tenantId, locationId };
    }
    throw new ForbiddenException('Staff role required');
  }

  async list(viewer: AlertViewer, q: ListAlertsQuery = {}) {
    const limit = Math.min(Math.max(q.limit ?? 50, 1), 200);
    const where: Prisma.OpsAlertWhereInput = {
      AND: [
        this.scopeWhere(viewer, q.tenantId),
        q.status === 'ACTIVE'
          ? { status: { in: ACTIVE } }
          : q.status
            ? { status: q.status }
            : {},
        q.severity ? { severity: q.severity } : {},
        q.code ? { code: q.code } : {},
        q.source ? { source: q.source } : {},
        q.from || q.to
          ? {
              lastSeenAt: {
                ...(q.from ? { gte: q.from } : {}),
                ...(q.to ? { lte: q.to } : {}),
              },
            }
          : {},
      ],
    };
    const rows = await this.prisma.opsAlert.findMany({
      where,
      orderBy: [{ lastSeenAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
    });
    const page = rows.slice(0, limit);
    const read = await this.prisma.opsAlertUserState.findUnique({
      where: { userId: viewer.sub },
    });
    return {
      alerts: page.map((a) => ({
        ...this.publicAlert(a),
        unread: read
          ? a.lastNotifiedAt > read.lastReadAt
          : a.status !== 'RESOLVED',
      })),
      nextCursor: rows.length > limit ? page[page.length - 1].id : null,
    };
  }

  private publicAlert(a: AlertRow) {
    return {
      id: a.id,
      code: a.code,
      severity: a.severity,
      source: a.source,
      scope: a.tenantId ? (a.locationId ? 'location' : 'tenant') : 'platform',
      tenantId: a.tenantId,
      locationId: a.locationId,
      subject: a.subject || null,
      summary: a.summary,
      details: a.details,
      firstSeenAt: a.firstSeenAt,
      lastSeenAt: a.lastSeenAt,
      occurrenceCount: a.occurrenceCount,
      status: a.status,
      acknowledgedBy: a.acknowledgedBy,
      acknowledgedAt: a.acknowledgedAt,
      resolvedAt: a.resolvedAt,
      resolvedBy: a.resolvedBy,
      resolutionNote: a.resolutionNote,
      autoRecovered: a.autoRecovered,
    };
  }

  private async requireVisible(viewer: AlertViewer, id: string) {
    const alert = await this.prisma.opsAlert.findFirst({
      where: { AND: [{ id }, this.scopeWhere(viewer)] },
    });
    if (!alert) throw new NotFoundException('Alert not found');
    return alert;
  }

  async get(viewer: AlertViewer, id: string) {
    const alert = await this.requireVisible(viewer, id);
    const deliveries = await this.prisma.opsAlertDelivery.findMany({
      where: { alertId: alert.id },
      orderBy: { createdAt: 'asc' },
      take: 100,
      select: {
        id: true,
        destinationType: true,
        destinationId: true,
        kind: true,
        status: true,
        attemptCount: true,
        lastErrorClass: true,
        lastAttemptAt: true,
        nextAttemptAt: true,
        deliveredAt: true,
      },
    });
    return { alert: this.publicAlert(alert), deliveries };
  }

  async unreadCount(viewer: AlertViewer) {
    const read = await this.prisma.opsAlertUserState.findUnique({
      where: { userId: viewer.sub },
    });
    const scope = this.scopeWhere(viewer);
    const [unread, active] = await Promise.all([
      this.prisma.opsAlert.count({
        where: {
          AND: [
            scope,
            read
              ? { lastNotifiedAt: { gt: read.lastReadAt } }
              : { status: { in: ACTIVE } },
          ],
        },
      }),
      this.prisma.opsAlert.count({
        where: { AND: [scope, { status: { in: ACTIVE } }] },
      }),
    ]);
    return { unread, active, lastReadAt: read?.lastReadAt ?? null };
  }

  async markRead(viewer: AlertViewer, now: Date = new Date()) {
    this.scopeWhere(viewer); // staff roles only
    await this.prisma.opsAlertUserState.upsert({
      where: { userId: viewer.sub },
      create: { userId: viewer.sub, lastReadAt: now },
      update: { lastReadAt: now },
    });
    return { lastReadAt: now };
  }

  private assertManager(viewer: AlertViewer) {
    if (!['SUPER_ADMIN', 'ADMIN', 'MANAGER'].includes(viewer.role))
      throw new ForbiddenException('Manager role required');
  }

  async acknowledge(viewer: AlertViewer, id: string, now: Date = new Date()) {
    this.assertManager(viewer);
    const alert = await this.requireVisible(viewer, id);
    if (alert.status === 'RESOLVED')
      throw new BadRequestException('Alert is already resolved');
    if (alert.status === 'ACKNOWLEDGED') return this.publicAlert(alert);
    const updated = await this.prisma.opsAlert.update({
      where: { id: alert.id },
      data: {
        status: 'ACKNOWLEDGED',
        acknowledgedBy: viewer.sub,
        acknowledgedAt: now,
      },
    });
    await this.audit(viewer, 'ops_alert.acknowledge', alert);
    return this.publicAlert(updated);
  }

  async resolve(
    viewer: AlertViewer,
    id: string,
    note: string,
    now: Date = new Date(),
  ) {
    this.assertManager(viewer);
    const text = note?.trim() ?? '';
    if (text.length < 3)
      throw new BadRequestException('A resolution note is required');
    const alert = await this.requireVisible(viewer, id);
    if (alert.status === 'RESOLVED')
      throw new BadRequestException('Alert is already resolved');
    const updated = await this.prisma.opsAlert.update({
      where: { id: alert.id },
      data: {
        status: 'RESOLVED',
        resolvedAt: now,
        resolvedBy: viewer.sub,
        resolutionNote: text.slice(0, 500),
        autoRecovered: false,
        dedupeKey: null,
      },
    });
    await this.audit(viewer, 'ops_alert.resolve', alert);
    return this.publicAlert(updated);
  }

  /** Close an incident on behalf of the system (e.g. the handoff it points at was closed). */
  async closeBySystem(key: string, now: Date = new Date()): Promise<void> {
    await this.prisma.opsAlert.updateMany({
      where: { dedupeKey: key },
      data: {
        status: 'RESOLVED',
        resolvedAt: now,
        autoRecovered: true,
        dedupeKey: null,
      },
    });
  }

  async watchdogHealth(now: Date = new Date()) {
    const [health, beat] = await Promise.all([
      this.state.get(WATCHDOG_HEALTH_KEY),
      this.state.get(WORKER_HEARTBEAT_STATE_KEY),
    ]);
    const age = (d: Date | null | undefined) =>
      d ? Math.max(0, Math.round((now.getTime() - d.getTime()) / 1000)) : null;
    const checks = new Map<
      string,
      {
        name: string;
        ok: boolean | null;
        durationMs: number | null;
        conditions: number | null;
      }
    >();
    for (const [k, v] of Object.entries(health?.value ?? {})) {
      const m = /^check\.(.+)\.(ok|ms|conditions)$/.exec(k);
      if (!m) continue;
      const c = checks.get(m[1]) ?? {
        name: m[1],
        ok: null,
        durationMs: null,
        conditions: null,
      };
      if (m[2] === 'ok') c.ok = v === true;
      if (m[2] === 'ms' && typeof v === 'number') c.durationMs = v;
      if (m[2] === 'conditions' && typeof v === 'number') c.conditions = v;
      checks.set(m[1], c);
    }
    return {
      asOf: now.toISOString(),
      lastTickAt: health?.at ?? null,
      lastTickAgeSeconds: age(health?.at),
      mode: typeof health?.value.mode === 'string' ? health.value.mode : null,
      lastBeatAt: beat?.at ?? null,
      lastBeatAgeSeconds: age(beat?.at),
      checks: [...checks.values()].sort((a, b) => a.name.localeCompare(b.name)),
    };
  }

  private async audit(viewer: AlertViewer, action: string, alert: AlertRow) {
    try {
      await this.prisma.auditLog.create({
        data: {
          tenantId: alert.tenantId,
          userId: viewer.sub,
          action,
          resource: 'OpsAlert',
          resourceId: alert.id,
          metadata: { code: alert.code, severity: alert.severity },
        },
      });
    } catch {
      this.logger.warn(`audit_write_failed action=${action}`);
    }
  }
}
