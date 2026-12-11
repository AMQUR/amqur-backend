import { AdapterScope, CapabilityStatus } from '../adapters/crm-adapter';
import {
  BaseCrmConnector,
  CapabilityMatrix,
  CONNECTOR_OPERATIONS,
  ConnectorOperation,
  ConnectorResult,
  LeadIngestData,
  LeadIngestInput,
  receipt,
  ReceiptStatus,
  ReconcileData,
  unsupported,
} from './crm-connector';

export const ADF_EMAIL_KEY = 'adf_email';

/** Staff-safe projection of one ADF delivery (no destination, no customer contact data). */
export type AdfDeliveryView = {
  id: string;
  status: string;
  deliveryMode: string | null;
  providerName: string | null;
  providerMessageId: string | null;
  crmRecordRef: string | null;
  blockedReason: string | null;
  lastErrorCode: string | null;
};

/** Narrow ports onto the existing ADF delivery module (src/integrations/adf — not owned here). */
export type AdfLeadPorts = {
  enqueue(
    tenantId: string,
    leadId: string,
  ): Promise<
    | { status: 'enqueued' | 'exists'; deliveryId: string }
    | { status: 'skipped'; reason: string }
  >;
  deliveryById(tenantId: string, id: string): Promise<AdfDeliveryView | null>;
  latestForLead(
    tenantId: string,
    leadId: string,
  ): Promise<AdfDeliveryView | null>;
  /** Is ADF delivery usable for this rooftop right now, and on which evidence tier? */
  readiness(
    scope: AdapterScope,
  ): Promise<{ status: CapabilityStatus; reason: string | null }>;
};

const STATUS_MAP: Record<string, { status: ReceiptStatus; reason?: string }> = {
  QUEUED: { status: 'QUEUED' },
  SENT: { status: 'SENT' },
  ACCEPTED: { status: 'ACCEPTED' },
  DELIVERED: { status: 'DELIVERED' },
  // The CRM parsed the e-mail but returned no record reference: delivered, not matched.
  CRM_PARSED: { status: 'DELIVERED', reason: 'crm_parsed_no_record_reference' },
  CRM_MATCHED: { status: 'CRM_MATCHED' },
  CRM_REJECTED: { status: 'FAILED', reason: 'crm_rejected' },
  FAILED: {
    status: 'FAILED',
    reason: 'transport_failed_retry_owned_by_outbox',
  },
  DEAD: { status: 'FAILED', reason: 'delivery_dead_operator_replay_only' },
  BLOCKED: { status: 'BLOCKED' },
};

const NOT_ADF =
  'not_possible_over_adf_email — one-way lead hand-off; needs the Tekion APC connector';

/**
 * ADF/XML e-mail as a CRM connector: the lead-ingestion path that works today.
 *
 * It wraps the existing delivery pipeline (gates, consent standing, outbox, Resend/SMTP
 * transport, provider monitor) and adds nothing to it. An e-mail hand-off can be verified up
 * to "provider accepted / delivered"; whether Tekion created a record is NOT observable from
 * here, so a receipt reaches CRM_MATCHED only when an operator's reconciliation recorded the
 * CRM's own reference. Every other operation is unsupported — e-mail cannot read a CRM.
 */
export class AdfEmailLeadConnector extends BaseCrmConnector {
  readonly key = ADF_EMAIL_KEY;
  readonly label = 'ADF/XML lead e-mail (one-way lead hand-off)';
  readonly requiresAuthorization = true;
  protected readonly evidence = 'adf_email';

  constructor(private readonly ports: AdfLeadPorts) {
    super();
  }

  async describe(scope: AdapterScope): Promise<CapabilityMatrix> {
    const out = {} as CapabilityMatrix;
    for (const op of CONNECTOR_OPERATIONS) out[op] = unsupported(op, NOT_ADF);
    const r = await this.ports.readiness(scope).catch(() => ({
      status: 'BLOCKED' as const,
      reason: 'adf_readiness_unavailable',
    }));
    out['lead.ingest'] = {
      operation: 'lead.ingest',
      supported: true,
      requiresScope: null,
      status: r.status,
      reason:
        r.reason ??
        (r.status === 'LIVE VERIFIED'
          ? 'verified_to_provider_accepted_only — CRM record creation is not observable by e-mail'
          : null),
    };
    return out;
  }

