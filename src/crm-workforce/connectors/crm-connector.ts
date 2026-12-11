import {
  AdapterBlockedError,
  AdapterHealth,
  AdapterScope,
  blockedCapabilities,
  Capability,
  CapabilityStatus,
  CrmAdapter,
  CrmLeadRecord,
  CrmOperation,
  VerifyResult,
  WriteReceipt,
  WriteRequest,
} from '../adapters/crm-adapter';
import { Department, Provenance } from '../crm-workforce.types';

/**
 * CRM connector contract — an EXTENSION of `CrmAdapter`, not a second abstraction. A connector
 * is an adapter (it sits in the same registry and is driven by the same action pipeline) that
 * additionally exposes typed business operations, each returning an execution receipt.
 *
 * Tekion is the CRM system of record. Nothing here may be reported as done on the strength of
 * AMQUR having stored something: every receipt names its status from the distinct set below and
 * the source of the evidence for it.
 */
export type ConnectorOperation =
  | 'lead.ingest'
  | 'customer.lookup'
  | 'opportunity.lookup'
  | 'lead.status.sync'
  | 'task.create'
  | 'communication.draft'
  | 'appointment.request'
  | 'appointment.confirmation.read'
  | 'followup.hook';

export const CONNECTOR_OPERATIONS: readonly ConnectorOperation[] = [
  'lead.ingest',
  'customer.lookup',
  'opportunity.lookup',
  'lead.status.sync',
  'task.create',
  'communication.draft',
  'appointment.request',
  'appointment.confirmation.read',
  'followup.hook',
];

export const CONNECTOR_OPERATION_LABEL: Record<ConnectorOperation, string> = {
  'lead.ingest': 'Lead ingestion (push)',
  'customer.lookup': 'Customer lookup',
  'opportunity.lookup': 'Opportunity lookup',
  'lead.status.sync': 'Lead status synchronization',
  'task.create': 'Task creation',
  'communication.draft': 'Communication drafting (draft only)',
  'appointment.request': 'Appointment request',
  'appointment.confirmation.read': 'Appointment confirmation readback',
  'followup.hook': 'Follow-up workflow hook',
};

/** Every one of these is a DIFFERENT state; none of them is a synonym for "success". */
export type ReceiptStatus =
  | 'DRAFT'
  | 'REQUESTED'
  | 'QUEUED'
  | 'SENT'
  | 'ACCEPTED'
  | 'DELIVERED'
  | 'CRM_MATCHED'
  | 'CONFIRMED'
  | 'FAILED'
  | 'BLOCKED'
  | 'UNCERTAIN';

export const RECEIPT_STATUSES: readonly ReceiptStatus[] = [
  'DRAFT',
  'REQUESTED',
  'QUEUED',
  'SENT',
  'ACCEPTED',
  'DELIVERED',
  'CRM_MATCHED',
  'CONFIRMED',
  'FAILED',
  'BLOCKED',
  'UNCERTAIN',
];

export type ExecutionReceipt = {
  operation: ConnectorOperation;
  idempotencyKey: string;
  connectorKey: string;
  /** The provider's own reference. Null unless the provider issued one — never invented. */
  providerReference: string | null;
  status: ReceiptStatus;
  /** How far this connector's evidence goes for this operation (DEMO for the sandbox). */
  statusLabel: CapabilityStatus;
  /** Machine-readable reason; always set for FAILED, BLOCKED and UNCERTAIN. */
  reason: string | null;
  requestedAt: string;
  completedAt: string | null;
  /** Where the status comes from, e.g. "resend:accepted", "sandbox_crm (DEMO)". */
  evidenceSource: string;
  attempts: number;
  /**
   * Only on FAILED: the provider definitely did not act (refused before processing), so the
   * same idempotency key may be retried with backoff. Absent/false = do not retry.
   */
  retryable?: boolean;
};

export type CapabilityDescriptor = {
  operation: ConnectorOperation;
  supported: boolean;
  /** The scope / endpoint family that must be granted before this can run; null when none. */
  requiresScope: string | null;
  status: CapabilityStatus;
  /** The precise prerequisite when not usable; null when usable. */
  reason: string | null;
};

export type ConnectorResult<T> = { receipt: ExecutionReceipt; data: T | null };

export type CapabilityMatrix = Record<ConnectorOperation, CapabilityDescriptor>;

type Keyed = { idempotencyKey: string };

