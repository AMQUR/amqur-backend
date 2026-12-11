import { CircuitBreakerService } from '../../integrations/core/circuit-breaker.service';
import { AdapterBlockedError } from '../adapters/crm-adapter';
import { ConnectorExecutor, InMemoryReceiptStore } from './connector-executor';
import { runCrmConnectorContract } from './crm-connector.contract-spec';
import { CONNECTOR_OPERATIONS, ConnectorOperation } from './crm-connector';
import {
  NO_TEKION_CONFIG,
  TEKION_REQUIRED_SCOPE,
  tekionBlockReason,
  TekionApiConnector,
  TekionRuntimeConfig,
} from './tekion-api.connector';

/**
 * SYNTHETIC WIRE FIXTURE — NOT Tekion's API.
 *
 * Tekion's API reference is partner-gated, so there is no public contract to record. This
 * fixture is an invented contract (host `apc-fixture.invalid`, `x-fixture-*` headers, `fx_*`
 * fields) whose only purpose is to prove the connector's transport and mapping engine: that a
 * recorded endpoint spec is turned into the right request and that each response class becomes
 * the right receipt. When the real spec arrives it is recorded in the connection config and
 * this same suite is re-run against recorded Tekion sandbox responses.
 */
const FIXTURE: TekionRuntimeConfig = {
  connectionEnabled: true,
  baseUrl: 'https://apc-fixture.invalid',
  dealerId: 'fixture-dealer-1',
  clientId: 'fixture-client',
  clientSecret: 'fixture-secret-value',
  contractVerifiedAt: '2026-12-10T00:00:00.000Z',
  environment: 'sandbox',
  auth: {
    tokenPath: '/fx/token',
    encoding: 'form',
    clientIdField: 'fx_client',
    clientSecretField: 'fx_secret',
    tokenField: 'fx.token',
    dealerHeader: 'x-fixture-dealer',
  },
  endpoints: {
    'lead.ingest': {
      method: 'POST',
      path: '/fx/leads',
      requestMap: {
        'fx_person.first': 'firstName',
        'fx_person.mail': 'email',
        fx_dept: 'department',
      },
      referenceField: 'fx.id',
      idempotencyHeader: 'x-fixture-idem',
    },
    'customer.lookup': {
      method: 'GET',
      path: '/fx/customers',
      requestMap: { fx_mail: 'email' },
      referenceField: 'fx.id',
    },
    'opportunity.lookup': {
      method: 'GET',
      path: '/fx/leads/{leadSourceRecordId}',
      referenceField: 'fx.id',
      statusField: 'fx.state',
    },
    'lead.status.sync': {
      method: 'GET',
      path: '/fx/leads/{leadSourceRecordId}',
      statusField: 'fx.state',
    },
    'task.create': {
      method: 'POST',
      path: '/fx/tasks',
      requestMap: { fx_lead: 'leadSourceRecordId', fx_title: 'title' },
      referenceField: 'fx.id',
      idempotencyHeader: 'x-fixture-idem',
      readBack: {
        path: '/fx/by-key/{idempotencyKey}',
        referenceField: 'fx.id',
      },
    },
    'communication.draft': {
      method: 'POST',
      path: '/fx/drafts',
      requestMap: { fx_lead: 'leadSourceRecordId', fx_text: 'body' },
      referenceField: 'fx.id',
      idempotencyHeader: 'x-fixture-idem',
    },
    'appointment.request': {
      method: 'POST',
      path: '/fx/appointments',
      requestMap: { fx_lead: 'leadSourceRecordId', fx_times: 'preferredTimes' },
      referenceField: 'fx.id',
      idempotencyHeader: 'x-fixture-idem',
    },
    'appointment.confirmation.read': {
      method: 'GET',
      path: '/fx/appointments/{providerRequestId}',
      statusField: 'fx.state',
      confirmedValues: ['FX_CONFIRMED'],
      confirmedStartField: 'fx.start',
    },
    'followup.hook': {
      method: 'POST',
      path: '/fx/hooks',
      requestMap: { fx_lead: 'leadSourceRecordId', fx_event: 'event' },
      referenceField: 'fx.id',
      idempotencyHeader: 'x-fixture-idem',
    },
  },
  verifiedOperations: {},
};

type Seen = {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body: unknown;
};

