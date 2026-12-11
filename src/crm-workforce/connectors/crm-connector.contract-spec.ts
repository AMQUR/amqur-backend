import { AdapterScope } from '../adapters/crm-adapter';
import { ConnectorExecutor, InMemoryReceiptStore } from './connector-executor';
import {
  CONNECTOR_OPERATIONS,
  ConnectorOperation,
  ConnectorResult,
  CrmConnector,
  ExecutionReceipt,
  RECEIPT_STATUSES,
} from './crm-connector';

/**
 * Shared CRM connector contract suite. Every connector — the sandbox, the Tekion connector
 * against recorded fixtures, and any future CRM — must pass it unchanged.
 */
export type ContractHarness = {
  name: string;
  /** A fresh connector with fresh state for each test. */
  make(): Promise<{
    connector: CrmConnector;
    /** How many times the provider was actually asked to perform `op` (writes). */
    effects(op: ConnectorOperation): number;
  }>;
  scope: AdapterScope;
  otherTenantScope: AdapterScope;
};

const LABELS = [
  'LIVE VERIFIED',
  'SANDBOX VERIFIED',
  'DEMO',
  'BLOCKED',
  'NOT TESTED',
];
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;

export function assertReceipt(
  r: ExecutionReceipt,
  op: ConnectorOperation,
  key: string,
  connectorKey: string,
) {
  expect(r.operation).toBe(op);
  expect(r.idempotencyKey).toBe(key);
  expect(r.connectorKey).toBe(connectorKey);
  expect(RECEIPT_STATUSES).toContain(r.status);
  expect(LABELS).toContain(r.statusLabel);
  expect(r.requestedAt).toMatch(ISO);
  expect(r.evidenceSource.length).toBeGreaterThan(0);
  if (['FAILED', 'BLOCKED', 'UNCERTAIN'].includes(r.status))
    expect(r.reason).toBeTruthy();
  if (r.status === 'BLOCKED') {
    expect(r.providerReference).toBeNull();
    expect(r.statusLabel).toBe('BLOCKED');
  }
}

function invoke(
  c: CrmConnector,
  scope: AdapterScope,
  op: ConnectorOperation,
  key: string,
  refs: { lead: string; appt: string },
): Promise<ConnectorResult<unknown>> {
  switch (op) {
    case 'lead.ingest':
      return c.ingestLead(scope, {
        idempotencyKey: key,
        department: 'SALES',
        firstName: 'Test',
        email: `contract-${key}@example.test`,
      });
    case 'customer.lookup':
      return c.lookupCustomer(scope, {
        idempotencyKey: key,
        email: 'nobody@example.test',
      });
    case 'opportunity.lookup':
      return c.lookupOpportunity(scope, {
        idempotencyKey: key,
        leadSourceRecordId: refs.lead,
      });
    case 'lead.status.sync':
      return c.syncLeadStatus(scope, {
        idempotencyKey: key,
        leadSourceRecordId: refs.lead,
      });
    case 'task.create':
      return c.createTask(scope, {
        idempotencyKey: key,
        leadSourceRecordId: refs.lead,
        department: 'SALES',
        title: 'Call back about the test drive',
      });
    case 'communication.draft':
      return c.draftCommunication(scope, {
        idempotencyKey: key,
        leadSourceRecordId: refs.lead,
        channel: 'EMAIL',
        body: 'Draft only.',
      });
    case 'appointment.request':
      return c.requestAppointment(scope, {
        idempotencyKey: key,
        leadSourceRecordId: refs.lead,
        department: 'SERVICE',
        preferredTimes: ['2027-01-12T15:00:00.000Z'],
      });
    case 'appointment.confirmation.read':
      return c.readAppointmentConfirmation(scope, {
        idempotencyKey: key,
        providerRequestId: refs.appt,
      });
    case 'followup.hook':
      return c.followUpHook(scope, {
        idempotencyKey: key,
        leadSourceRecordId: refs.lead,
        event: 'lead_created',
      });
  }
}