export type LeadIngestInput = Keyed & {
  /** AMQUR Lead id — connectors that deliver an existing lead (ADF e-mail) need it. */
  leadId?: string | null;
  department: Department;
  firstName?: string | null;
  lastName?: string | null;
  email?: string | null;
  phone?: string | null;
  vehicle?: {
    year?: number;
    make?: string;
    model?: string;
    vin?: string;
  } | null;
  notes?: string | null;
};
export type LeadIngestData = {
  providerLeadId: string | null;
  providerCustomerId: string | null;
  /** True when the CRM already held this person and no second customer was created. */
  duplicate: boolean;
  /** Set on a partial failure: which halves of the write the CRM holds. */
  partial?: { customerCreated: boolean; opportunityCreated: boolean };
};

export type CustomerLookupInput = Keyed & {
  email?: string | null;
  phone?: string | null;
};
export type CrmCustomerRecord = Provenance & {
  firstName: string | null;
  lastName: string | null;
  /** True when more than one CRM customer matched; the caller must not pick one silently. */
  ambiguous: boolean;
};
export type CustomerLookupData = {
  found: boolean;
  customer: CrmCustomerRecord | null;
};

export type OpportunityLookupInput = Keyed & {
  customerSourceRecordId?: string | null;
  leadSourceRecordId?: string | null;
};
export type CrmOpportunityRecord = Provenance & {
  customerSourceRecordId: string | null;
  department: Department;
  crmStatus: string | null;
  assignedTo: string | null;
};
export type OpportunityLookupData = {
  found: boolean;
  opportunity: CrmOpportunityRecord | null;
};

export type LeadStatusSyncInput = Keyed & {
  leadSourceRecordId: string;
  /** Highest status sequence the caller has already applied; older reads are flagged stale. */
  knownSequence?: number | null;
};
export type LeadStatusSyncData = {
  crmStatus: string | null;
  sequence: number | null;
  asOf: string;
  /** The CRM returned a status older than one already applied; it must not be applied. */
  stale: boolean;
};

export type TaskCreateInput = Keyed & {
  leadSourceRecordId: string;
  department: Department;
  title: string;
  dueAt?: string | null;
};
export type TaskCreateData = { providerTaskId: string | null };

export type CommunicationDraftInput = Keyed & {
  leadSourceRecordId: string;
  channel: 'SMS' | 'EMAIL';
  body: string;
};
/** A draft is text held for a person. `sent` is a literal false: this operation never sends. */
export type CommunicationDraftData = {
  draftId: string | null;
  channel: 'SMS' | 'EMAIL';
  sent: false;
};

export type AppointmentRequestInput = Keyed & {
  leadSourceRecordId: string;
  department: Department;
  /** ISO instants the customer prefers. A request never reserves any of them. */
  preferredTimes: string[];
  notes?: string | null;
};
export type AppointmentRequestData = {
  providerRequestId: string | null;
  confirmed: false;
};

export type AppointmentConfirmationInput = Keyed & {
  providerRequestId: string;
};
export type AppointmentConfirmationData = {
  /** True ONLY from the scheduler's own readback. */
  confirmed: boolean;
  confirmedStart: string | null;
  schedulerStatus: string | null;
  asOf: string;
};

export type FollowUpHookInput = Keyed & {
  leadSourceRecordId: string;
  event: 'lead_created' | 'appointment_requested' | 'no_response' | 'task_due';
  payload?: Record<string, unknown>;
};
export type FollowUpHookData = { hookId: string | null };

export type ReconcileData = { outcome: 'FOUND' | 'NOT_FOUND' | 'UNKNOWN' };

export interface CrmConnector extends CrmAdapter {
  /** Per-tenant capability matrix. Never optimistic: unknown is BLOCKED or NOT TESTED. */
  describe(scope: AdapterScope): Promise<CapabilityMatrix>;
  ingestLead(
    scope: AdapterScope,
    input: LeadIngestInput,
  ): Promise<ConnectorResult<LeadIngestData>>;
  lookupCustomer(
    scope: AdapterScope,
    input: CustomerLookupInput,
  ): Promise<ConnectorResult<CustomerLookupData>>;
  lookupOpportunity(
    scope: AdapterScope,
    input: OpportunityLookupInput,
  ): Promise<ConnectorResult<OpportunityLookupData>>;
  syncLeadStatus(
    scope: AdapterScope,
    input: LeadStatusSyncInput,
  ): Promise<ConnectorResult<LeadStatusSyncData>>;
  createTask(
    scope: AdapterScope,
    input: TaskCreateInput,
  ): Promise<ConnectorResult<TaskCreateData>>;
  draftCommunication(
    scope: AdapterScope,
    input: CommunicationDraftInput,
  ): Promise<ConnectorResult<CommunicationDraftData>>;
  requestAppointment(
    scope: AdapterScope,
    input: AppointmentRequestInput,
  ): Promise<ConnectorResult<AppointmentRequestData>>;
  readAppointmentConfirmation(
    scope: AdapterScope,
    input: AppointmentConfirmationInput,
  ): Promise<ConnectorResult<AppointmentConfirmationData>>;
  followUpHook(
    scope: AdapterScope,
    input: FollowUpHookInput,
  ): Promise<ConnectorResult<FollowUpHookData>>;
  /**
   * Independent read-back for an operation whose outcome is unknown. It must not write. Only
   * a definite NOT_FOUND lets a caller retry, and only with the SAME idempotency key.
   */
  reconcile(
    scope: AdapterScope,
    operation: ConnectorOperation,
    idempotencyKey: string,
  ): Promise<ConnectorResult<ReconcileData>>;
}