/** In-memory server for the synthetic contract above, idempotent on `x-fixture-idem`. */
function fixtureServer() {
  const seen: Seen[] = [];
  const byKey = new Map<string, string>();
  const customers = new Map<string, string>();
  const appts = new Map<string, { state: string; start: string | null }>();
  const effects: Record<string, number> = {};
  let n = 0;
  let override: ((s: Seen) => Response | 'throw' | null) | null = null;
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  const fetchImpl = (async (input: URL | string, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = Object.fromEntries(
      Object.entries((init?.headers ?? {}) as Record<string, string>),
    );
    const raw = typeof init?.body === 'string' ? init.body : '';
    const s: Seen = {
      method: init?.method ?? 'GET',
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers,
      body:
        headers['content-type'] === 'application/json' ? JSON.parse(raw) : raw,
    };
    seen.push(s);
    if (s.path === '/fx/token')
      return json(200, { fx: { token: 'fixture-bearer' } });
    const o = override?.(s);
    if (o === 'throw') throw new Error('socket hang up');
    if (o) return o;
    if (s.method === 'POST') {
      const key = headers['x-fixture-idem'];
      const prior = byKey.get(`${s.path}:${key}`);
      if (prior) return json(200, { fx: { id: prior } });
      effects[s.path] = (effects[s.path] ?? 0) + 1;
      const id = `FX-${++n}`;
      byKey.set(`${s.path}:${key}`, id);
      byKey.set(`key:${key}`, id);
      const b = s.body as { fx_person?: { mail?: string } };
      if (s.path === '/fx/leads' && b.fx_person?.mail)
        customers.set(b.fx_person.mail, id);
      if (s.path === '/fx/appointments')
        appts.set(id, { state: 'FX_REQUESTED', start: null });
      return json(201, { fx: { id } });
    }
    if (s.path === '/fx/customers') {
      const id = customers.get(s.query.fx_mail ?? '');
      return id ? json(200, { fx: { id } }) : json(404, {});
    }
    if (s.path.startsWith('/fx/by-key/')) {
      const id = byKey.get(`key:${decodeURIComponent(s.path.slice(11))}`);
      return id ? json(200, { fx: { id } }) : json(404, {});
    }
    if (s.path.startsWith('/fx/appointments/')) {
      const a = appts.get(s.path.slice(17));
      return a ? json(200, { fx: a }) : json(404, {});
    }
    if (s.path.startsWith('/fx/leads/'))
      return json(200, { fx: { id: s.path.slice(10), state: 'FX_NEW' } });
    return json(404, {});
  }) as unknown as typeof fetch;
  return {
    fetchImpl,
    seen,
    effects,
    appts,
    respond(fn: typeof override) {
      override = fn;
    },
  };
}

const scope = { tenantId: 't-a', locationId: 'loc-a' };
const other = { tenantId: 't-b', locationId: 'loc-b' };
const PATH: Partial<Record<ConnectorOperation, string>> = {
  'lead.ingest': '/fx/leads',
  'task.create': '/fx/tasks',
  'communication.draft': '/fx/drafts',
  'appointment.request': '/fx/appointments',
  'followup.hook': '/fx/hooks',
};
const only = (cfg: TekionRuntimeConfig) => async (s: typeof scope) =>
  s.tenantId === scope.tenantId ? cfg : NO_TEKION_CONFIG;

runCrmConnectorContract({
  name: 'TekionApiConnector (no credentials — every operation BLOCKED)',
  scope,
  otherTenantScope: other,
  make: async () => ({
    connector: new TekionApiConnector(undefined, (() => {
      throw new Error('no network call may be made without configuration');
    }) as unknown as typeof fetch),
    effects: () => 0,
  }),
});

runCrmConnectorContract({
  name: 'TekionApiConnector (synthetic recorded-contract fixture)',
  scope,
  otherTenantScope: other,
  make: async () => {
    const srv = fixtureServer();
    return {
      connector: new TekionApiConnector(only(FIXTURE), srv.fetchImpl),
      effects: (op) => srv.effects[PATH[op] ?? ''] ?? 0,
    };
  },
});

