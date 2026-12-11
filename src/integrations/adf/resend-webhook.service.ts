import {
  BadRequestException,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { MetricsService } from '../../observability/metrics.service';
import { OpsStateStore } from '../../observability/ops-state.store';
import { LeadDeliveryService } from './lead-delivery.service';
import {
  normalizeResendEvent,
  parseWebhookSecrets,
  ProviderSignal,
  RESEND_PROVIDER,
  RESEND_WEBHOOK_SECRET_ENV,
  signalFromStored,
  storedDetailCode,
  verifySvixSignature,
} from './provider-events';

/** OpsState key: when the last SIGNED webhook event arrived ({ eventType }). */
export const RESEND_WEBHOOK_STATE_KEY = 'resend.webhook_last_event';

/** applied | noop | ignored | pending | unmatched | unsupported (+ received while in flight). */
export type WebhookEventOutcome =
  | 'received'
  | 'applied'
  | 'noop'
  | 'ignored'
  | 'pending'
  | 'unmatched'
  | 'unsupported';

export type WebhookReceipt = {
  ok: true;
  duplicate: boolean;
  outcome: WebhookEventOutcome | 'duplicate';
};

const RETRY_WINDOW_MS = 24 * 60 * 60 * 1000;
const RETRY_MAX_ATTEMPTS = 12;
const RETRY_BATCH = 50;

type StoredEvent = {
  id: string;
  eventId: string;
  eventType: string;
  providerMessageId: string | null;
  detailCode: string | null;
  occurredAt: Date | null;
};

/**
 * Signed Resend webhook intake. Order matters and never changes:
 *   1. no signing secret configured → 503 `not_configured` (nothing is ever processed unsigned);
 *   2. verify the Svix signature over the RAW body + timestamp tolerance → 401 otherwise;
 *   3. persist the event id (unique) → a replay is acknowledged and ignored;
 *   4. reconcile through LeadDeliveryService.recordProviderSignal.
 * Only ids, types and codes are stored or logged — never a recipient, subject or body.
 */
@Injectable()
export class ResendWebhookService {
  private readonly logger = new Logger(ResendWebhookService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly deliveries: LeadDeliveryService,
    private readonly metrics: MetricsService,
    private readonly opsState: OpsStateStore,
  ) {}

  async receive(input: {
    rawBody?: Buffer;
    id?: string;
    timestamp?: string;
    signature?: string;
    now?: Date;
    env?: Record<string, string | undefined>;
  }): Promise<WebhookReceipt> {
    const now = input.now ?? new Date();
    const secrets = parseWebhookSecrets(
      (input.env ?? process.env)[RESEND_WEBHOOK_SECRET_ENV],
    );
    if (secrets.length === 0) {
      this.metrics.increment('adf.webhook.not_configured');
      throw new ServiceUnavailableException({
        reason: 'not_configured',
        message: `Provider webhook intake is not configured (${RESEND_WEBHOOK_SECRET_ENV}).`,
      });
    }
    const rawBody = input.rawBody;
    if (!rawBody || rawBody.length === 0) {
      // Fail closed: a signature can only be checked against the bytes that were sent.
      this.metrics.increment('adf.webhook.rejected.raw_body_unavailable');
      throw new BadRequestException({ reason: 'raw_body_unavailable' });
    }
    const verified = verifySvixSignature({
      rawBody,
      id: input.id,
      timestamp: input.timestamp,
      signature: input.signature,
      secrets,
      nowSeconds: Math.floor(now.getTime() / 1000),
    });
    if (!verified.ok) {
      this.metrics.increment(`adf.webhook.rejected.${verified.reason}`);
      this.logger.warn(`resend webhook rejected reason=${verified.reason}`);
      throw new UnauthorizedException({ reason: verified.reason });
    }
    let body: unknown;
    try {
      body = JSON.parse(rawBody.toString('utf8'));
    } catch {
      throw new BadRequestException({ reason: 'invalid_json' });
    }
    const event = normalizeResendEvent(body);
    const eventId = input.id as string;
    let row: StoredEvent;
    try {
      row = await this.prisma.providerWebhookEvent.create({
        data: {
          provider: RESEND_PROVIDER,
          eventId,
          eventType: event.eventType,
          providerMessageId: event.emailId,
          outcome: 'received',
          detailCode: storedDetailCode(event.signal),
          retryable:
            event.signal?.kind === 'failed' ? event.signal.retryable : false,
          occurredAt: event.occurredAt,
          receivedAt: now,
        },
      });
    } catch (e) {
      if (
        e instanceof Prisma.PrismaClientKnownRequestError &&
        e.code === 'P2002'
      ) {
        // Replay (or a provider retry of an event already stored): acknowledged, not processed.
        this.metrics.increment('adf.webhook.duplicate');
        return { ok: true, duplicate: true, outcome: 'duplicate' };
      }
      throw e;
    }
    this.metrics.increment('adf.webhook.received');
    await this.opsState
      .set(RESEND_WEBHOOK_STATE_KEY, { eventType: event.eventType }, now)
      .catch(() => undefined);
    const outcome = await this.reconcile(row, event.signal);
    this.logger.log(
      `resend webhook event=${event.eventType} outcome=${outcome} key=${verified.secretIndex}`,
    );
    return { ok: true, duplicate: false, outcome };
  }

  /** Apply one stored event; whatever happens the row records how it ended. Never throws. */
  private async reconcile(
    row: StoredEvent,
    signal: ProviderSignal | null,
  ): Promise<WebhookEventOutcome> {
    let outcome: WebhookEventOutcome;
    let match: { id: string; tenantId: string } | null = null;
    try {
      if (!signal) outcome = 'unsupported';
      else if (!row.providerMessageId) outcome = 'unmatched';
      else {
        match = await this.prisma.leadDelivery.findFirst({
          where: {
            providerName: RESEND_PROVIDER,
            OR: [
              { providerEmailId: row.providerMessageId },
              // Deliveries accepted before the lookup column existed.
              {
                providerEmailId: null,
                providerRawStatus: {
                  contains: `email_id=${row.providerMessageId}`,
                },
              },
            ],
          },
          orderBy: { createdAt: 'desc' },
          select: { id: true, tenantId: true },
        });
        if (!match) outcome = 'unmatched';
        else
          outcome = await this.deliveries.recordProviderSignal(match, signal, {
            source: 'webhook',
            providerEventId: row.eventId,
            at: row.occurredAt,
            rawStatus: `resend_${row.eventType.replace(/^email\./, '')} email_id=${row.providerMessageId}`,
          });
      }
    } catch {
      // e.g. the delivery's outbox job is mid-flight. The event is stored; the sweep retries.
      outcome = 'pending';
    }
    // An id nobody here sent (another product on the same provider account, or a message from
    // before this deployment) is not an error: it is stored and counted.
    this.metrics.increment(`adf.webhook.outcome.${outcome}`);
    await this.prisma.providerWebhookEvent
      .update({
        where: { id: row.id },
        data: {
          outcome,
          processedAt: new Date(),
          ...(match ? { tenantId: match.tenantId, deliveryId: match.id } : {}),
        },
      })
      .catch(() => undefined);
    return outcome;
  }

  @Cron(CronExpression.EVERY_5_MINUTES)
  async retryTick(): Promise<void> {
    if (process.env.OUTBOX_PROCESSOR_ENABLED === 'false') return;
    try {
      await this.retryUnsettled();
    } catch {
      this.logger.warn('resend webhook retry sweep failed');
    }
  }

  /**
   * Events that arrived before their delivery was ready (the acceptance write had not
   * committed) or that matched nothing yet get another pass for 24 h. Signature and replay
   * checks already happened when the event was stored.
   */
  async retryUnsettled(now: Date = new Date()): Promise<number> {
    const rows = await this.prisma.providerWebhookEvent.findMany({
      where: {
        provider: RESEND_PROVIDER,
        outcome: { in: ['pending', 'unmatched', 'received'] },
        providerMessageId: { not: null },
        receivedAt: { gte: new Date(now.getTime() - RETRY_WINDOW_MS) },
        attempts: { lt: RETRY_MAX_ATTEMPTS },
      },
      orderBy: { receivedAt: 'asc' },
      take: RETRY_BATCH,
    });
    let settled = 0;
    for (const row of rows) {
      await this.prisma.providerWebhookEvent
        .update({ where: { id: row.id }, data: { attempts: { increment: 1 } } })
        .catch(() => undefined);
      const outcome = await this.reconcile(
        row,
        signalFromStored(row.eventType, row.detailCode),
      );
      if (outcome !== 'pending' && outcome !== 'unmatched') settled++;
    }
    return settled;
  }
}
