import { isProductionTier } from '../../config/deployment-tier';
import { AdapterScope } from '../adapters/crm-adapter';
import { Department } from '../crm-workforce.types';
import {
  AppointmentConfirmationData,
  AppointmentConfirmationInput,
  AppointmentRequestData,
  AppointmentRequestInput,
  BaseCrmConnector,
  CapabilityMatrix,
  CommunicationDraftData,
  CommunicationDraftInput,
  CONNECTOR_OPERATIONS,
  ConnectorOperation,
  ConnectorResult,
  CustomerLookupData,
  CustomerLookupInput,
  FollowUpHookData,
  FollowUpHookInput,
  LeadIngestData,
  LeadIngestInput,
  LeadStatusSyncData,
  LeadStatusSyncInput,
  OpportunityLookupData,
  OpportunityLookupInput,
  receipt,
  ReceiptStatus,
  ReconcileData,
  TaskCreateData,
  TaskCreateInput,
  unsupported,
} from './crm-connector';

export const SANDBOX_CRM_KEY = 'sandbox_crm';
export const SANDBOX_EVIDENCE =
  'sandbox_crm (DEMO — synthetic CRM, not a dealership system)';

/** Thrown by an injected fault; the executor turns it into UNCERTAIN, never into a resend. */
export class SandboxTimeoutError extends Error {
  constructor(public readonly afterWrite: boolean) {
    super(afterWrite ? 'sandbox_timeout_after_write' : 'sandbox_timeout');
  }
}

/**
 * Fault injection, consumed once per matching call:
 *   timeout_before_write  — throws; the CRM holds nothing
 *   timeout_after_write   — the write lands, then the call throws (outcome unknown to caller)
 *   refuse_retryable      — FAILED + retryable (the CRM refused before processing)
 *   partial_failure       — lead.ingest only: customer created, opportunity not
 *   stale_status          — lead.status.sync only: returns the previous status (out of order)
 */
export type SandboxFault =
  | 'timeout_before_write'
  | 'timeout_after_write'
  | 'refuse_retryable'
  | 'partial_failure'
  | 'stale_status';

type Customer = {
  id: string;
  firstName: string | null;
  lastName: string | null;
  email: string | null;
  phone: string | null;
  createdAt: string;
};
type Opportunity = {
  id: string;
  customerId: string;
  department: Department;
  statuses: { status: string; sequence: number; at: string }[];
};
type Store = {
  customers: Map<string, Customer>;
  opportunities: Map<string, Opportunity>;
  tasks: Map<string, { id: string; leadId: string; title: string }>;
  drafts: Map<string, { id: string }>;
  appointments: Map<
    string,
    { id: string; preferredTimes: string[]; confirmedStart: string | null }
  >;
  hooks: Map<string, { id: string }>;
  /** idempotency key → provider reference of the effect it produced. */
  effects: Map<string, string>;
  seq: number;
};

const norm = (s?: string | null) => (s ?? '').trim().toLowerCase();
const digits = (s?: string | null) => (s ?? '').replace(/\D/g, '').slice(-10);

/**
 * Deterministic, isolated sandbox CRM for contract tests and the staging/demo environment.
 * It behaves like a real CRM where that matters — duplicates are detected, lookups miss,
 * calls time out, writes half-land, statuses arrive out of order — and every receipt it issues
 * is labelled DEMO. It is refused outright in the production tier.
 *
 * State is per (tenant, rooftop): one rooftop can never read another's records.
 */
export class SandboxCrmConnector extends BaseCrmConnector {
  readonly key = SANDBOX_CRM_KEY;
  readonly label = 'Sandbox CRM (DEMO — synthetic data)';
  readonly requiresAuthorization = false;
  protected readonly evidence = SANDBOX_EVIDENCE;

  private stores = new Map<string, Store>();
  private faults: { op: ConnectorOperation; fault: SandboxFault }[] = [];
  /** How many times each operation actually reached the "CRM" (for one-effect assertions). */
  calls: Partial<Record<ConnectorOperation, number>> = {};
  private clock: () => Date;