describe('TekionApiConnector — prerequisites', () => {
  it('with no configuration, every operation is BLOCKED and no request is made', async () => {
    const fetchImpl = jest.fn();
    const c = new TekionApiConnector(
      undefined,
      fetchImpl as unknown as typeof fetch,
    );
    const m = await c.describe(scope);
    for (const op of CONNECTOR_OPERATIONS) {
      expect(m[op]).toEqual({
        operation: op,
        supported: false,
        requiresScope: TEKION_REQUIRED_SCOPE[op],
        status: 'BLOCKED',
        reason: 'tekion_api_base_url_not_configured',
      });
    }
    const r = await c.ingestLead(scope, {
      idempotencyKey: 'k',
      department: 'SALES',
    });
    expect(r.receipt.status).toBe('BLOCKED');
    expect(r.receipt.reason).toBe('tekion_api_base_url_not_configured');
    expect(r.data).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect((await c.health(scope)).status).toBe('BLOCKED');
    await expect(c.listLeads(scope)).rejects.toBeInstanceOf(
      AdapterBlockedError,
    );
    await expect(
      c.executeWrite({
        ...scope,
        operation: 'followup.task.create',
        leadSourceRecordId: 'x',
        idempotencyKey: 'k',
      }),
    ).rejects.toBeInstanceOf(AdapterBlockedError);
  });

  it('names the first missing prerequisite, in order', () => {
    const steps: [Partial<TekionRuntimeConfig>, string][] = [
      [{}, 'tekion_api_base_url_not_configured'],
      [
        { baseUrl: 'http://insecure.invalid' },
        'tekion_api_base_url_not_configured',
      ],
      [{ baseUrl: 'https://x.invalid' }, 'tekion_credentials_not_in_vault'],
      [{ clientId: 'a', clientSecret: 'b' }, 'tekion_dealer_id_not_mapped'],
      [{ dealerId: 'd' }, 'tekion_connection_not_enabled'],
      [{ connectionEnabled: true }, 'tekion_official_contract_not_recorded'],
      [
        { contractVerifiedAt: '2026-12-10T00:00:00Z' },
        'tekion_auth_flow_not_recorded_from_official_docs',
      ],
      [
        { auth: FIXTURE.auth },
        'tekion_endpoint_not_recorded_from_official_docs',
      ],
    ];
    let cfg = { ...NO_TEKION_CONFIG };
    for (const [patch, reason] of steps) {
      cfg = { ...cfg, ...patch };
      expect(tekionBlockReason(cfg, 'task.create')).toBe(reason);
    }
    cfg = {
      ...cfg,
      endpoints: { 'task.create': FIXTURE.endpoints['task.create'] },
    };
    expect(tekionBlockReason(cfg, 'task.create')).toBeNull();
    // One recorded endpoint unlocks only that operation.
    expect(tekionBlockReason(cfg, 'lead.ingest')).toBe(
      'tekion_endpoint_not_recorded_from_official_docs',
    );
  });

  it('configured is NOT TESTED, never verified, until evidence is recorded per operation', async () => {
    const srv = fixtureServer();
    const c = new TekionApiConnector(only(FIXTURE), srv.fetchImpl);
    const m = await c.describe(scope);
    for (const op of CONNECTOR_OPERATIONS) {
      expect(m[op].status).toBe('NOT TESTED');
      expect(m[op].reason).toBe('contract_suite_not_yet_run_against_tekion');
    }
    const verified = new TekionApiConnector(
      only({
        ...FIXTURE,
        verifiedOperations: { 'task.create': 'SANDBOX VERIFIED' },
      }),
      srv.fetchImpl,
    );
    const v = await verified.describe(scope);
    expect(v['task.create'].status).toBe('SANDBOX VERIFIED');
    expect(v['lead.ingest'].status).toBe('NOT TESTED');
    // Another tenant has no configuration of its own.
    expect((await c.describe(other))['task.create'].status).toBe('BLOCKED');
  });
});