  private view(
    op: ConnectorOperation,
    key: string,
    d: AdfDeliveryView,
  ): ReturnType<typeof receipt> {
    const m = STATUS_MAP[d.status] ?? {
      status: 'UNCERTAIN' as const,
      reason: `unknown_delivery_status:${d.status}`,
    };
    const label: CapabilityStatus =
      m.status === 'BLOCKED'
        ? 'BLOCKED'
        : d.deliveryMode === 'live'
          ? 'LIVE VERIFIED'
          : d.deliveryMode === 'sandbox'
            ? 'SANDBOX VERIFIED'
            : 'NOT TESTED';
    return receipt(this.key, op, key, {
      status: m.status,
      statusLabel: label,
      evidenceSource: `adf_email:${d.providerName ?? 'no_transport_yet'}:delivery:${d.id}`,
      // The CRM's reference when reconciled; otherwise the mail provider's message id.
      providerReference: d.crmRecordRef ?? d.providerMessageId,
      reason: m.reason ?? d.blockedReason ?? d.lastErrorCode ?? null,
    });
  }

  async ingestLead(
    scope: AdapterScope,
    input: LeadIngestInput,
  ): Promise<ConnectorResult<LeadIngestData>> {
    const op = 'lead.ingest' as const;
    const blocked = (reason: string): ConnectorResult<LeadIngestData> => ({
      receipt: receipt(this.key, op, input.idempotencyKey, {
        status: 'BLOCKED',
        statusLabel: 'BLOCKED',
        evidenceSource: this.evidence,
        reason,
      }),
      data: null,
    });
    // ADF delivers an EXISTING AMQUR lead; it never creates one (lead creation is owned
    // elsewhere and carries consent, dedupe and the test-traffic marker).
    if (!input.leadId) return blocked('adf_requires_existing_amqur_lead');
    const r = await this.ports.enqueue(scope.tenantId, input.leadId);
    if (r.status === 'skipped') return blocked(`adf_${r.reason}`);
    const d = await this.ports.deliveryById(scope.tenantId, r.deliveryId);
    if (!d)
      return {
        receipt: receipt(this.key, op, input.idempotencyKey, {
          status: 'QUEUED',
          statusLabel: 'NOT TESTED',
          evidenceSource: `adf_email:delivery:${r.deliveryId}`,
        }),
        data: {
          providerLeadId: null,
          providerCustomerId: null,
          duplicate: false,
        },
      };
    return {
      receipt: this.view(op, input.idempotencyKey, d),
      data: {
        // Only a reconciled CRM reference is a CRM lead id; a mail message id is not.
        providerLeadId: d.crmRecordRef,
        providerCustomerId: null,
        duplicate: r.status === 'exists',
      },
    };
  }

  /** Read-back = the delivery row's current state. `idempotencyKey` is the AMQUR lead id. */
  async reconcile(
    scope: AdapterScope,
    operation: ConnectorOperation,
    idempotencyKey: string,
  ): Promise<ConnectorResult<ReconcileData>> {
    if (operation !== 'lead.ingest')
      return super.reconcile(scope, operation, idempotencyKey);
    const leadId = idempotencyKey.replace(/^adf:/, '');
    const d = await this.ports.latestForLead(scope.tenantId, leadId);
    if (!d)
      return {
        receipt: receipt(this.key, operation, idempotencyKey, {
          status: 'FAILED',
          statusLabel: 'NOT TESTED',
          evidenceSource: this.evidence,
          reason: 'no_delivery_for_lead',
        }),
        data: { outcome: 'NOT_FOUND' },
      };
    const r = this.view(operation, idempotencyKey, d);
    return {
      receipt: r,
      data: {
        outcome: ['ACCEPTED', 'DELIVERED', 'CRM_MATCHED'].includes(r.status)
          ? 'FOUND'
          : 'UNKNOWN',
      },
    };
  }
}
