import { Module } from '@nestjs/common';
import { SecretVaultService } from './core/secret-vault.service';
import { CircuitBreakerService } from './core/circuit-breaker.service';
import { OutboxService } from './core/outbox.service';
import { OutboxProcessorService } from './core/outbox-processor.service';
import { TekionProvider } from './tekion/tekion.provider';
import { VAutoFeedProvider } from './vauto/vauto-feed.provider';
import { InventoryIngestionService } from './vauto/inventory-ingestion.service';
import { VAutoSftpIngestionService } from './vauto/vauto-sftp-ingestion.service';
import { TekionCrmWritebackService } from './tekion/tekion-crm-writeback.service';
import { IntegrationsHealthController } from './integrations-health.controller';
import { WebhookInboxService } from './core/webhook-inbox.service';
import { MetaLeadsWebhookController } from './meta/meta-leads-webhook.controller';
import { MetaLeadsWebhookService } from './meta/meta-leads-webhook.service';
import { InventoryFeedModule } from '../inventory-feed/inventory-feed.module';
import { InventoryModule } from '../inventory/inventory.module';
import { NormalizedInventoryHttpProvider } from './normalized-inventory/normalized-inventory-http.provider';
import { CrmSyncService } from './crm/crm-sync.service';
import { LeadsModule } from '../leads/leads.module';
import { MetaGraphLeadClientService } from './meta/meta-graph-lead.client';
import { MetaLeadsInboxProcessor } from './meta/meta-leads-inbox.processor';
import { FeatureFlagsModule } from '../feature-flags/feature-flags.module';
import { InventoryReconciliationModule } from '../inventory-reconciliation/inventory-reconciliation.module';
import { LeadDeliveryService } from './adf/lead-delivery.service';
import { LeadAppointmentUpdateService } from './adf/lead-appointment-update.service';
import { LeadDeliveryRouteService } from './adf/lead-delivery-route.service';
import { LeadDeliveryOpsController } from './adf/lead-delivery-ops.controller';
import { SandboxSinkTransport } from './adf/transports/sandbox-sink.transport';
import { SmtpLeadTransport } from './adf/transports/smtp.transport';
import { ResendLeadTransport } from './adf/transports/resend.transport';
import { ResendDeliveryMonitorService } from './adf/resend-delivery-monitor.service';
// closure-delivery: signed provider webhook + delivery diagnostics
import { ResendWebhookController } from './adf/resend-webhook.controller';
import { ResendWebhookService } from './adf/resend-webhook.service';
import { DeliveryDiagnosticsController } from './adf/delivery-diagnostics.controller';
import { DeliveryDiagnosticsService } from './adf/delivery-diagnostics.service';

@Module({
  imports: [
    InventoryFeedModule,
    InventoryModule,
    LeadsModule,
    FeatureFlagsModule,
    InventoryReconciliationModule,
  ],
  controllers: [
    IntegrationsHealthController,
    MetaLeadsWebhookController,
    LeadDeliveryOpsController,
    ResendWebhookController,
    DeliveryDiagnosticsController,
  ],
  providers: [
    SecretVaultService,
    CircuitBreakerService,
    OutboxService,
    OutboxProcessorService,
    WebhookInboxService,
    MetaLeadsWebhookService,
    MetaGraphLeadClientService,
    MetaLeadsInboxProcessor,
    TekionProvider,
    VAutoFeedProvider,
    NormalizedInventoryHttpProvider,
    InventoryIngestionService,
    VAutoSftpIngestionService,
    TekionCrmWritebackService,
    SandboxSinkTransport,
    SmtpLeadTransport,
    ResendLeadTransport,
    ResendDeliveryMonitorService,
    LeadDeliveryRouteService,
    LeadDeliveryService,
    LeadAppointmentUpdateService,
    CrmSyncService,
    ResendWebhookService,
    DeliveryDiagnosticsService,
  ],
  exports: [
    SecretVaultService,
    CircuitBreakerService,
    OutboxService,
    OutboxProcessorService,
    WebhookInboxService,
    TekionProvider,
    VAutoFeedProvider,
    NormalizedInventoryHttpProvider,
    InventoryIngestionService,
    VAutoSftpIngestionService,
    TekionCrmWritebackService,
    CrmSyncService,
    MetaLeadsInboxProcessor,
    SandboxSinkTransport,
    LeadDeliveryRouteService,
    LeadDeliveryService,
    LeadAppointmentUpdateService,
  ],
})
export class IntegrationsModule {}