describe('TekionApiConnector — request / response mapping (synthetic fixture)', () => {
  it('maps a lead to the recorded request and the response to an ACCEPTED receipt', async () => {
    const srv = fixtureServer();
    const c = new TekionApiConnector(only(FIXTURE), srv.fetchImpl);
    const r = await c.ingestLead(scope, {
      idempotencyKey: 'lead-1',
      department: 'SALES',
      firstName: 'Pat',
      email: 'pat@example.test',
      phone: '555-010-0001',
    });
    const token = srv.seen[0];
    expect(token).toMatchObject({ method: 'POST', path: '/fx/token' });
    expect(token.body).toBe(
      'fx_client=fixture-client&fx_secret=fixture-secret-value',
    );
    const call = srv.seen[1];
    expect(call).toMatchObject({ method: 'POST', path: '/fx/leads' });
    expect(call.headers).toMatchObject({
      authorization: 'Bearer fixture-bearer',
      'x-fixture-dealer': 'fixture-dealer-1',
      'x-fixture-idem': 'lead-1',
    });
    // Only mapped fields are sent: the phone has no recorded mapping, so it stays here.
    expect(call.body).toEqual({
      fx_person: { first: 'Pat', mail: 'pat@example.test' },
      fx_dept: 'SALES',
    });
    expect(r.receipt).toMatchObject({
      status: 'ACCEPTED',
      statusLabel: 'NOT TESTED',
      providerReference: 'FX-1',
      evidenceSource: 'tekion_apc:sandbox',
    });
    expect(r.data?.providerLeadId).toBe('FX-1');
    // The token is reused; the secret is sent once and appears in no receipt.
    await c.createTask(scope, {
      idempotencyKey: 't-1',
      leadSourceRecordId: 'FX-1',
      department: 'SALES',
      title: 'Call',
    });
    expect(srv.seen.filter((s) => s.path === '/fx/token')).toHaveLength(1);
    expect(JSON.stringify(r)).not.toContain('fixture-secret-value');
    expect(JSON.stringify(r)).not.toContain('fixture-bearer');
  });

  it('fills path placeholders and maps lookups, including not-found', async () => {
    const srv = fixtureServer();
    const c = new TekionApiConnector(only(FIXTURE), srv.fetchImpl);
    await c.ingestLead(scope, {
      idempotencyKey: 'lead-1',
      department: 'SALES',
      email: 'pat@example.test',
    });
    const hit = await c.lookupCustomer(scope, {
      idempotencyKey: 'c1',
      email: 'pat@example.test',
    });
    expect(hit.receipt.status).toBe('CRM_MATCHED');
    expect(hit.data?.customer).toMatchObject({
      sourceRecordId: 'FX-1',
      verified: true,
      rooftopId: 'loc-a',
    });
    expect(srv.seen[srv.seen.length - 1].query).toEqual({
      fx_mail: 'pat@example.test',
    });
    const miss = await c.lookupCustomer(scope, {
      idempotencyKey: 'c2',
      email: 'nobody@example.test',
    });
    expect(miss.receipt).toMatchObject({
      status: 'ACCEPTED',
      reason: 'not_found',
    });
    expect(miss.data).toEqual({ found: false, customer: null });
    const st = await c.syncLeadStatus(scope, {
      idempotencyKey: 's1',
      leadSourceRecordId: 'FX 1/odd',
    });
    expect(srv.seen[srv.seen.length - 1].path).toBe('/fx/leads/FX%201%2Fodd');
    expect(st.data).toMatchObject({ crmStatus: 'FX_NEW', sequence: null });
  });

  it('CONFIRMED only when the scheduler returns its confirmed status and a start', async () => {
    const srv = fixtureServer();
    const c = new TekionApiConnector(only(FIXTURE), srv.fetchImpl);
    const req = await c.requestAppointment(scope, {
      idempotencyKey: 'a1',
      leadSourceRecordId: 'FX-9',
      department: 'SERVICE',
      preferredTimes: ['2027-01-12T15:00:00.000Z'],
    });
    expect(req.receipt.status).toBe('REQUESTED');
    const id = req.data!.providerRequestId!;
    const read = (key: string) =>
      c.readAppointmentConfirmation(scope, {
        idempotencyKey: key,
        providerRequestId: id,
      });
    expect((await read('r1')).receipt.status).toBe('REQUESTED');
    // A confirmed status with no start is still not a confirmation.
    srv.appts.set(id, { state: 'FX_CONFIRMED', start: null });
    expect((await read('r2')).data?.confirmed).toBe(false);
    srv.appts.set(id, {
      state: 'FX_CONFIRMED',
      start: '2027-01-12T15:00:00.000Z',
    });
    const ok = await read('r3');
    expect(ok.receipt.status).toBe('CONFIRMED');
    expect(ok.data).toMatchObject({
      confirmed: true,
      confirmedStart: '2027-01-12T15:00:00.000Z',
      schedulerStatus: 'FX_CONFIRMED',
    });
  });

  it.each([
    [401, 'BLOCKED', 'tekion_scope_denied_http_401', undefined],
    [403, 'BLOCKED', 'tekion_scope_denied_http_403', undefined],
    [429, 'FAILED', 'tekion_refused_http_429', true],
    [503, 'FAILED', 'tekion_refused_http_503', true],
    [422, 'FAILED', 'tekion_rejected_http_422', undefined],
  ])(
    'HTTP %s on a write → %s (%s)',
    async (status, expected, reason, retryable) => {
      const srv = fixtureServer();
      srv.respond(() => new Response('{}', { status }));
      const c = new TekionApiConnector(only(FIXTURE), srv.fetchImpl);
      const r = await c.createTask(scope, {
        idempotencyKey: 't',
        leadSourceRecordId: 'FX-1',
        department: 'SALES',
        title: 'Call',
      });
      expect(r.receipt.status).toBe(expected);
      expect(r.receipt.reason).toBe(reason);
      expect(r.receipt.retryable).toBe(retryable);
      expect(r.receipt.providerReference).toBeNull();
    },
  );

  it('a 2xx without the provider reference is UNCERTAIN, not accepted', async () => {
    const srv = fixtureServer();
    srv.respond(() => new Response('{"ok":true}', { status: 200 }));
    const c = new TekionApiConnector(only(FIXTURE), srv.fetchImpl);
    const r = await c.createTask(scope, {
      idempotencyKey: 't',
      leadSourceRecordId: 'FX-1',
      department: 'SALES',
      title: 'Call',
    });
    expect(r.receipt).toMatchObject({
      status: 'UNCERTAIN',
      reason: 'accepted_without_provider_reference',
    });
  });

  it.each([
    ['5xx', () => new Response('{}', { status: 500 })],
    ['dropped connection', () => 'throw' as const],
  ])(
    'a %s on a write is UNCERTAIN and is reconciled by read-back, never resent blindly',
    async (_name, respond) => {
      const srv = fixtureServer();
      const c = new TekionApiConnector(only(FIXTURE), srv.fetchImpl);
      const ex = new ConnectorExecutor(
        new InMemoryReceiptStore(),
        new CircuitBreakerService(),
      );
      const call = () =>
        c.createTask(scope, {
          idempotencyKey: 'tk-1',
          leadSourceRecordId: 'FX-1',
          department: 'SALES',
          title: 'Call',
        });
      srv.respond((s) => (s.path === '/fx/tasks' ? respond() : null));
      const first = await ex.run(c, scope, 'task.create', 'tk-1', call);
      expect(first.receipt.status).toBe('UNCERTAIN');
      const posts = () =>
        srv.seen.filter((s) => s.path === '/fx/tasks' && s.method === 'POST')
          .length;
      expect(posts()).toBe(1);
      // Read-back says the CRM holds nothing → exactly one retry, same key.
      srv.respond(null);
      const second = await ex.run(c, scope, 'task.create', 'tk-1', call);
      expect(second.receipt.status).toBe('ACCEPTED');
      expect(posts()).toBe(2);
      const retried = srv.seen.filter((s) => s.path === '/fx/tasks')[1];
      expect(retried.headers['x-fixture-idem']).toBe('tk-1');
      expect(
        srv.seen.some(
          (s) => s.path === '/fx/by-key/tk-1' && s.method === 'GET',
        ),
      ).toBe(true);
      // And a third call is a replay.
      await ex.run(c, scope, 'task.create', 'tk-1', call);
      expect(posts()).toBe(2);
    },
  );

  it('a failed token request is retryable and sends no business request', async () => {
    const srv = fixtureServer();
    const failing = (async (input: URL | string, init?: RequestInit) => {
      if (String(input).endsWith('/fx/token')) throw new Error('down');
      return srv.fetchImpl(input, init);
    }) as unknown as typeof fetch;
    const c = new TekionApiConnector(only(FIXTURE), failing);
    const r = await c.createTask(scope, {
      idempotencyKey: 't',
      leadSourceRecordId: 'FX-1',
      department: 'SALES',
      title: 'Call',
    });
    expect(r.receipt).toMatchObject({ status: 'FAILED', retryable: true });
    expect(srv.seen).toHaveLength(0);
  });
});
