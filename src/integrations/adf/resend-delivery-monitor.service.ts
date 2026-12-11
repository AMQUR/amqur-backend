import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../../prisma/prisma.service';
import { MetricsService } from '../../observability/metrics.service';
import { OpsStateStore } from '../../observability/ops-state.store';
import { LeadDeliveryService } from './lead-delivery.service';
import { LeadDeliveryEnv, readLeadDeliveryEnv } from './lead-delivery-gates';
import {
  FetchLike,
  RESEND_API_ORIGIN,
  resendEmailIdFromStatus,
} from './transports/resend.transport';

import { signalFromResendLastEvent } from './provider-events';

const WATCH_WINDOW_MS = 72 * 60 * 60 * 1000;
const BATCH = 25;
const HOUR_MS = 60 * 60 * 1000;

/** OpsState key the watchdog reads: { state: 'ok' | 'unauthorized', httpStatus }. */
export const RESEND_MONITOR_STATE_KEY = 'resend.delivery_monitor';
export type ResendMonitorState = 'ok' | 'unauthorized';

/**
 * Delivery, bounce and failure monitoring for lead mail accepted by Resend — the FALLBACK to
 * the signed webhook (resend-webhook.service.ts). Every few minutes it asks Resend for the
 * last event of each recently ACCEPTED live delivery and records DELIVERED or FAILED (typed)
 * through the same state machine the webhook uses. When the key cannot read status (401/403)
 * nothing is promoted: the delivery stays ACCEPTED and is shown as "receipt unknown". "Delivered" means the recipient's mail server took the message;
 * it is NOT evidence that a CRM created a lead. Needs an API key allowed to read emails.
 */
@Injectable()
export class ResendDeliveryMonitorService {
  private readonly logger = new Logger(ResendDeliveryMonitorService.name);
  /** Last state published and when — so a steady state is written/logged hourly, not per sweep. */
  private published: { state: ResendMonitorState; at: number } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly deliveries: LeadDeliveryService,
    private readonly metrics: MetricsService,
    private readonly opsState: OpsStateStore,
  ) {}

  /** Returns true when this call published (state changed, or the hourly refresh is due). */
  private async publish(
    state: ResendMonitorState,
    httpStatus: number,
    now: Date,
  ): Promise<boolean> {
    const last = this.published;
    const due =
      !last ||
      last.state !== state ||
      (state !== 'ok' && now.getTime() - last.at >= HOUR_MS);
    if (!due) return false;
    this.published = { state, at: now.getTime() };
    await this.opsState
      .set(RESEND_MONITOR_STATE_KEY, { state, httpStatus }, now)
      .catch(() => undefined);
    return true;
  }

  @Cron(CronExpression.EVERY_5_MINUTES)
  async tick(): Promise<void> {
    if (process.env.OUTBOX_PROCESSOR_ENABLED === 'false') return;
    try {
      await this.poll();
    } catch {
      this.logger.warn('resend delivery monitor sweep failed');
    }
  }

  async poll(
    env: LeadDeliveryEnv = readLeadDeliveryEnv(),
    fetchImpl: FetchLike = fetch as unknown as FetchLike,
    now: Date = new Date(),
  ): Promise<{ checked: number; delivered: number; bounced: number }> {
    const out = { checked: 0, delivered: 0, bounced: 0 };
    if (!env.resendApiKey) return out;
    const rows = await this.prisma.leadDelivery.findMany({
      where: {
        status: 'ACCEPTED',
        providerName: 'resend',
        deliveryMode: 'live',
        acceptedAt: { gte: new Date(now.getTime() - WATCH_WINDOW_MS) },
      },
      // Least recently checked first: mail that stays in flight goes to the back of the queue
      // instead of holding the head of every batch for the whole watch window.
      orderBy: [
        { providerCheckedAt: { sort: 'asc', nulls: 'first' } },
        { acceptedAt: 'asc' },
      ],
      take: BATCH,
      select: {
        id: true,
        tenantId: true,
        status: true,
        providerRawStatus: true,
      },
    });
    const rotate = (id: string) =>
      this.prisma.leadDelivery
        .updateMany({
          where: { id, status: 'ACCEPTED' },
          data: { providerCheckedAt: now },
        })
        .catch(() => undefined);
    for (const row of rows) {
      const emailId = resendEmailIdFromStatus(row.providerRawStatus);
      if (!emailId) {
        await rotate(row.id);
        continue;
      }
      let res: Awaited<ReturnType<FetchLike>>;
      try {
        res = await fetchImpl(`${RESEND_API_ORIGIN}/emails/${emailId}`, {
          method: 'GET',
          headers: { Authorization: `Bearer ${env.resendApiKey}` },
          signal: AbortSignal.timeout(10_000),
        });
      } catch {
        this.metrics.increment('adf.delivery.monitor_error');
        await rotate(row.id);
        continue;
      }
      if (res.status === 401 || res.status === 403) {
        // A send-only key cannot read message status. Sending still works; monitoring does not.
        // Said once an hour here; the ops watchdog raises it as its own condition.
        this.metrics.increment('adf.delivery.monitor_unauthorized');
        if (await this.publish('unauthorized', res.status, now))
          this.logger.warn(
            'resend delivery monitor: API key cannot read email status (needs full access); delivery monitoring is unavailable',
          );
        return out;
      }
      if (res.status === 429) return out;
      await rotate(row.id);
      if (res.status !== 200) {
        this.metrics.increment('adf.delivery.monitor_error');
        continue;
      }
      await this.publish('ok', 200, now);
      out.checked++;
      const body = (await res.json().catch(() => null)) as {
        last_event?: unknown;
      } | null;
      const event = typeof body?.last_event === 'string' ? body.last_event : '';
      // Same mapping and same state machine as a signed webhook event (provider-events.ts).
      const signal = signalFromResendLastEvent(event);
      if (!signal || signal.kind === 'sent') continue;
      const outcome = signal.kind === 'delivered' ? 'delivered' : 'bounced';
      const eventId = `resend:${emailId}:${event}`;
      const rawStatus = `resend_${event} email_id=${emailId}`;
      const moved =
        event === 'delivered' || event === 'bounced'
          ? await this.deliveries
              .recordProviderOutcome(row, outcome, eventId, rawStatus)
              .catch(() => false)
          : await this.deliveries
              .recordProviderSignal(row, signal, {
                source: 'poll',
                providerEventId: eventId,
                rawStatus,
              })
              .then((r) => r === 'applied')
              .catch(() => false);
      if (!moved || signal.kind === 'delayed') continue;
      if (outcome === 'delivered') out.delivered++;
      else {
        out.bounced++;
        this.logger.warn(
          `lead delivery ${row.id} ${event} at the mail provider; operator action needed`,
        );
      }
    }
    return out;
  }
}