  constructor(clock: () => Date = () => new Date()) {
    super();
    this.clock = clock;
  }

  // ───────────────────────────── test / demo controls

  reset() {
    this.stores.clear();
    this.faults = [];
    this.calls = {};
  }
  inject(op: ConnectorOperation, fault: SandboxFault) {
    this.faults.push({ op, fault });
  }
  /** Demo-only: the "scheduler" confirms a requested appointment. */
  confirmAppointment(
    scope: AdapterScope,
    providerRequestId: string,
    startIso: string,
  ): boolean {
    const a = this.store(scope).appointments.get(providerRequestId);
    if (!a) return false;
    a.confirmedStart = startIso;
    return true;
  }
  /** Demo-only: the "CRM" moves a lead to a new status. */
  advanceStatus(scope: AdapterScope, leadId: string, status: string) {
    const o = this.store(scope).opportunities.get(leadId);
    if (!o) return false;
    o.statuses.push({
      status,
      sequence: o.statuses.length + 1,
      at: this.clock().toISOString(),
    });
    return true;
  }
  snapshot(scope: AdapterScope) {
    const s = this.store(scope);
    return {
      customers: s.customers.size,
      opportunities: s.opportunities.size,
      tasks: s.tasks.size,
      drafts: s.drafts.size,
      appointments: s.appointments.size,
      hooks: s.hooks.size,
    };
  }

  // ───────────────────────────── internals

  private store(scope: AdapterScope): Store {
    const k = `${scope.tenantId}:${scope.locationId}`;
    let s = this.stores.get(k);
    if (!s) {
      s = {
        customers: new Map(),
        opportunities: new Map(),
        tasks: new Map(),
        drafts: new Map(),
        appointments: new Map(),
        hooks: new Map(),
        effects: new Map(),
        seq: 0,
      };
      this.stores.set(k, s);
    }
    return s;
  }
  private id(s: Store, prefix: string) {
    s.seq += 1;
    return `SBX-${prefix}-${String(s.seq).padStart(4, '0')}`;
  }
  private takeFault(op: ConnectorOperation): SandboxFault | null {
    const i = this.faults.findIndex((f) => f.op === op);
    if (i < 0) return null;
    return this.faults.splice(i, 1)[0].fault;
  }
  private count(op: ConnectorOperation) {
    this.calls[op] = (this.calls[op] ?? 0) + 1;
  }
  private ok<T>(
    op: ConnectorOperation,
    key: string,
    status: ReceiptStatus,
    data: T | null,
    providerReference: string | null = null,
    reason: string | null = null,
    retryable = false,
  ): ConnectorResult<T> {
    return {
      receipt: receipt(this.key, op, key, {
        status,
        statusLabel: 'DEMO',
        evidenceSource: SANDBOX_EVIDENCE,
        providerReference,
        reason,
        requestedAt: this.clock(),
        retryable,
      }),
      data,
    };
  }
  private refused(): boolean {
    return isProductionTier();
  }

  async describe(_scope: AdapterScope): Promise<CapabilityMatrix> {
    const out = {} as CapabilityMatrix;
    for (const operation of CONNECTOR_OPERATIONS)
      out[operation] = this.refused()
        ? unsupported(operation, 'sandbox_connector_refused_in_production')
        : {
            operation,
            supported: true,
            requiresScope: null,
            status: 'DEMO',
            reason: null,
          };
    return out;
  }

