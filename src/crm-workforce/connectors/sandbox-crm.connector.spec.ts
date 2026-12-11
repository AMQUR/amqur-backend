import { CircuitBreakerService } from '../../integrations/core/circuit-breaker.service';
import { CrmAdapterRegistry } from '../adapters/adapter.registry';
import { AdapterBlockedError } from '../adapters/crm-adapter';
import {
  ConnectorExecutor,
  ExecutorEvent,
  InMemoryReceiptStore,
} from './connector-executor';
import { runCrmConnectorContract } from './crm-connector.contract-spec';
import { CONNECTOR_OPERATIONS } from './crm-connector';
import { SandboxCrmConnector, SANDBOX_EVIDENCE } from './sandbox-crm.connector';

const scope = { tenantId: 't-a', locationId: 'loc-a' };
const other = { tenantId: 't-b', locationId: 'loc-b' };

runCrmConnectorContract({
  name: 'SandboxCrmConnector',
  scope,
  otherTenantScope: other,
  make: async () => {
    const connector = new SandboxCrmConnector();
    return { connector, effects: (op) => connector.calls[op] ?? 0 };
  },
});

describe('SandboxCrmConnector — realistic behaviours', () => {
  let c: SandboxCrmConnector;
  let store: InMemoryReceiptStore;
  let breaker: CircuitBreakerService;
  let events: ExecutorEvent[];
  let sleeps: number[];
  let ex: ConnectorExecutor;

  beforeEach(() => {
    c = new SandboxCrmConnector();
    store = new InMemoryReceiptStore();
    breaker = new CircuitBreakerService();
    events = [];
    sleeps = [];
    ex = new ConnectorExecutor(store, breaker, {
      timeoutMs: 40,
      maxAttempts: 3,
      backoffMs: 100,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      onStep: (e) => {
        events.push(e);
      },
    });
  });

  const lead = (key: string, email = 'pat@example.test') =>
    c.ingestLead(scope, {
      idempotencyKey: key,
      department: 'SALES',
      firstName: 'Pat',
      email,
    });

  it('labels every capability and every receipt DEMO', async () => {
    const m = await c.describe(scope);
    for (const op of CONNECTOR_OPERATIONS) expect(m[op].status).toBe('DEMO');
    const r = await lead('k1');
    expect(r.receipt.statusLabel).toBe('DEMO');
    expect(r.receipt.evidenceSource).toBe(SANDBOX_EVIDENCE);
    expect(r.receipt.evidenceSource).toMatch(/DEMO/);
    expect(c.label).toMatch(/DEMO/);
  });

  it('detects a duplicate customer and does not create a second one', async () => {
    const a = await lead('k1');
    const b = await lead('k2');
    expect(a.data?.duplicate).toBe(false);
    expect(b.data?.duplicate).toBe(true);
    expect(b.data?.providerCustomerId).toBe(a.data?.providerCustomerId);
    expect(c.snapshot(scope).customers).toBe(1);
    expect(c.snapshot(scope).opportunities).toBe(2);
  });

  it('reports not-found honestly on lookups', async () => {
    const cust = await c.lookupCustomer(scope, {
      idempotencyKey: 'l1',
      phone: '555-010-0000',
    });
    expect(cust.data).toEqual({ found: false, customer: null });
    expect(cust.receipt.reason).toBe('not_found');
    expect(cust.receipt.status).not.toBe('CRM_MATCHED');
    const opp = await c.lookupOpportunity(scope, {
      idempotencyKey: 'l2',
      leadSourceRecordId: 'SBX-LEAD-9999',
    });
    expect(opp.data?.found).toBe(false);
    const sync = await c.syncLeadStatus(scope, {
      idempotencyKey: 'l3',
      leadSourceRecordId: 'SBX-LEAD-9999',
    });
    expect(sync.receipt.status).toBe('FAILED');
    expect(sync.receipt.reason).toBe('lead_not_found');
  });

  it('sandbox records are never marked verified', async () => {
    await lead('k1');
    const cust = await c.lookupCustomer(scope, {
      idempotencyKey: 'l1',
      email: 'PAT@example.test',
    });
    expect(cust.receipt.status).toBe('CRM_MATCHED');
    expect(cust.data?.customer?.verified).toBe(false);
    expect(cust.data?.customer?.rooftopId).toBe('loc-a');
    expect(cust.data?.customer?.sourceRecordId).toMatch(/^SBX-/);
  });

  it('a timeout after the write is UNCERTAIN, then reconciled to CRM_MATCHED without a resend', async () => {
    const l = await lead('k1');
    const input = {
      idempotencyKey: 'task-1',
      leadSourceRecordId: l.receipt.providerReference!,
      department: 'SALES' as const,
      title: 'Call back',
    };
    c.inject('task.create', 'timeout_after_write');
    const first = await ex.run(c, scope, 'task.create', 'task-1', () =>
      c.createTask(scope, input),
    );
    expect(first.receipt.status).toBe('UNCERTAIN');
    expect(first.receipt.reason).toBe('connector_error_result_unknown');
    expect(c.calls['task.create']).toBe(1);

    const second = await ex.run(c, scope, 'task.create', 'task-1', () =>
      c.createTask(scope, input),
    );
    expect(second.receipt.status).toBe('CRM_MATCHED');
    expect(second.receipt.reason).toBe('found_on_reconcile');
    expect(second.receipt.providerReference).toMatch(/^SBX-TASK-/);
    // The CRM was asked to create the task exactly once.
    expect(c.calls['task.create']).toBe(1);
    expect(c.snapshot(scope).tasks).toBe(1);
    expect(events.map((e) => e.event)).toContain('reconciled');
  });

  it('a timeout before the write is UNCERTAIN, and retried once — same key — only after a definite not-found', async () => {
    const l = await lead('k1');
    const input = {
      idempotencyKey: 'task-2',
      leadSourceRecordId: l.receipt.providerReference!,
      department: 'SALES' as const,
      title: 'Call back',
    };
    const call = () => c.createTask(scope, input);
    c.inject('task.create', 'timeout_before_write');
    const first = await ex.run(c, scope, 'task.create', 'task-2', call);
    expect(first.receipt.status).toBe('UNCERTAIN');
    expect(c.snapshot(scope).tasks).toBe(0);

    // The retry itself fails the same way: no second retry, it stays UNCERTAIN for a person.
    c.inject('task.create', 'timeout_before_write');
    const second = await ex.run(c, scope, 'task.create', 'task-2', call);
    expect(second.receipt.status).toBe('UNCERTAIN');
    const third = await ex.run(c, scope, 'task.create', 'task-2', call);
    expect(third.receipt.status).toBe('UNCERTAIN');
    expect(c.calls['task.create']).toBe(2);
    expect(c.snapshot(scope).tasks).toBe(0);
  });

  it('a retry after a not-found reconcile that succeeds creates exactly one record', async () => {
    const l = await lead('k1');
    const input = {
      idempotencyKey: 'task-3',
      leadSourceRecordId: l.receipt.providerReference!,
      department: 'SALES' as const,
      title: 'Call back',
    };
    const call = () => c.createTask(scope, input);
    c.inject('task.create', 'timeout_before_write');
    await ex.run(c, scope, 'task.create', 'task-3', call);
    const second = await ex.run(c, scope, 'task.create', 'task-3', call);
    expect(second.receipt.status).toBe('ACCEPTED');
    expect(c.snapshot(scope).tasks).toBe(1);
    expect(events.map((e) => e.event)).toContain('retry_after_reconcile');
  });

  it('a call that hangs past the timeout is UNCERTAIN (never assumed failed)', async () => {
    const slow = new ConnectorExecutor(store, breaker, { timeoutMs: 15 });
    const r = await slow.run(
      c,
      scope,
      'followup.hook',
      'hang-1',
      () => new Promise<never>(() => undefined),
    );
    expect(r.receipt.status).toBe('UNCERTAIN');
    expect(r.receipt.reason).toBe('timeout_result_unknown');
    expect(r.receipt.completedAt).toBeNull();
  });

  it('retries with exponential backoff only when the CRM definitely refused', async () => {
    const l = await lead('k1');
    c.inject('task.create', 'refuse_retryable');
    c.inject('task.create', 'refuse_retryable');
    const r = await ex.run(c, scope, 'task.create', 'task-4', () =>
      c.createTask(scope, {
        idempotencyKey: 'task-4',
        leadSourceRecordId: l.receipt.providerReference!,
        department: 'SALES',
        title: 'Call back',
      }),
    );
    expect(r.receipt.status).toBe('ACCEPTED');
    expect(r.receipt.attempts).toBe(3);
    expect(sleeps).toEqual([100, 200]);
    expect(c.snapshot(scope).tasks).toBe(1);
  });

  it('partial failure: the retry completes the lead without duplicating the customer', async () => {
    c.inject('lead.ingest', 'partial_failure');
    const r = await ex.run(c, scope, 'lead.ingest', 'pf-1', () => lead('pf-1'));
    // The executor retried the retryable half-failure with the same key.
    expect(r.receipt.status).toBe('ACCEPTED');
    expect(r.receipt.attempts).toBe(2);
    expect(c.snapshot(scope)).toMatchObject({ customers: 1, opportunities: 1 });
  });

  it('partial failure is reported as FAILED with which half exists', async () => {
    c.inject('lead.ingest', 'partial_failure');
    const r = await lead('pf-2');
    expect(r.receipt.status).toBe('FAILED');
    expect(r.receipt.reason).toBe('partial_failure:opportunity_not_created');
    expect(r.data?.partial).toEqual({
      customerCreated: true,
      opportunityCreated: false,
    });
    expect(r.data?.providerLeadId).toBeNull();
  });

  it('out-of-order status: an older status is flagged stale and must not be applied', async () => {
    const l = await lead('k1');
    const id = l.receipt.providerReference!;
    c.advanceStatus(scope, id, 'CONTACTED');
    c.advanceStatus(scope, id, 'APPOINTMENT_SET');
    const latest = await c.syncLeadStatus(scope, {
      idempotencyKey: 's1',
      leadSourceRecordId: id,
    });
    expect(latest.data).toMatchObject({
      crmStatus: 'APPOINTMENT_SET',
      sequence: 3,
      stale: false,
    });
    c.inject('lead.status.sync', 'stale_status');
    const late = await c.syncLeadStatus(scope, {
      idempotencyKey: 's2',
      leadSourceRecordId: id,
      knownSequence: 3,
    });
    expect(late.data).toMatchObject({
      crmStatus: 'CONTACTED',
      sequence: 2,
      stale: true,
    });
    expect(late.receipt.reason).toBe('stale_status_ignored');
  });

  it('two requests for the same slot are both REQUESTED; CONFIRMED comes only from the scheduler readback', async () => {
    const l = await lead('k1');
    const slot = ['2027-01-12T15:00:00.000Z'];
    const mk = (key: string) =>
      c.requestAppointment(scope, {
        idempotencyKey: key,
        leadSourceRecordId: l.receipt.providerReference!,
        department: 'SERVICE',
        preferredTimes: slot,
      });
    const [a, b] = await Promise.all([mk('ap-1'), mk('ap-2')]);
    expect(a.receipt.status).toBe('REQUESTED');
    expect(b.receipt.status).toBe('REQUESTED');
    expect(a.data?.confirmed).toBe(false);
    expect(b.data?.confirmed).toBe(false);
    const read = (id: string, key: string) =>
      c.readAppointmentConfirmation(scope, {
        idempotencyKey: key,
        providerRequestId: id,
      });
    c.confirmAppointment(scope, a.data!.providerRequestId!, slot[0]);
    expect((await read(a.data!.providerRequestId!, 'r1')).receipt.status).toBe(
      'CONFIRMED',
    );
    const loser = await read(b.data!.providerRequestId!, 'r2');
    expect(loser.receipt.status).toBe('REQUESTED');
    expect(loser.data?.confirmed).toBe(false);
  });

  it('opens the circuit after repeated unknown outcomes and then sends nothing', async () => {
    for (let i = 0; i < 5; i++) {
      c.inject('followup.hook', 'timeout_before_write');
      await ex.run(c, scope, 'followup.hook', `h-${i}`, () =>
        c.followUpHook(scope, {
          idempotencyKey: `h-${i}`,
          leadSourceRecordId: 'x',
          event: 'no_response',
        }),
      );
    }
    const calls = c.calls['followup.hook'];
    const r = await ex.run(c, scope, 'followup.hook', 'h-next', () =>
      c.followUpHook(scope, {
        idempotencyKey: 'h-next',
        leadSourceRecordId: 'x',
        event: 'no_response',
      }),
    );
    expect(r.receipt.status).toBe('BLOCKED');
    expect(r.receipt.reason).toBe('circuit_open');
    expect(c.calls['followup.hook']).toBe(calls);
    // A closed gate is not an outcome: nothing was stored under that key.
    expect(await store.get(scope, c.key, 'followup.hook', 'h-next')).toBeNull();
    // Another rooftop's circuit is unaffected.
    const elsewhere = await ex.run(c, other, 'followup.hook', 'h-o', () =>
      c.followUpHook(other, {
        idempotencyKey: 'h-o',
        leadSourceRecordId: 'x',
        event: 'no_response',
      }),
    );
    expect(elsewhere.receipt.status).toBe('QUEUED');
  });

  it('serves the existing action pipeline through the CrmAdapter contract', async () => {
    const l = await lead('k1');
    const req = {
      ...scope,
      operation: 'followup.task.create' as const,
      leadSourceRecordId: l.receipt.providerReference!,
      idempotencyKey: 'aw-1',
      body: 'Call back',
    };
    const w = await c.executeWrite(req);
    expect(w).toMatchObject({ outcome: 'ACCEPTED' });
    expect((await c.verifyWrite(req)).state).toBe('VERIFIED');
    expect(
      (await c.verifyWrite({ ...req, idempotencyKey: 'nope' })).state,
    ).toBe('NOT_FOUND');
    // The connector never sends a customer message.
    await expect(
      c.executeWrite({ ...req, operation: 'message.sms.send' }),
    ).rejects.toBeInstanceOf(AdapterBlockedError);
    expect(
      Object.values(c.capabilities()).every((x) => x.status === 'BLOCKED'),
    ).toBe(true);
  });

  describe('production tier', () => {
    const env = { ...process.env };
    beforeEach(() => {
      process.env.NODE_ENV = 'production';
      process.env.DEPLOYMENT_TIER = 'production';
    });
    afterEach(() => {
      process.env = { ...env };
    });

    it('is refused: every capability BLOCKED and nothing is written', async () => {
      const m = await c.describe(scope);
      for (const op of CONNECTOR_OPERATIONS) {
        expect(m[op].status).toBe('BLOCKED');
        expect(m[op].reason).toBe('sandbox_connector_refused_in_production');
      }
      const r = await lead('p1');
      expect(r.receipt.status).toBe('BLOCKED');
      expect(c.snapshot(scope).customers).toBe(0);
      expect((await c.health(scope)).status).toBe('BLOCKED');
    });
  });

  it('is registered next to the other adapters', () => {
    const reg = new CrmAdapterRegistry();
    expect(reg.connector('sandbox_crm')).toBe(reg.sandbox);
    expect(reg.connector('tekion_api')?.key).toBe('tekion_api');
    expect(reg.connector('fixture')).toBeNull();
    expect(reg.connectors().map((x) => x.key)).toEqual([
      'tekion_api',
      'sandbox_crm',
    ]);
  });
});
