import { Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { CrmSyncStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { OutboxService } from '../core/outbox.service';
import {
  OutboxProcessorService,
  PermanentOutboxError,
} from '../core/outbox-processor.service';
import { FeatureFlagsService } from '../../feature-flags/feature-flags.service';
import { TekionProvider } from '../tekion/tekion.provider';
import { TekionCrmWritebackService } from '../tekion/tekion-crm-writeback.service';
import {
  resolveTekionCapabilities,
  TekionConnectionConfig,
} from '../tekion/tekion.capabilities';
import { MetricsService } from '../../observability/metrics.service';
import { LeadDeliveryService } from '../adf/lead-delivery.service';
import { LeadAppointmentUpdateService } from '../adf/lead-appointment-update.service';

export type CrmGate =
  | { open: true; provider: 'TEKION'; connectionId: string }
  | {
      open: false;
      reason:
        | 'flag_off'
        | 'no_connection'
        | 'not_live_ready'
        | 'contract_unverified'
        | 'client_not_implemented'
        | 'capability_not_granted';
    };

/**
 * What `onLeadChanged` actually put in motion. `queued` means a durable job or delivery row
 * exists for at least one route — it is NOT delivery and NOT a CRM record. Callers use it to
 * decide whether a customer may be told the request is on its way.
 */
export type LeadRouteOutcome = {
  queued: boolean;
  routes: Array<'tekion' | 'webhook' | 'adf'>;
};

/** A delivery row in one of these states is still moving (or has arrived). */
const DELIVERY_IN_MOTION: ReadonlySet<string> = new Set([
  'QUEUED',
  'SENT',
  'ACCEPTED',
  'DELIVERED',
  'CRM_PARSED',
  'CRM_MATCHED',
]);

/**
 * Provider-agnostic CRM writeback entry point. Business code calls onLeadChanged /
 * onAppointmentChanged; this service decides — via capability gates — whether a durable
 * outbox job is created. Disabled providers produce NO job and NO fake sync state.
 */
@Injectable()
export class CrmSyncService implements OnModuleInit {
  private readonly logger = new Logger(CrmSyncService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly outbox: OutboxService,
    private readonly processor: OutboxProcessorService,
    private readonly flags: FeatureFlagsService,
    private readonly tekion: TekionProvider,
    private readonly writeback: TekionCrmWritebackService,
    private readonly metrics: MetricsService,
    private readonly leadDelivery: LeadDeliveryService,
    @Optional()
    private readonly appointmentUpdates?: LeadAppointmentUpdateService,
  ) {}

  onModuleInit() {
    this.processor.registerHandler('crm.tekion.lead-sync', async (p, m) => {
      if (typeof p.leadId !== 'string')
        throw new PermanentOutboxError('bad_payload');
      await this.writeback.syncLead(m.tenantId, p.leadId);
    });
    this.processor.registerHandler('appointment.requested', async (p, m) => {
      // Staff see every request in Command Center from the DB. External delivery happens only
      // when a destination is configured; otherwise the event is closed with an honest note.
      const url = process.env.CRM_WEBHOOK_URL?.trim();
      if (!url) return { note: 'no_external_destination_configured' };
      await this.outbox.enqueue({
        tenantId: m.tenantId,
        topic: 'crm.webhook',
        idempotencyKey: `crm-webhook:appointment:${String(p.appointmentId)}`,
        payload: { event: 'APPOINTMENT_REQUESTED', ...p },
      });
      return { note: 'forwarded_to_crm_webhook' };
    });
  }

  async tekionGate(
    tenantId: string,
    locationId?: string | null,
  ): Promise<CrmGate> {
    const flags = await this.flags.resolve(tenantId, locationId);
    if (flags.tekionIntegration !== true)
      return { open: false, reason: 'flag_off' };
    const conn = await this.prisma.integrationConnection.findFirst({
      where: {
        tenantId,
        provider: 'TEKION',
        capability: 'crm',
        OR: locationId
          ? [{ locationId }, { locationId: null }]
          : [{ locationId: null }],
      },
      orderBy: { updatedAt: 'desc' },
    });
    if (!conn || !conn.enabled) return { open: false, reason: 'no_connection' };
    if (!conn.liveReady) return { open: false, reason: 'not_live_ready' };
    const caps = resolveTekionCapabilities(
      conn.config as TekionConnectionConfig,
    );
    if (!caps.crmLeadCreateOrUpdate)
      return { open: false, reason: 'contract_unverified' };
    if (!this.tekion.isLiveConfigured())
      return { open: false, reason: 'client_not_implemented' };
    return { open: true, provider: 'TEKION', connectionId: conn.id };
  }

  async onLeadChanged(
    tenantId: string,
    locationId: string | null | undefined,
    leadId: string,
    event: 'lead.created' | 'lead.updated',
  ): Promise<LeadRouteOutcome> {
    const routes: LeadRouteOutcome['routes'] = [];
    // Test traffic (docs/TEST_TRAFFIC.md) never reaches a store's CRM: no Tekion job and no
    // CRM webhook. The ADF path below still records a delivery row for it, which is BLOCKED
    // `synthetic_test_traffic` unless its test run names an allow-listed test destination.
    const traffic = await this.prisma.lead.findFirst({
      where: { id: leadId, tenantId },
      select: { isSynthetic: true },
    });
    if (traffic?.isSynthetic) {
      this.metrics.increment('crm.synthetic_lead_not_routed');
      try {
        const r = await this.leadDelivery.enqueueForLead(tenantId, leadId);
        if (r.status === 'enqueued') routes.push('adf');
      } catch {
        this.metrics.increment('adf.delivery.enqueue_error');
      }
      return { queued: routes.length > 0, routes };
    }
    const gate = await this.tekionGate(tenantId, locationId);
    if (gate.open) {
      await this.prisma.lead.updateMany({
        where: { id: leadId, tenantId },
        data: { crmSyncStatus: CrmSyncStatus.PENDING },
      });
      await this.outbox.enqueue({
        tenantId,
        topic: 'crm.tekion.lead-sync',
        idempotencyKey: `tekion-lead:${leadId}:${event}:${Math.floor(Date.now() / 60_000)}`,
        payload: { leadId },
      });
      this.metrics.increment('crm.tekion.enqueued');
      routes.push('tekion');
    } else {
      this.metrics.increment(`crm.tekion.gated.${gate.reason}`);
    }
    // Generic dealer CRM webhook (ADF/JSON receiver) — durable via outbox, signed when secret set.
    if (process.env.CRM_WEBHOOK_URL?.trim() && event === 'lead.created') {
      const lead = await this.prisma.lead.findFirst({
        where: { id: leadId, tenantId },
        select: {
          id: true,
          firstName: true,
          lastName: true,
          phone: true,
          email: true,
          interestedVin: true,
          stage: true,
          score: true,
          source: true,
          nextBestAction: true,
        },
      });
      if (lead) {
        await this.outbox.enqueue({
          tenantId,
          topic: 'crm.webhook',
          idempotencyKey: `crm-webhook:lead:${leadId}`,
          payload: {
            event: 'LEAD_CREATED',
            tenantId,
            locationId: locationId ?? null,
            lead,
          },
        });
        routes.push('webhook');
      }
    }
    // Per-rooftop ADF/XML delivery (docs/ADF_LEAD_DELIVERY.md). Off unless the rooftop's
    // `adfLeadDelivery` flag is on; idempotent per lead, so every lead change may call it.
    // A failure here must never break the customer's chat turn — the lead is already saved.
    try {
      const r = await this.leadDelivery.enqueueForLead(tenantId, leadId);
      if (r.status === 'enqueued') routes.push('adf');
      else if (r.status === 'exists') {
        // An earlier row that was blocked, rejected or has failed is not "on its way".
        const d = await this.prisma.leadDelivery.findFirst({
          where: { id: r.deliveryId, tenantId },
          select: { status: true },
        });
        if (d && DELIVERY_IN_MOTION.has(d.status)) routes.push('adf');
      }
    } catch {
      this.metrics.increment('adf.delivery.enqueue_error');
      this.logger.warn(`ADF lead delivery enqueue failed lead=${leadId}`);
    }
    // R8 (docs/ADF_LEAD_DELIVERY.md): the lead above never waits for an appointment. An
    // appointment is a SEPARATE update for the same lead, recorded only after the lead's own
    // delivery row exists — this picks up appointments linked to the lead after they were made.
    try {
      await this.appointmentUpdates?.syncLead(tenantId, leadId);
    } catch {
      this.metrics.increment('adf.appointment_update.sync_error');
      this.logger.warn(`ADF appointment update sync failed lead=${leadId}`);
    }
    return { queued: routes.length > 0, routes };
  }
}