  /** Write wrapper: idempotent on the key, with the common timeout / refusal faults. */
  private async write<T>(
    scope: AdapterScope,
    op: ConnectorOperation,
    key: string,
    apply: (s: Store) => { ref: string; status: ReceiptStatus; data: T },
    replay: (ref: string, s: Store) => { status: ReceiptStatus; data: T },
  ): Promise<ConnectorResult<T>> {
    if (this.refused()) return this.blockedResult(scope, op, key);
    const s = this.store(scope);
    const prior = s.effects.get(`${op}:${key}`);
    if (prior) {
      // Same key → the SAME effect, never a second one.
      const r = replay(prior, s);
      return this.ok(op, key, r.status, r.data, prior);
    }
    this.count(op);
    const fault = this.takeFault(op);
    if (fault === 'timeout_before_write') throw new SandboxTimeoutError(false);
    if (fault === 'refuse_retryable')
      return this.ok(
        op,
        key,
        'FAILED',
        null as T,
        null,
        'sandbox_refused_before_processing',
        true,
      );
    const r = apply(s);
    s.effects.set(`${op}:${key}`, r.ref);
    if (fault === 'timeout_after_write') throw new SandboxTimeoutError(true);
    return this.ok(op, key, r.status, r.data, r.ref);
  }

  // ───────────────────────────── operations

  async ingestLead(
    scope: AdapterScope,
    input: LeadIngestInput,
  ): Promise<ConnectorResult<LeadIngestData>> {
    const op = 'lead.ingest' as const;
    const key = input.idempotencyKey;
    if (this.refused()) return this.blockedResult(scope, op, key);
    const s = this.store(scope);
    const done = s.effects.get(`${op}:${key}`);
    if (done) {
      const o = s.opportunities.get(done)!;
      return this.ok(
        op,
        key,
        'ACCEPTED',
        {
          providerLeadId: o.id,
          providerCustomerId: o.customerId,
          duplicate: false,
        },
        o.id,
      );
    }
    this.count(op);
    const fault = this.takeFault(op);
    if (fault === 'timeout_before_write') throw new SandboxTimeoutError(false);
    if (fault === 'refuse_retryable')
      return this.ok<LeadIngestData>(
        op,
        key,
        'FAILED',
        null,
        null,
        'sandbox_refused_before_processing',
        true,
      );
    // Duplicate detection: the same e-mail or phone is the same customer.
    const existing = [...s.customers.values()].find(
      (c) =>
        (norm(input.email) && norm(c.email) === norm(input.email)) ||
        (digits(input.phone) && digits(c.phone) === digits(input.phone)),
    );
    // A retry after a partial failure finds the customer it already made, by key.
    const halfKey = `lead.ingest.customer:${key}`;
    const half = s.effects.get(halfKey);
    const customer =
      (half ? s.customers.get(half) : undefined) ??
      existing ??
      (() => {
        const c: Customer = {
          id: this.id(s, 'CUST'),
          firstName: input.firstName ?? null,
          lastName: input.lastName ?? null,
          email: input.email ?? null,
          phone: input.phone ?? null,
          createdAt: this.clock().toISOString(),
        };
        s.customers.set(c.id, c);
        return c;
      })();
    s.effects.set(halfKey, customer.id);
    if (fault === 'partial_failure')
      return this.ok(
        op,
        key,
        'FAILED',
        {
          providerLeadId: null,
          providerCustomerId: customer.id,
          duplicate: !!existing,
          partial: { customerCreated: true, opportunityCreated: false },
        },
        null,
        'partial_failure:opportunity_not_created',
        true,
      );
    const o: Opportunity = {
      id: this.id(s, 'LEAD'),
      customerId: customer.id,
      department: input.department,
      statuses: [
        { status: 'NEW', sequence: 1, at: this.clock().toISOString() },
      ],
    };
    s.opportunities.set(o.id, o);
    s.effects.set(`${op}:${key}`, o.id);
    if (fault === 'timeout_after_write') throw new SandboxTimeoutError(true);
    return this.ok(
      op,
      key,
      'ACCEPTED',
      {
        providerLeadId: o.id,
        providerCustomerId: customer.id,
        duplicate: !!existing && !half,
      },
      o.id,
    );
  }

