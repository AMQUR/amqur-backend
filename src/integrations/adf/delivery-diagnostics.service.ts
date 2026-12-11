import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { OpsStateStore } from '../../observability/ops-state.store';
import { LeadDeliveryRouteService } from './lead-delivery-route.service';
import { readLeadDeliveryEnv } from './lead-delivery-gates';
import { RESEND_MONITOR_STATE_KEY } from './resend-delivery-monitor.service';
import {
  destinationForRole,
  parseWebhookSecrets,
  RESEND_PROVIDER,
  RESEND_WEBHOOK_SECRET_ENV,
} from './provider-events';
import {
  buildTimeline,
  ChannelHealth,
  receiptUnknown,
  receiptUnknownReason,
  receiptUnknownThresholdMs,
  summarize,
} from './delivery-diagnostics';

type Scope = { tenantId: string; locationId: string | null };

const DAY_MS = 24 * 60 * 60 * 1000;
const MONITOR_FRESH_MS = DAY_MS;
const MAX_ROWS = 5000;

const DELIVERY_FIELDS = {
  id: true,
  tenantId: true,
  locationId: true,
  leadId: true,
  department: true,
  routeId: true,
  destinationMasked: true,
  destinationFingerprint: true,
  status: true,
  deliveryMode: true,
  attempts: true,
  replayCount: true,
  providerName: true,
  providerFailureReason: true,
  providerRetryCount: true,
  crmRecordRef: true,
  blockedReason: true,
  lastErrorCode: true,
  createdAt: true,
  queuedAt: true,
  sentAt: true,
  acceptedAt: true,
  deliveredAt: true,
  crmParsedAt: true,
  crmMatchedAt: true,
  crmRejectedAt: true,
  failedAt: true,
  deadAt: true,
  blockedAt: true,
} as const;

/**
 * Read side of the lead-delivery lifecycle for staff: configuration health (booleans and
 * timestamps only — never a secret or key value), a per-delivery evidence timeline, and
 * per-store / per-route counts. Every query is confined to the caller's tenant, and to their
 * rooftop when they are bound to one.
 */
