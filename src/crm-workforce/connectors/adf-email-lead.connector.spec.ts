import {
  AdfDeliveryView,
  AdfEmailLeadConnector,
  AdfLeadPorts,
} from './adf-email-lead.connector';
import { CONNECTOR_OPERATIONS } from './crm-connector';
import { assertReceipt } from './crm-connector.contract-spec';

const scope = { tenantId: 't-a', locationId: 'loc-a' };

function make(
  over: Partial<AdfLeadPorts> = {},
  row?: Partial<AdfDeliveryView>,
) {
  const delivery: AdfDeliveryView = {
    id: 'del-1',
    status: 'ACCEPTED',
    deliveryMode: 'live',
    providerName: 'resend',
    providerMessageId: 'msg-1',
    crmRecordRef: null,
    blockedReason: null,
    lastErrorCode: null,
    ...row,
  };
  const ports: AdfLeadPorts = {
    enqueue: jest.fn(async () => ({
      status: 'enqueued' as const,
      deliveryId: 'del-1',
    })),
    deliveryById: jest.fn(async (tenantId: string) =>
      tenantId === 't-a' ? delivery : null,
    ),
    latestForLead: jest.fn(async (tenantId: string) =>
      tenantId === 't-a' ? delivery : null,
    ),
    readiness: jest.fn(async () => ({
      status: 'LIVE VERIFIED' as const,
      reason: null,
    })),
    ...over,
  };
  return { c: new AdfEmailLeadConnector(ports), ports };
}

describe('AdfEmailLeadConnector', () => {
  it('supports lead ingestion only; everything else is BLOCKED as impossible over e-mail', async () => {
    const { c } = make();
    const m = await c.describe(scope);
    expect(m['lead.ingest']).toMatchObject({
      supported: true,
      status: 'LIVE VERIFIED',
    });
    // The label is honest about how far the evidence goes.
    expect(m['lead.ingest'].reason).toMatch(/provider_accepted_only/);
    for (const op of CONNECTOR_OPERATIONS.filter((o) => o !== 'lead.ingest')) {
      expect(m[op].supported).toBe(false);
      expect(m[op].status).toBe('BLOCKED');
      expect(m[op].reason).toMatch(/not_possible_over_adf_email/);
    }
    const t = await c.createTask(scope, {
      idempotencyKey: 'k',
      leadSourceRecordId: 'x',
      department: 'SALES',
      title: 'Call',
    });
    expect(t.receipt.status).toBe('BLOCKED');
    // The legacy adapter matrix never claims a verified status.
    expect(
      Object.values(c.capabilities()).every((x) => x.status === 'BLOCKED'),
    ).toBe(true);
  });

  it('reports the route readiness it is given, including BLOCKED', async () => {
    const { c } = make({
      readiness: async () => ({
        status: 'BLOCKED',
        reason: 'no_verified_production_route',
      }),
    });
    const m = await c.describe(scope);
    expect(m['lead.ingest']).toMatchObject({
      status: 'BLOCKED',
      reason: 'no_verified_production_route',
    });
  });

  it('hands an existing lead to the delivery pipeline and reports provider-accepted, not CRM-matched', async () => {
    const { c, ports } = make();
    const r = await c.ingestLead(scope, {
      idempotencyKey: 'adf:lead-1',
      department: 'SALES',
      leadId: 'lead-1',
    });
    expect(ports.enqueue).toHaveBeenCalledWith('t-a', 'lead-1');
    assertReceipt(r.receipt, 'lead.ingest', 'adf:lead-1', 'adf_email');
    expect(r.receipt).toMatchObject({
      status: 'ACCEPTED',
      statusLabel: 'LIVE VERIFIED',
      providerReference: 'msg-1',
    });
    // A mail message id is not a CRM lead id.
    expect(r.data).toEqual({
      providerLeadId: null,
      providerCustomerId: null,
      duplicate: false,
    });
  });

  it.each([
    ['QUEUED', 'QUEUED'],
    ['SENT', 'SENT'],
    ['DELIVERED', 'DELIVERED'],
    ['CRM_PARSED', 'DELIVERED'],
    ['CRM_MATCHED', 'CRM_MATCHED'],
    ['CRM_REJECTED', 'FAILED'],
    ['FAILED', 'FAILED'],
    ['DEAD', 'FAILED'],
    ['BLOCKED', 'BLOCKED'],
    ['SOMETHING_NEW', 'UNCERTAIN'],
  ])(
    'delivery %s is reported as %s — never collapsed into success',
    async (status, expected) => {
      const { c } = make(
        {},
        { status, blockedReason: status === 'BLOCKED' ? 'kill_switch' : null },
      );
      const r = await c.ingestLead(scope, {
        idempotencyKey: 'k',
        department: 'SALES',
        leadId: 'lead-1',
      });
      expect(r.receipt.status).toBe(expected);
      if (expected === 'BLOCKED') expect(r.receipt.statusLabel).toBe('BLOCKED');
    },
  );

  it('CRM_MATCHED carries the reconciled CRM reference', async () => {
    const { c } = make({}, { status: 'CRM_MATCHED', crmRecordRef: 'CRM-77' });
    const r = await c.ingestLead(scope, {
      idempotencyKey: 'k',
      department: 'SALES',
      leadId: 'lead-1',
    });
    expect(r.receipt.providerReference).toBe('CRM-77');
    expect(r.data?.providerLeadId).toBe('CRM-77');
  });

  it('is BLOCKED with the pipeline’s own reason when delivery is skipped, and never creates a lead', async () => {
    const { c, ports } = make({
      enqueue: jest.fn(async () => ({
        status: 'skipped' as const,
        reason: 'no_route',
      })),
    });
    const r = await c.ingestLead(scope, {
      idempotencyKey: 'k',
      department: 'SALES',
      leadId: 'lead-1',
    });
    expect(r.receipt).toMatchObject({
      status: 'BLOCKED',
      reason: 'adf_no_route',
    });
    const none = await c.ingestLead(scope, {
      idempotencyKey: 'k2',
      department: 'SALES',
      firstName: 'Pat',
    });
    expect(none.receipt.reason).toBe('adf_requires_existing_amqur_lead');
    expect(ports.enqueue).toHaveBeenCalledTimes(1);
  });

  it('a repeat hand-off is reported as a duplicate, not a second delivery', async () => {
    const { c } = make({
      enqueue: async () => ({ status: 'exists', deliveryId: 'del-1' }),
    });
    const r = await c.ingestLead(scope, {
      idempotencyKey: 'k',
      department: 'SALES',
      leadId: 'lead-1',
    });
    expect(r.data?.duplicate).toBe(true);
  });

  it('reconcile reads the delivery row and is tenant-scoped', async () => {
    const { c } = make();
    const mine = await c.reconcile(scope, 'lead.ingest', 'adf:lead-1');
    expect(mine.data?.outcome).toBe('FOUND');
    const theirs = await c.reconcile(
      { tenantId: 't-b', locationId: 'loc-b' },
      'lead.ingest',
      'adf:lead-1',
    );
    expect(theirs.data?.outcome).toBe('NOT_FOUND');
    const queued = make({}, { status: 'QUEUED' });
    expect(
      (await queued.c.reconcile(scope, 'lead.ingest', 'adf:lead-1')).data
        ?.outcome,
    ).toBe('UNKNOWN');
  });
});