  async lookupCustomer(
    scope: AdapterScope,
    input: CustomerLookupInput,
  ): Promise<ConnectorResult<CustomerLookupData>> {
    const op = 'customer.lookup' as const;
    if (this.refused())
      return this.blockedResult(scope, op, input.idempotencyKey);
    this.count(op);
    if (this.takeFault(op)) throw new SandboxTimeoutError(false);
    const s = this.store(scope);
    const hits = [...s.customers.values()].filter(
      (c) =>
        (norm(input.email) && norm(c.email) === norm(input.email)) ||
        (digits(input.phone) && digits(c.phone) === digits(input.phone)),
    );
    if (!hits.length)
      return this.ok(
        op,
        input.idempotencyKey,
        'ACCEPTED',
        { found: false, customer: null },
        null,
        'not_found',
      );
    const c = hits[0];
    return this.ok(
      op,
      input.idempotencyKey,
      'CRM_MATCHED',
      {
        found: true,
        customer: {
          sourceRecordId: c.id,
          asOf: this.clock().toISOString(),
          verified: false,
          rooftopId: scope.locationId,
          firstName: c.firstName,
          lastName: c.lastName,
          ambiguous: hits.length > 1,
        },
      },
      c.id,
    );
  }

  async lookupOpportunity(
    scope: AdapterScope,
    input: OpportunityLookupInput,
  ): Promise<ConnectorResult<OpportunityLookupData>> {
    const op = 'opportunity.lookup' as const;
    if (this.refused())
      return this.blockedResult(scope, op, input.idempotencyKey);
    this.count(op);
    if (this.takeFault(op)) throw new SandboxTimeoutError(false);
    const s = this.store(scope);
    const o =
      (input.leadSourceRecordId
        ? s.opportunities.get(input.leadSourceRecordId)
        : undefined) ??
      [...s.opportunities.values()].find(
        (x) =>
          !!input.customerSourceRecordId &&
          x.customerId === input.customerSourceRecordId,
      );
    if (!o)
      return this.ok(
        op,
        input.idempotencyKey,
        'ACCEPTED',
        { found: false, opportunity: null },
        null,
        'not_found',
      );
    return this.ok(
      op,
      input.idempotencyKey,
      'CRM_MATCHED',
      {
        found: true,
        opportunity: {
          sourceRecordId: o.id,
          asOf: this.clock().toISOString(),
          verified: false,
          rooftopId: scope.locationId,
          customerSourceRecordId: o.customerId,
          department: o.department,
          crmStatus: o.statuses[o.statuses.length - 1].status,
          assignedTo: null,
        },
      },
      o.id,
    );
  }

  async syncLeadStatus(
    scope: AdapterScope,
    input: LeadStatusSyncInput,
  ): Promise<ConnectorResult<LeadStatusSyncData>> {
    const op = 'lead.status.sync' as const;
    const key = input.idempotencyKey;
    if (this.refused()) return this.blockedResult(scope, op, key);
    this.count(op);
    const fault = this.takeFault(op);
    if (fault && fault !== 'stale_status') throw new SandboxTimeoutError(false);
    const o = this.store(scope).opportunities.get(input.leadSourceRecordId);
    const asOf = this.clock().toISOString();
    if (!o)
      return this.ok(
        op,
        key,
        'FAILED',
        { crmStatus: null, sequence: null, asOf, stale: false },
        null,
        'lead_not_found',
      );
    // Out-of-order delivery: the CRM hands back the status before the latest one.
    const idx =
      fault === 'stale_status' && o.statuses.length > 1
        ? o.statuses.length - 2
        : o.statuses.length - 1;
    const st = o.statuses[idx];
    const stale =
      typeof input.knownSequence === 'number' &&
      st.sequence < input.knownSequence;
    return this.ok(
      op,
      key,
      'CRM_MATCHED',
      { crmStatus: st.status, sequence: st.sequence, asOf, stale },
      o.id,
      stale ? 'stale_status_ignored' : null,
    );
  }

  createTask(
    scope: AdapterScope,
    input: TaskCreateInput,
  ): Promise<ConnectorResult<TaskCreateData>> {
    return this.write(
      scope,
      'task.create',
      input.idempotencyKey,
      (s) => {
        const id = this.id(s, 'TASK');
        s.tasks.set(id, {
          id,
          leadId: input.leadSourceRecordId,
          title: input.title.slice(0, 200),
        });
        return { ref: id, status: 'ACCEPTED', data: { providerTaskId: id } };
      },
      (ref) => ({ status: 'ACCEPTED', data: { providerTaskId: ref } }),
    );
  }