export function runCrmConnectorContract(h: ContractHarness) {
  describe(`CRM connector contract — ${h.name}`, () => {
    const breaker = {
      isOpen: () => false,
      recordSuccess: () => undefined,
      recordFailure: () => undefined,
    };

    async function seeded() {
      const made = await h.make();
      const lead = await made.connector.ingestLead(h.scope, {
        idempotencyKey: 'seed-lead',
        department: 'SALES',
        firstName: 'Seed',
        email: 'seed@example.test',
      });
      const appt = await made.connector.requestAppointment(h.scope, {
        idempotencyKey: 'seed-appt',
        leadSourceRecordId: lead.receipt.providerReference ?? 'none',
        department: 'SALES',
        preferredTimes: ['2027-01-12T15:00:00.000Z'],
      });
      return {
        ...made,
        refs: {
          lead: lead.receipt.providerReference ?? 'none',
          appt: appt.receipt.providerReference ?? 'none',
        },
      };
    }

    it('describes every operation with an honest status label and a reason when unusable', async () => {
      const { connector } = await h.make();
      const m = await connector.describe(h.scope);
      expect(Object.keys(m).sort()).toEqual([...CONNECTOR_OPERATIONS].sort());
      for (const op of CONNECTOR_OPERATIONS) {
        expect(m[op].operation).toBe(op);
        expect(LABELS).toContain(m[op].status);
        if (!m[op].supported) {
          expect(m[op].status).toBe('BLOCKED');
          expect(m[op].reason).toBeTruthy();
        }
      }
    });

    it.each([...CONNECTOR_OPERATIONS])(
      '%s returns a complete typed receipt',
      async (op) => {
        const { connector, refs } = await seeded();
        const r = await invoke(connector, h.scope, op, `rcpt-${op}`, refs);
        assertReceipt(r.receipt, op, `rcpt-${op}`, connector.key);
      },
    );

    it('an unsupported operation is BLOCKED with the capability reason, and performs nothing', async () => {
      const { connector, refs, effects } = await seeded();
      const m = await connector.describe(h.scope);
      for (const op of CONNECTOR_OPERATIONS.filter((o) => !m[o].supported)) {
        const before = effects(op);
        const r = await invoke(connector, h.scope, op, `blk-${op}`, refs);
        expect(r.receipt.status).toBe('BLOCKED');
        expect(r.receipt.reason).toBe(m[op].reason);
        expect(r.data).toBeNull();
        expect(effects(op)).toBe(before);
      }
    });

    it('the same idempotency key produces one effect and the same provider reference', async () => {
      const { connector, refs, effects } = await seeded();
      const m = await connector.describe(h.scope);
      for (const op of [
        'task.create',
        'appointment.request',
        'followup.hook',
        'communication.draft',
      ] as ConnectorOperation[]) {
        if (!m[op].supported) continue;
        const before = effects(op);
        const a = await invoke(connector, h.scope, op, `idem-${op}`, refs);
        const b = await invoke(connector, h.scope, op, `idem-${op}`, refs);
        expect(b.receipt.providerReference).toBe(a.receipt.providerReference);
        expect(b.receipt.status).toBe(a.receipt.status);
        expect(effects(op)).toBe(before + 1);
      }
    });

    it('the executor replays a settled receipt instead of calling the connector again', async () => {
      const { connector, refs, effects } = await seeded();
      const m = await connector.describe(h.scope);
      if (!m['task.create'].supported) return;
      const ex = new ConnectorExecutor(new InMemoryReceiptStore(), breaker);
      const call = () =>
        invoke(connector, h.scope, 'task.create', 'ex-1', refs);
      const before = effects('task.create');
      const [a, b] = await Promise.all([
        ex.run(connector, h.scope, 'task.create', 'ex-1', call),
        ex.run(connector, h.scope, 'task.create', 'ex-1', call),
      ]);
      const c = await ex.run(connector, h.scope, 'task.create', 'ex-1', call);
      expect(effects('task.create')).toBe(before + 1);
      expect(b.receipt).toEqual(a.receipt);
      expect(c.receipt).toEqual(a.receipt);
    });

    it('a communication draft is DRAFT and is never sent', async () => {
      const { connector, refs } = await seeded();
      const r = await connector.draftCommunication(h.scope, {
        idempotencyKey: 'draft-1',
        leadSourceRecordId: refs.lead,
        channel: 'SMS',
        body: 'Draft only.',
      });
      expect(['DRAFT', 'BLOCKED']).toContain(r.receipt.status);
      if (r.data) expect(r.data.sent).toBe(false);
      for (const s of ['SENT', 'DELIVERED', 'CONFIRMED'])
        expect(r.receipt.status).not.toBe(s);
    });

    it('an appointment request is never CONFIRMED, and readback is not CONFIRMED until the scheduler says so', async () => {
      const { connector, refs } = await seeded();
      const req = await connector.requestAppointment(h.scope, {
        idempotencyKey: 'appt-1',
        leadSourceRecordId: refs.lead,
        department: 'SERVICE',
        preferredTimes: ['2027-01-12T15:00:00.000Z'],
      });
      expect(['REQUESTED', 'BLOCKED']).toContain(req.receipt.status);
      if (req.data) expect(req.data.confirmed).toBe(false);
      const read = await connector.readAppointmentConfirmation(h.scope, {
        idempotencyKey: 'appt-1-read',
        providerRequestId: req.receipt.providerReference ?? 'none',
      });
      expect(read.receipt.status).not.toBe('CONFIRMED');
      if (read.data) expect(read.data.confirmed).toBe(false);
    });

    it('one tenant cannot see another tenant’s CRM records', async () => {
      const { connector } = await h.make();
      const m = await connector.describe(h.scope);
      if (!m['lead.ingest'].supported || !m['customer.lookup'].supported)
        return;
      await connector.ingestLead(h.scope, {
        idempotencyKey: 'iso-1',
        department: 'SALES',
        firstName: 'Iso',
        email: 'isolated@example.test',
      });
      const mine = await connector.lookupCustomer(h.scope, {
        idempotencyKey: 'iso-l1',
        email: 'isolated@example.test',
      });
      const theirs = await connector.lookupCustomer(h.otherTenantScope, {
        idempotencyKey: 'iso-l2',
        email: 'isolated@example.test',
      });
      expect(mine.data?.found).toBe(true);
      expect(theirs.data?.found ?? false).toBe(false);
    });

    it('reconcile never writes and reports NOT_FOUND or UNKNOWN for a key that was never used', async () => {
      const { connector, effects } = await seeded();
      const before = effects('task.create');
      const r = await connector.reconcile(h.scope, 'task.create', 'never-used');
      expect(['NOT_FOUND', 'UNKNOWN']).toContain(r.data?.outcome);
      expect(effects('task.create')).toBe(before);
    });
  });
}