@Injectable()
export class DeliveryDiagnosticsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly routes: LeadDeliveryRouteService,
    private readonly opsState: OpsStateStore,
  ) {}

  private where(scope: Scope) {
    return {
      tenantId: scope.tenantId,
      ...(scope.locationId ? { locationId: scope.locationId } : {}),
    };
  }

  /** What the two evidence channels can currently do. Deployment-wide; no tenant data. */
  async channelHealth(now: Date = new Date()): Promise<
    ChannelHealth & {
      lastWebhookEventAt: Date | null;
      lastWebhookEventType: string | null;
      statusCheckedAt: Date | null;
    }
  > {
    const [last, monitor] = await Promise.all([
      this.prisma.providerWebhookEvent.findFirst({
        where: { provider: RESEND_PROVIDER },
        orderBy: { receivedAt: 'desc' },
        select: { receivedAt: true, eventType: true },
      }),
      this.opsState.get(RESEND_MONITOR_STATE_KEY),
    ]);
    const fresh =
      !!monitor && now.getTime() - monitor.at.getTime() <= MONITOR_FRESH_MS;
    return {
      webhookSeen: !!last,
      lastWebhookEventAt: last?.receivedAt ?? null,
      lastWebhookEventType: last?.eventType ?? null,
      apiKeyCanReadStatus:
        monitor?.value.state === 'unauthorized'
          ? 'no'
          : monitor?.value.state === 'ok' && fresh
            ? 'yes'
            : 'unknown',
      statusCheckedAt: monitor?.at ?? null,
    };
  }

  /** Configuration health panel. Presence and timestamps only — values are never read out. */
  async health(
    now: Date = new Date(),
    env: Record<string, string | undefined> = process.env,
  ) {
    const channel = await this.channelHealth(now);
    const since = new Date(now.getTime() - DAY_MS);
    const outcomes = await this.prisma.providerWebhookEvent.groupBy({
      by: ['outcome'],
      where: { provider: RESEND_PROVIDER, receivedAt: { gte: since } },
      _count: { _all: true },
    });
    const count = (o: string) =>
      outcomes.find((x) => x.outcome === o)?._count._all ?? 0;
    const keys = parseWebhookSecrets(env[RESEND_WEBHOOK_SECRET_ENV]).length;
    const raw = (env[RESEND_WEBHOOK_SECRET_ENV] ?? '').trim();
    return {
      provider: RESEND_PROVIDER,
      webhook: {
        secretConfigured: keys > 0,
        /** A value is present but none of it is a usable signing key. */
        secretMalformed: raw.length > 0 && keys === 0,
        /** More than one key means a rotation is in progress. */
        signingKeys: keys,
        lastEventReceivedAt: channel.lastWebhookEventAt,
        lastEventType: channel.lastWebhookEventType,
        eventsLast24h: outcomes.reduce((n, x) => n + x._count._all, 0),
        unmatchedLast24h: count('unmatched'),
        waitingLast24h: count('pending'),
      },
      apiKey: {
        configured: !!readLeadDeliveryEnv(env).resendApiKey,
        canReadStatus: channel.apiKeyCanReadStatus,
        statusCheckedAt: channel.statusCheckedAt,
      },
      /** True when neither channel can ever report a delivery: accepted mail stays unknown. */
      noEvidenceChannel:
        receiptUnknownReason(channel) === 'no_evidence_channel',
      receiptUnknownAfterMinutes: receiptUnknownThresholdMs(env) / 60_000,
    };
  }

  /** The address a role may see for a delivery, from its route when it still matches. */
  private async destinationFor(
    role: string,
    d: {
      tenantId: string;
      routeId: string | null;
      destinationFingerprint: string | null;
      destinationMasked: string | null;
    },
  ) {
    const route = d.routeId
      ? await this.prisma.leadDeliveryRoute.findFirst({
          where: { id: d.routeId, tenantId: d.tenantId },
        })
      : null;
    // A route that has since been pointed elsewhere is not the address this delivery used.
    const address =
      route && route.destinationFingerprint === d.destinationFingerprint
        ? this.routes.revealDestination(route)
        : null;
    return destinationForRole(role, address, d.destinationMasked);
  }

  async timeline(scope: Scope, id: string, role: string, now = new Date()) {
    const d = await this.prisma.leadDelivery.findFirst({
      where: { id, ...this.where(scope) },
      select: {
        ...DELIVERY_FIELDS,
        events: {
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            fromStatus: true,
            toStatus: true,
            reasonCode: true,
            source: true,
            providerEventId: true,
            createdAt: true,
          },
        },
      },
    });
    if (!d) throw new NotFoundException('Lead delivery not found');
    const health = await this.channelHealth(now);
    const thresholdMs = receiptUnknownThresholdMs();
    const { events, destinationFingerprint, ...delivery } = d;
    const shown = await this.destinationFor(role, {
      ...delivery,
      destinationFingerprint,
    });
    const unknown = receiptUnknown(d, now, thresholdMs);
    return {
      delivery: {
        ...delivery,
        destinationMasked: undefined,
        destination: shown.destination,
        destinationIsMasked: shown.masked,
      },
      receiptUnknown: unknown,
      receiptUnknownReason: unknown ? receiptUnknownReason(health) : null,
      steps: buildTimeline(d, events, { now, thresholdMs, health }),
      history: events,
    };
  }

  async summary(scope: Scope, role: string, days = 30, now = new Date()) {
    const window = Math.min(Math.max(Math.floor(days) || 30, 1), 90);
    const since = new Date(now.getTime() - window * DAY_MS);
    const where = { ...this.where(scope), createdAt: { gte: since } };
    const [rows, bounceEvents, routes, locations] = await Promise.all([
      this.prisma.leadDelivery.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: MAX_ROWS,
        select: {
          locationId: true,
          routeId: true,
          status: true,
          deliveryMode: true,
          acceptedAt: true,
        },
      }),
      this.prisma.leadDeliveryEvent.findMany({
        where: {
          tenantId: scope.tenantId,
          toStatus: 'FAILED',
          source: { in: ['webhook', 'poll'] },
          OR: [
            { reasonCode: { startsWith: 'provider_hard_bounce' } },
            { reasonCode: { startsWith: 'provider_soft_bounce' } },
          ],
          delivery: where,
        },
        take: MAX_ROWS,
        select: {
          deliveryId: true,
          delivery: { select: { locationId: true, routeId: true } },
        },
      }),
      this.prisma.leadDeliveryRoute.findMany({
        where: this.where(scope),
        orderBy: [{ locationId: 'asc' }, { department: 'asc' }],
      }),
      this.prisma.location.findMany({
        where: {
          tenantId: scope.tenantId,
          ...(scope.locationId ? { id: scope.locationId } : {}),
        },
        select: { id: true, name: true },
      }),
    ]);
    // One bounce per delivery, however many times it bounced.
    const seen = new Set<string>();
    const bounces = bounceEvents
      .filter((e) => !seen.has(e.deliveryId) && !!seen.add(e.deliveryId))
      .map((e) => e.delivery);
    const s = summarize(rows, bounces, now, receiptUnknownThresholdMs());
    const empty = summarize([], [], now, 0).overall;
    return {
      windowDays: window,
      truncated: rows.length >= MAX_ROWS,
      overall: s.overall,
      stores: locations.map((l) => ({
        locationId: l.id,
        name: l.name,
        ...(s.byLocation[l.id] ?? empty),
      })),
      routes: routes.map((r) => {
        const shown = destinationForRole(
          role,
          this.routes.revealDestination(r),
          r.destinationMasked,
        );
        return {
          routeId: r.id,
          locationId: r.locationId,
          department: r.department,
          environment: r.environment,
          enabled: r.enabled,
          verified: r.verified,
          productionEnabled: r.productionEnabled,
          destination: shown.destination,
          destinationIsMasked: shown.masked,
          needsReview: r.needsReview,
          needsReviewAt: r.needsReviewAt,
          needsReviewReason: r.needsReviewReason,
          ...(s.byRoute[r.id] ?? empty),
        };
      }),
    };
  }

  /** Staff looked at a flagged destination and it is fine (or was corrected). Audited. */
  async clearRouteReview(scope: Scope, routeId: string, userId: string) {
    const route = await this.prisma.leadDeliveryRoute.findFirst({
      where: { id: routeId, ...this.where(scope) },
      select: {
        id: true,
        locationId: true,
        department: true,
        needsReviewReason: true,
      },
    });
    if (!route) throw new NotFoundException('Lead delivery route not found');
    await this.prisma.$transaction([
      this.prisma.leadDeliveryRoute.updateMany({
        where: { id: route.id, tenantId: scope.tenantId },
        data: {
          needsReview: false,
          needsReviewAt: null,
          needsReviewReason: null,
        },
      }),
      this.prisma.auditLog.create({
        data: {
          tenantId: scope.tenantId,
          userId,
          action: 'lead_delivery_route.review_cleared',
          resource: 'lead_delivery_route',
          resourceId: route.id,
          metadata: {
            locationId: route.locationId,
            department: route.department,
            reason: route.needsReviewReason,
          },
        },
      }),
    ]);
    return { routeId: route.id, needsReview: false };
  }
}