  draftCommunication(
    scope: AdapterScope,
    input: CommunicationDraftInput,
  ): Promise<ConnectorResult<CommunicationDraftData>> {
    const data = (id: string): CommunicationDraftData => ({
      draftId: id,
      channel: input.channel,
      sent: false,
    });
    return this.write(
      scope,
      'communication.draft',
      input.idempotencyKey,
      (s) => {
        const id = this.id(s, 'DRAFT');
        s.drafts.set(id, { id });
        return { ref: id, status: 'DRAFT', data: data(id) };
      },
      (ref) => ({ status: 'DRAFT', data: data(ref) }),
    );
  }

  requestAppointment(
    scope: AdapterScope,
    input: AppointmentRequestInput,
  ): Promise<ConnectorResult<AppointmentRequestData>> {
    return this.write(
      scope,
      'appointment.request',
      input.idempotencyKey,
      (s) => {
        const id = this.id(s, 'APPT');
        // Two requests for the same instant are both just requests: nothing is reserved.
        s.appointments.set(id, {
          id,
          preferredTimes: input.preferredTimes.slice(0, 5),
          confirmedStart: null,
        });
        return {
          ref: id,
          status: 'REQUESTED',
          data: { providerRequestId: id, confirmed: false },
        };
      },
      (ref) => ({
        status: 'REQUESTED',
        data: { providerRequestId: ref, confirmed: false },
      }),
    );
  }

  async readAppointmentConfirmation(
    scope: AdapterScope,
    input: AppointmentConfirmationInput,
  ): Promise<ConnectorResult<AppointmentConfirmationData>> {
    const op = 'appointment.confirmation.read' as const;
    const key = input.idempotencyKey;
    if (this.refused()) return this.blockedResult(scope, op, key);
    this.count(op);
    if (this.takeFault(op)) throw new SandboxTimeoutError(false);
    const a = this.store(scope).appointments.get(input.providerRequestId);
    const asOf = this.clock().toISOString();
    if (!a)
      return this.ok(
        op,
        key,
        'FAILED',
        { confirmed: false, confirmedStart: null, schedulerStatus: null, asOf },
        null,
        'appointment_request_not_found',
      );
    return a.confirmedStart
      ? this.ok(
          op,
          key,
          'CONFIRMED',
          {
            confirmed: true,
            confirmedStart: a.confirmedStart,
            schedulerStatus: 'CONFIRMED',
            asOf,
          },
          a.id,
        )
      : this.ok(
          op,
          key,
          'REQUESTED',
          {
            confirmed: false,
            confirmedStart: null,
            schedulerStatus: 'REQUESTED',
            asOf,
          },
          a.id,
          'not_confirmed_by_scheduler',
        );
  }

  followUpHook(
    scope: AdapterScope,
    input: FollowUpHookInput,
  ): Promise<ConnectorResult<FollowUpHookData>> {
    return this.write(
      scope,
      'followup.hook',
      input.idempotencyKey,
      (s) => {
        const id = this.id(s, 'HOOK');
        s.hooks.set(id, { id });
        return { ref: id, status: 'QUEUED', data: { hookId: id } };
      },
      (ref) => ({ status: 'QUEUED', data: { hookId: ref } }),
    );
  }

  async reconcile(
    scope: AdapterScope,
    operation: ConnectorOperation,
    idempotencyKey: string,
  ): Promise<ConnectorResult<ReconcileData>> {
    if (this.refused())
      return super.reconcile(scope, operation, idempotencyKey);
    const ref = this.store(scope).effects.get(`${operation}:${idempotencyKey}`);
    return ref
      ? this.ok(
          operation,
          idempotencyKey,
          'CRM_MATCHED',
          { outcome: 'FOUND' },
          ref,
        )
      : this.ok(
          operation,
          idempotencyKey,
          'FAILED',
          { outcome: 'NOT_FOUND' },
          null,
          'not_found_on_read_back',
        );
  }
}