export function isCrmConnector(a: CrmAdapter | null): a is CrmConnector {
  return !!a && typeof (a as Partial<CrmConnector>).describe === 'function';
}

export function receipt(
  connectorKey: string,
  operation: ConnectorOperation,
  idempotencyKey: string,
  p: {
    status: ReceiptStatus;
    statusLabel: CapabilityStatus;
    evidenceSource: string;
    providerReference?: string | null;
    reason?: string | null;
    requestedAt?: Date;
    completedAt?: Date | null;
    attempts?: number;
    retryable?: boolean;
  },
): ExecutionReceipt {
  const requestedAt = p.requestedAt ?? new Date();
  return {
    operation,
    idempotencyKey,
    connectorKey,
    providerReference: p.providerReference ?? null,
    status: p.status,
    statusLabel: p.statusLabel,
    reason: p.reason ?? null,
    requestedAt: requestedAt.toISOString(),
    completedAt:
      p.completedAt === null
        ? null
        : (p.completedAt ?? requestedAt).toISOString(),
    evidenceSource: p.evidenceSource,
    attempts: p.attempts ?? 1,
    ...(p.retryable ? { retryable: true } : {}),
  };
}

export function unsupported(
  operation: ConnectorOperation,
  reason: string,
  requiresScope: string | null = null,
): CapabilityDescriptor {
  return {
    operation,
    supported: false,
    requiresScope,
    status: 'BLOCKED',
    reason,
  };
}

/**
 * Shared base: every operation is BLOCKED until a subclass implements it, and the `CrmAdapter`
 * half is derived from the typed operations so the existing action pipeline keeps working.
 */
export abstract class BaseCrmConnector implements CrmConnector {
  abstract readonly key: string;
  abstract readonly label: string;
  abstract readonly requiresAuthorization: boolean;
  /** Evidence label stamped on receipts this connector cannot back with anything better. */
  protected abstract readonly evidence: string;

  abstract describe(scope: AdapterScope): Promise<CapabilityMatrix>;

  protected async blockedResult<T>(
    scope: AdapterScope,
    operation: ConnectorOperation,
    idempotencyKey: string,
  ): Promise<ConnectorResult<T>> {
    const d = (await this.describe(scope))[operation];
    return {
      receipt: receipt(this.key, operation, idempotencyKey, {
        status: 'BLOCKED',
        statusLabel: 'BLOCKED',
        evidenceSource: this.evidence,
        reason: d.reason ?? 'not_supported_by_this_connector',
      }),
      data: null,
    };
  }

  ingestLead(
    scope: AdapterScope,
    input: LeadIngestInput,
  ): Promise<ConnectorResult<LeadIngestData>> {
    return this.blockedResult(scope, 'lead.ingest', input.idempotencyKey);
  }
  lookupCustomer(
    scope: AdapterScope,
    input: CustomerLookupInput,
  ): Promise<ConnectorResult<CustomerLookupData>> {
    return this.blockedResult(scope, 'customer.lookup', input.idempotencyKey);
  }
  lookupOpportunity(
    scope: AdapterScope,
    input: OpportunityLookupInput,
  ): Promise<ConnectorResult<OpportunityLookupData>> {
    return this.blockedResult(
      scope,
      'opportunity.lookup',
      input.idempotencyKey,
    );
  }
  syncLeadStatus(
    scope: AdapterScope,
    input: LeadStatusSyncInput,
  ): Promise<ConnectorResult<LeadStatusSyncData>> {
    return this.blockedResult(scope, 'lead.status.sync', input.idempotencyKey);
  }
  createTask(
    scope: AdapterScope,
    input: TaskCreateInput,
  ): Promise<ConnectorResult<TaskCreateData>> {
    return this.blockedResult(scope, 'task.create', input.idempotencyKey);
  }
  draftCommunication(
    scope: AdapterScope,
    input: CommunicationDraftInput,
  ): Promise<ConnectorResult<CommunicationDraftData>> {
    return this.blockedResult(
      scope,
      'communication.draft',
      input.idempotencyKey,
    );
  }
  requestAppointment(
    scope: AdapterScope,
    input: AppointmentRequestInput,
  ): Promise<ConnectorResult<AppointmentRequestData>> {
    return this.blockedResult(
      scope,
      'appointment.request',
      input.idempotencyKey,
    );
  }
  readAppointmentConfirmation(
    scope: AdapterScope,
    input: AppointmentConfirmationInput,
  ): Promise<ConnectorResult<AppointmentConfirmationData>> {
    return this.blockedResult(
      scope,
      'appointment.confirmation.read',
      input.idempotencyKey,
    );
  }
  followUpHook(
    scope: AdapterScope,
    input: FollowUpHookInput,
  ): Promise<ConnectorResult<FollowUpHookData>> {
    return this.blockedResult(scope, 'followup.hook', input.idempotencyKey);
  }
  async reconcile(
    _scope: AdapterScope,
    operation: ConnectorOperation,
    idempotencyKey: string,
  ): Promise<ConnectorResult<ReconcileData>> {
    return {
      receipt: receipt(this.key, operation, idempotencyKey, {
        status: 'UNCERTAIN',
        statusLabel: 'BLOCKED',
        evidenceSource: this.evidence,
        reason: 'read_back_not_available',
      }),
      data: { outcome: 'UNKNOWN' },
    };
  }

  // ───────────────────────────── CrmAdapter half (existing action pipeline)

  /** Legacy operation map. Subclasses that can serve some of it override this. */
  capabilities(): Record<CrmOperation, Capability> {
    return blockedCapabilities('use_connector_capability_matrix');
  }
  async health(scope: AdapterScope): Promise<AdapterHealth> {
    const m = await this.describe(scope);
    const usable = Object.values(m).filter((d) => d.status !== 'BLOCKED');
    return usable.length
      ? { status: 'READY', reason: `${usable.length}_operations_usable` }
      : {
          status: 'BLOCKED',
          reason: m['lead.ingest'].reason ?? 'no_operation_usable',
        };
  }
  async listLeads(_scope: AdapterScope): Promise<CrmLeadRecord[]> {
    throw new AdapterBlockedError('lead.list', 'connector_does_not_list_leads');
  }
  /** The one legacy write a connector serves: creating a follow-up task. */
  async executeWrite(req: WriteRequest): Promise<WriteReceipt> {
    if (req.operation !== 'followup.task.create')
      throw new AdapterBlockedError(
        req.operation,
        'not_supported_by_this_connector',
      );
    const r = await this.createTask(req, {
      idempotencyKey: req.idempotencyKey,
      leadSourceRecordId: req.leadSourceRecordId,
      department: 'SALES',
      title: String(req.body ?? req.data?.title ?? 'Follow up'),
    });
    switch (r.receipt.status) {
      case 'BLOCKED':
        throw new AdapterBlockedError(
          req.operation,
          r.receipt.reason ?? 'blocked',
        );
      case 'UNCERTAIN':
        return {
          outcome: 'UNCERTAIN',
          detail: r.receipt.reason ?? 'result_unknown',
        };
      case 'FAILED':
        return {
          outcome: 'REJECTED',
          detail: r.receipt.reason ?? 'failed',
          permanent: !r.receipt.retryable,
        };
      default:
        return {
          outcome: 'ACCEPTED',
          externalRef: r.receipt.providerReference,
        };
    }
  }
  async verifyWrite(req: WriteRequest): Promise<VerifyResult> {
    if (req.operation !== 'followup.task.create')
      return { state: 'UNKNOWN', detail: 'not_supported_by_this_connector' };
    const r = await this.reconcile(req, 'task.create', req.idempotencyKey);
    if (r.data?.outcome === 'FOUND' && r.receipt.providerReference)
      return {
        state: 'VERIFIED',
        externalRef: r.receipt.providerReference,
        observedAt: r.receipt.completedAt ?? r.receipt.requestedAt,
      };
    if (r.data?.outcome === 'NOT_FOUND') return { state: 'NOT_FOUND' };
    return { state: 'UNKNOWN', detail: r.receipt.reason ?? 'unknown' };
  }
}
