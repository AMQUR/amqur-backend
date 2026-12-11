import { CapabilityStatus, AdapterScope } from '../adapters/crm-adapter';
import {
  AppointmentConfirmationData,
  AppointmentConfirmationInput,
  AppointmentRequestData,
  AppointmentRequestInput,
  BaseCrmConnector,
  CapabilityDescriptor,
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
} from './crm-connector';

export const TEKION_API_KEY = 'tekion_api';

/**
 * The APC scope / endpoint family to request for each operation. These are DESCRIPTIONS for the
 * vendor request, not endpoint paths: Tekion's API reference is partner-gated (see
 * docs/integrations/TEKION_READINESS.md) and no path, field or header is assumed here.
 */
export const TEKION_REQUIRED_SCOPE: Record<ConnectorOperation, string> = {
  'lead.ingest': 'APC CRM — create/update lead (sales, service, parts)',
  'customer.lookup': 'APC CRM — customer search by phone / e-mail',
  'opportunity.lookup': 'APC CRM — lead / opportunity read',
  'lead.status.sync':
    'APC CRM — lead status read (or lead-change webhook / event feed)',
  'task.create': 'APC CRM — follow-up task create + task read (for read-back)',
  'communication.draft':
    'APC CRM — communication draft / note create (no send scope)',
  'appointment.request':
    'APC Scheduling — appointment request create (sales / service)',
  'appointment.confirmation.read':
    'APC Scheduling — appointment status read (authoritative confirmation)',
  'followup.hook': 'APC CRM — follow-up workflow / activity create',
};

/**
 * One operation's wire contract, RECORDED BY AN OPERATOR FROM TEKION'S OFFICIAL PARTNER
 * DOCUMENTATION once access is granted. Nothing in this file supplies a default for any of it.
 */
export type TekionEndpointSpec = {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH';
  /** Path under the base URL; `{name}` placeholders are filled from the operation input. */
  path: string;
  /** Provider field ← input field (dot paths). Sent as JSON body, or query for GET. */
  requestMap?: Record<string, string>;
  /** Dot path in the response to the provider's record reference. */
  referenceField?: string;
  /** Dot path in the response to a status string (status sync / confirmation readback). */
  statusField?: string;
  /** Response status values that mean "confirmed by the scheduler". */
  confirmedValues?: string[];
  /** Dot path in the response to the confirmed start instant. */
  confirmedStartField?: string;
  /** Header that carries the idempotency key, when the official API defines one. */
  idempotencyHeader?: string;
  /** Read-back contract for this write (used by `reconcile`). */
  readBack?: { path: string; referenceField: string };
};

export type TekionAuthSpec = {
  tokenPath: string;
  encoding: 'form' | 'json';
  clientIdField: string;
  clientSecretField: string;
  extraFields?: Record<string, string>;
  tokenField: string;
  /** Header that carries the dealer id on every call, when the official API defines one. */
  dealerHeader?: string;
};

export type TekionRuntimeConfig = {
  connectionEnabled: boolean;
  baseUrl: string | null;
  dealerId: string | null;
  clientId: string | null;
  clientSecret: string | null;
  contractVerifiedAt: string | null;
  environment: 'sandbox' | 'production' | null;
  auth: TekionAuthSpec | null;
  endpoints: Partial<Record<ConnectorOperation, TekionEndpointSpec>>;
  /** Operator-recorded evidence per operation, after the contract suite passed against it. */
  verifiedOperations: Partial<
    Record<ConnectorOperation, 'SANDBOX VERIFIED' | 'LIVE VERIFIED'>
  >;
};

export const NO_TEKION_CONFIG: TekionRuntimeConfig = {
  connectionEnabled: false,
  baseUrl: null,
  dealerId: null,
  clientId: null,
  clientSecret: null,
  contractVerifiedAt: null,
  environment: null,
  auth: null,
  endpoints: {},
  verifiedOperations: {},
};

export type TekionConfigResolver = (
  scope: AdapterScope,
) => Promise<TekionRuntimeConfig>;

/** The first unmet prerequisite, in the order a person would have to resolve them. */
export function tekionBlockReason(
  cfg: TekionRuntimeConfig,
  op: ConnectorOperation,
): string | null {
  if (!cfg.baseUrl || !/^https:\/\//.test(cfg.baseUrl))
    return 'tekion_api_base_url_not_configured';
  if (!cfg.clientId || !cfg.clientSecret)
    return 'tekion_credentials_not_in_vault';
  if (!cfg.dealerId) return 'tekion_dealer_id_not_mapped';
  if (!cfg.connectionEnabled) return 'tekion_connection_not_enabled';
  if (!cfg.contractVerifiedAt) return 'tekion_official_contract_not_recorded';
  if (!cfg.auth) return 'tekion_auth_flow_not_recorded_from_official_docs';
  if (!cfg.endpoints[op])
    return 'tekion_endpoint_not_recorded_from_official_docs';
  // A recorded contract that could send credentials off-origin, traverse paths or pollute
  // prototypes is refused before any request is built.
  const problem =
    tekionAuthSpecProblem(cfg.auth) ??
    tekionEndpointSpecProblem(cfg.endpoints[op]);
  if (problem) return `tekion_recorded_contract_invalid:${problem}`;
  return null;
}

const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor']);
const FIELD_PATH = /^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*$/;
const HEADER_NAME = /^[A-Za-z0-9-]+$/;

/** A dot path of plain identifiers, none of which can reach an object's prototype. */
export function isSafeFieldPath(path: unknown): path is string {
  return (
    typeof path === 'string' &&
    FIELD_PATH.test(path) &&
    !path.split('.').some((p) => FORBIDDEN_SEGMENTS.has(p))
  );
}

/**
 * A recorded path must be origin-relative: exactly one leading '/', no scheme, no '//'
 * (protocol-relative), no backslash, no dot segments, no query/fragment, no control chars.
 */
function hasAsciiControl(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) <= 0x1f) return true;
  }
  return false;
}

export function isSafeRelativePath(
  path: unknown,
  opts?: { filled?: boolean },
): path is string {
  if (typeof path !== 'string' || !path.startsWith('/')) return false;
  if (path.includes('//') || path.includes('\\')) return false;
  if (/[?#@\s]/.test(path) || hasAsciiControl(path)) return false;
  // A recorded template may not hide a slash, backslash or dot in percent-encoding.
  // A path already filled by fillTekionPath may contain %2F: that function encoded a
  // slash inside one segment and rejected raw slashes, dots and backslashes first.
  if (opts?.filled ? /%5c|%2e/i.test(path) : /%2f|%5c|%2e/i.test(path))
    return false;
  // "{name}" placeholders are the only place braces may appear.
  if (/[{}]/.test(path.replace(/\{\w+\}/g, ''))) return false;
  return !path.split('/').some((seg) => seg === '.' || seg === '..');
}

/** Why a recorded endpoint spec may not be used (or saved), or null when it is acceptable. */
export function tekionEndpointSpecProblem(
  spec: TekionEndpointSpec | undefined,
): string | null {
  if (!spec) return 'endpoint_missing';
  if (!['GET', 'POST', 'PUT', 'PATCH'].includes(spec.method))
    return 'method_not_allowed';
  if (!isSafeRelativePath(spec.path))
    return 'endpoint_path_not_origin_relative';
  for (const [providerField, inputField] of Object.entries(
    spec.requestMap ?? {},
  ))
    if (!isSafeFieldPath(providerField) || !isSafeFieldPath(inputField))
      return 'request_map_field_not_allowed';
  for (const f of [
    spec.referenceField,
    spec.statusField,
    spec.confirmedStartField,
    spec.readBack?.referenceField,
  ])
    if (f !== undefined && !isSafeFieldPath(f))
      return 'response_field_not_allowed';
  if (
    spec.idempotencyHeader !== undefined &&
    !HEADER_NAME.test(spec.idempotencyHeader)
  )
    return 'header_name_not_allowed';
  if (spec.readBack && !isSafeRelativePath(spec.readBack.path))
    return 'read_back_path_not_origin_relative';
  return null;
}

export function tekionAuthSpecProblem(
  auth: TekionAuthSpec | null,
): string | null {
  if (!auth) return 'auth_missing';
  if (!isSafeRelativePath(auth.tokenPath) || /[{}]/.test(auth.tokenPath))
    return 'token_path_not_origin_relative';
  for (const f of [
    auth.clientIdField,
    auth.clientSecretField,
    auth.tokenField,
    ...Object.keys(auth.extraFields ?? {}),
  ])
    if (!isSafeFieldPath(f)) return 'auth_field_not_allowed';
  if (auth.dealerHeader !== undefined && !HEADER_NAME.test(auth.dealerHeader))
    return 'header_name_not_allowed';
  return null;
}

/** Thrown before any request leaves when the resolved target is not the configured origin. */
export class TekionUnsafeRequestError extends Error {
  constructor(detail: string) {
    super(`tekion_unsafe_request:${detail}`);
  }
}

/** Resolve an origin-relative path and prove it is still the configured HTTPS origin. */
export function resolveTekionUrl(
  baseUrl: string,
  path: string,
  opts?: { filled?: boolean },
): URL {
  if (!isSafeRelativePath(path, opts))
    throw new TekionUnsafeRequestError('path_not_origin_relative');
  const base = new URL(baseUrl);
  const url = new URL(path, base);
  if (
    base.protocol !== 'https:' ||
    url.protocol !== 'https:' ||
    url.origin !== base.origin ||
    url.username ||
    url.password
  )
    throw new TekionUnsafeRequestError('resolved_origin_mismatch');
  return url;
}

/** Fill "{name}" placeholders; null when a value could change the path's structure. */
export function fillTekionPath(
  template: string,
  input: Record<string, unknown>,
): string | null {
  let bad = false;
  const filled = template.replace(/\{(\w+)\}/g, (_m, name: string) => {
    const raw = Object.prototype.hasOwnProperty.call(input, name)
      ? input[name]
      : undefined;
    const v =
      typeof raw === 'string' || typeof raw === 'number' ? String(raw) : '';
    if (
      !v ||
      v === '.' ||
      v === '..' ||
      v.includes('\\') ||
      v.includes('..') ||
      hasAsciiControl(v) ||
      v.length > 200
    ) {
      bad = true;
      return '';
    }
    return encodeURIComponent(v);
  });
  return bad ? null : filled;
}

function dig(obj: unknown, path?: string): unknown {
  if (!path) return undefined;
  if (!isSafeFieldPath(path)) return undefined;
  let cur: unknown = obj;
  for (const p of path.split('.')) {
    if (cur === null || typeof cur !== 'object') return undefined;
    // Own properties only: never walk into an inherited (prototype) member.
    if (!Object.prototype.hasOwnProperty.call(cur, p)) return undefined;
    cur = (cur as Record<string, unknown>)[p];
  }
  return cur;
}
/** Null-prototype containers, own-property checks, and no prototype-reaching segment. */
function put(obj: Record<string, unknown>, path: string, value: unknown) {
  if (!isSafeFieldPath(path)) return;
  const parts = path.split('.');
  let cur = obj;
  for (const p of parts.slice(0, -1)) {
    const own = Object.prototype.hasOwnProperty.call(cur, p) ? cur[p] : null;
    if (typeof own !== 'object' || own === null)
      cur[p] = Object.create(null) as Record<string, unknown>;
    cur = cur[p] as Record<string, unknown>;
  }
  cur[parts[parts.length - 1]] = value;
}
const str = (v: unknown): string | null =>
  typeof v === 'string' && v ? v : typeof v === 'number' ? String(v) : null;

type HttpOutcome =
  | { kind: 'ok'; body: unknown }
  | { kind: 'not_found' }
  | { kind: 'unsafe'; detail: string }
  | { kind: 'denied'; status: number }
  | { kind: 'refused_retryable'; status: number }
  | { kind: 'rejected'; status: number };

/** Thrown when a call's outcome is unknown; the executor records UNCERTAIN. */
export class TekionUnknownOutcomeError extends Error {
  constructor(detail: string) {
    super(`tekion_unknown_outcome:${detail}`);
  }
}

/**
 * Tekion — Automotive Partner Cloud (authorized API) connector.
 *
 * What is real here: the HTTP transport (HTTPS only, bearer token, timeout, idempotency
 * header, strict status handling), the per-operation prerequisite gate, and the mapping engine.
 * What is deliberately absent: every Tekion-specific path, field name and header. Tekion's API
 * reference is not public, so those come ONLY from the tenant's connection config, recorded by
 * an operator from the official partner documentation. Until then — and whenever credentials,
 * the dealer id or the recorded contract are missing — every operation returns BLOCKED with
 * the exact missing prerequisite. Nothing is simulated as success, and nothing is scraped.
 */
export class TekionApiConnector extends BaseCrmConnector {
  readonly key = TEKION_API_KEY;
  readonly label = 'Tekion APC (authorized API)';
  readonly requiresAuthorization = true;
  protected readonly evidence = 'tekion_apc';
  private tokens = new Map<string, { token: string; until: number }>();

  constructor(
    private readonly config: TekionConfigResolver = async () =>
      NO_TEKION_CONFIG,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly timeoutMs = 8000,
  ) {
    super();
  }

  async describe(scope: AdapterScope): Promise<CapabilityMatrix> {
    const cfg = await this.config(scope).catch(() => NO_TEKION_CONFIG);
    const out = {} as CapabilityMatrix;
    for (const operation of CONNECTOR_OPERATIONS) {
      const reason = tekionBlockReason(cfg, operation);
      const d: CapabilityDescriptor = reason
        ? {
            operation,
            supported: false,
            requiresScope: TEKION_REQUIRED_SCOPE[operation],
            status: 'BLOCKED',
            reason,
          }
        : {
            operation,
            supported: true,
            requiresScope: TEKION_REQUIRED_SCOPE[operation],
            // Configured is not verified: only recorded contract-suite evidence raises this.
            status: cfg.verifiedOperations[operation] ?? 'NOT TESTED',
            reason: cfg.verifiedOperations[operation]
              ? null
              : 'contract_suite_not_yet_run_against_tekion',
          };
      out[operation] = d;
    }
    return out;
  }

  // ───────────────────────────── transport

  private async token(
    scope: AdapterScope,
    cfg: TekionRuntimeConfig,
  ): Promise<string | null> {
    const k = `${scope.tenantId}:${scope.locationId}`;
    const hit = this.tokens.get(k);
    if (hit && hit.until > Date.now()) return hit.token;
    const a = cfg.auth!;
    const fields: Record<string, string> = {
      ...(a.extraFields ?? {}),
      [a.clientIdField]: cfg.clientId!,
      [a.clientSecretField]: cfg.clientSecret!,
    };
    const res = await this.fetchImpl(
      resolveTekionUrl(cfg.baseUrl!, a.tokenPath),
      {
        method: 'POST',
        // Credentials never follow a redirect.
        redirect: 'error',
        headers: {
          'content-type':
            a.encoding === 'json'
              ? 'application/json'
              : 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body:
          a.encoding === 'json'
            ? JSON.stringify(fields)
            : new URLSearchParams(fields).toString(),
        signal: AbortSignal.timeout(this.timeoutMs),
      },
    );
    if (!res.ok) return null;
    const token = str(dig(await res.json().catch(() => null), a.tokenField));
    if (!token) return null;
    // Short local lifetime; a 401 on use drops it.
    this.tokens.set(k, { token, until: Date.now() + 5 * 60_000 });
    return token;
  }

  private async http(
    scope: AdapterScope,
    cfg: TekionRuntimeConfig,
    spec: { method: string; path: string; idempotencyHeader?: string },
    input: Record<string, unknown>,
    requestMap: Record<string, string> | undefined,
    idempotencyKey: string,
  ): Promise<HttpOutcome> {
    const write = spec.method !== 'GET';
    // Build and prove the target BEFORE a token is requested: nothing is sent for an unsafe one.
    const path = fillTekionPath(spec.path, input);
    if (path === null)
      return { kind: 'unsafe', detail: 'path_value_not_allowed' };
    let url: URL;
    try {
      url = resolveTekionUrl(cfg.baseUrl!, path, { filled: true });
    } catch {
      return { kind: 'unsafe', detail: 'resolved_origin_mismatch' };
    }
    // The filled path must still sit under the template's static prefix.
    const prefix = new URL(spec.path.split('{')[0], cfg.baseUrl!).pathname;
    if (!url.pathname.startsWith(prefix))
      return { kind: 'unsafe', detail: 'path_left_recorded_prefix' };
    let token: string | null;
    try {
      token = await this.token(scope, cfg);
    } catch {
      // No request body left the building: the CRM did nothing.
      return { kind: 'refused_retryable', status: 0 };
    }
    if (!token) return { kind: 'denied', status: 401 };
    const mapped = Object.create(null) as Record<string, unknown>;
    for (const [providerField, inputField] of Object.entries(requestMap ?? {}))
      if (dig(input, inputField) !== undefined)
        put(mapped, providerField, dig(input, inputField));
    if (!write)
      for (const [k, v] of Object.entries(mapped))
        if (v !== null && typeof v !== 'object')
          url.searchParams.set(k, String(v));
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      accept: 'application/json',
      ...(write ? { 'content-type': 'application/json' } : {}),
      ...(cfg.auth?.dealerHeader
        ? { [cfg.auth.dealerHeader]: cfg.dealerId! }
        : {}),
      ...(write && spec.idempotencyHeader
        ? { [spec.idempotencyHeader]: idempotencyKey }
        : {}),
    };
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: spec.method,
        headers,
        ...(write ? { body: JSON.stringify(mapped) } : {}),
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      if (write) throw new TekionUnknownOutcomeError('no_response');
      return { kind: 'refused_retryable', status: 0 };
    }
    if (res.status === 401 || res.status === 403) {
      this.tokens.delete(`${scope.tenantId}:${scope.locationId}`);
      return { kind: 'denied', status: res.status };
    }
    if (res.status === 404) return { kind: 'not_found' };
    if (res.status === 429 || res.status === 503)
      return { kind: 'refused_retryable', status: res.status };
    if (res.status >= 500) {
      if (write) throw new TekionUnknownOutcomeError(`http_${res.status}`);
      return { kind: 'refused_retryable', status: res.status };
    }
    if (!res.ok) return { kind: 'rejected', status: res.status };
    return { kind: 'ok', body: await res.json().catch(() => null) };
  }

  /** Gate → call → receipt. `ok` maps a 2xx body to the operation's typed result. */
  private async exec<T>(
    scope: AdapterScope,
    op: ConnectorOperation,
    input: { idempotencyKey: string } & Record<string, unknown>,
    ok: (
      body: unknown,
      spec: TekionEndpointSpec,
    ) => {
      status: ReceiptStatus;
      data: T;
      providerReference?: string | null;
      reason?: string | null;
    },
    notFound?: () => { data: T },
  ): Promise<ConnectorResult<T>> {
    const cfg = await this.config(scope).catch(() => NO_TEKION_CONFIG);
    if (tekionBlockReason(cfg, op))
      return this.blockedResult(scope, op, input.idempotencyKey);
    const spec = cfg.endpoints[op]!;
    const label: CapabilityStatus = cfg.verifiedOperations[op] ?? 'NOT TESTED';
    const started = new Date();
    const make = (
      status: ReceiptStatus,
      p: {
        reason?: string | null;
        providerReference?: string | null;
        retryable?: boolean;
      } = {},
    ) =>
      receipt(this.key, op, input.idempotencyKey, {
        status,
        statusLabel: status === 'BLOCKED' ? 'BLOCKED' : label,
        evidenceSource: `tekion_apc:${cfg.environment ?? 'unknown_environment'}`,
        requestedAt: started,
        completedAt: new Date(),
        ...p,
      });
    const out = await this.http(
      scope,
      cfg,
      spec,
      input,
      spec.requestMap,
      input.idempotencyKey,
    );
    switch (out.kind) {
      case 'unsafe':
        return {
          receipt: make('BLOCKED', {
            reason: `tekion_request_refused_unsafe:${out.detail}`,
          }),
          data: null,
        };
      case 'denied':
        return {
          receipt: make('BLOCKED', {
            reason: `tekion_scope_denied_http_${out.status}`,
          }),
          data: null,
        };
      case 'refused_retryable':
        return {
          receipt: make('FAILED', {
            reason: `tekion_refused_http_${out.status}`,
            retryable: true,
          }),
          data: null,
        };
      case 'rejected':
        return {
          receipt: make('FAILED', {
            reason: `tekion_rejected_http_${out.status}`,
          }),
          data: null,
        };
      case 'not_found':
        return notFound
          ? {
              receipt: make('ACCEPTED', { reason: 'not_found' }),
              data: notFound().data,
            }
          : { receipt: make('FAILED', { reason: 'not_found' }), data: null };
      default: {
        const r = ok(out.body, spec);
        return {
          receipt: make(r.status, {
            providerReference: r.providerReference ?? null,
            reason: r.reason ?? null,
          }),
          data: r.data,
        };
      }
    }
  }

  // ───────────────────────────── operations

  ingestLead(
    scope: AdapterScope,
    input: LeadIngestInput,
  ): Promise<ConnectorResult<LeadIngestData>> {
    return this.exec<LeadIngestData>(
      scope,
      'lead.ingest',
      input,
      (body, spec) => {
        const ref = str(dig(body, spec.referenceField));
        return ref
          ? {
              status: 'ACCEPTED',
              providerReference: ref,
              data: {
                providerLeadId: ref,
                providerCustomerId: null,
                duplicate: false,
              },
            }
          : // A 2xx without the provider's reference proves nothing about a record.
            {
              status: 'UNCERTAIN',
              reason: 'accepted_without_provider_reference',
              data: {
                providerLeadId: null,
                providerCustomerId: null,
                duplicate: false,
              },
            };
      },
    );
  }

  lookupCustomer(
    scope: AdapterScope,
    input: CustomerLookupInput,
  ): Promise<ConnectorResult<CustomerLookupData>> {
    return this.exec<CustomerLookupData>(
      scope,
      'customer.lookup',
      input,
      (body, spec) => {
        const ref = str(dig(body, spec.referenceField));
        return ref
          ? {
              status: 'CRM_MATCHED',
              providerReference: ref,
              data: {
                found: true,
                customer: {
                  sourceRecordId: ref,
                  asOf: new Date().toISOString(),
                  verified: true,
                  rooftopId: scope.locationId,
                  firstName: null,
                  lastName: null,
                  ambiguous: false,
                },
              },
            }
          : {
              status: 'ACCEPTED',
              reason: 'not_found',
              data: { found: false, customer: null },
            };
      },
      () => ({ data: { found: false, customer: null } }),
    );
  }

  lookupOpportunity(
    scope: AdapterScope,
    input: OpportunityLookupInput,
  ): Promise<ConnectorResult<OpportunityLookupData>> {
    return this.exec<OpportunityLookupData>(
      scope,
      'opportunity.lookup',
      input,
      (body, spec) => {
        const ref = str(dig(body, spec.referenceField));
        return ref
          ? {
              status: 'CRM_MATCHED',
              providerReference: ref,
              data: {
                found: true,
                opportunity: {
                  sourceRecordId: ref,
                  asOf: new Date().toISOString(),
                  verified: true,
                  rooftopId: scope.locationId,
                  customerSourceRecordId: input.customerSourceRecordId ?? null,
                  department: 'SALES',
                  crmStatus: str(dig(body, spec.statusField)),
                  assignedTo: null,
                },
              },
            }
          : {
              status: 'ACCEPTED',
              reason: 'not_found',
              data: { found: false, opportunity: null },
            };
      },
      () => ({ data: { found: false, opportunity: null } }),
    );
  }

  syncLeadStatus(
    scope: AdapterScope,
    input: LeadStatusSyncInput,
  ): Promise<ConnectorResult<LeadStatusSyncData>> {
    return this.exec(scope, 'lead.status.sync', input, (body, spec) => {
      const status = str(dig(body, spec.statusField));
      return {
        status: status ? 'CRM_MATCHED' : 'FAILED',
        reason: status ? null : 'status_field_absent_in_response',
        providerReference: input.leadSourceRecordId,
        data: {
          crmStatus: status,
          // Tekion's ordering guarantee is not known; no sequence is inferred.
          sequence: null,
          asOf: new Date().toISOString(),
          stale: false,
        },
      };
    });
  }

  private refOrUncertain<T>(
    body: unknown,
    spec: TekionEndpointSpec,
    status: ReceiptStatus,
    data: (ref: string | null) => T,
  ) {
    const ref = str(dig(body, spec.referenceField));
    return ref
      ? { status, providerReference: ref, data: data(ref) }
      : {
          status: 'UNCERTAIN' as const,
          reason: 'accepted_without_provider_reference',
          data: data(null),
        };
  }

  createTask(
    scope: AdapterScope,
    input: TaskCreateInput,
  ): Promise<ConnectorResult<TaskCreateData>> {
    return this.exec(scope, 'task.create', input, (body, spec) =>
      this.refOrUncertain(body, spec, 'ACCEPTED', (ref) => ({
        providerTaskId: ref,
      })),
    );
  }

  draftCommunication(
    scope: AdapterScope,
    input: CommunicationDraftInput,
  ): Promise<ConnectorResult<CommunicationDraftData>> {
    return this.exec(scope, 'communication.draft', input, (body, spec) =>
      this.refOrUncertain(body, spec, 'DRAFT', (ref) => ({
        draftId: ref,
        channel: input.channel,
        sent: false as const,
      })),
    );
  }

  requestAppointment(
    scope: AdapterScope,
    input: AppointmentRequestInput,
  ): Promise<ConnectorResult<AppointmentRequestData>> {
    // Whatever the provider answers, a request is REQUESTED: confirmation is a separate read.
    return this.exec(scope, 'appointment.request', input, (body, spec) =>
      this.refOrUncertain(body, spec, 'REQUESTED', (ref) => ({
        providerRequestId: ref,
        confirmed: false as const,
      })),
    );
  }

  readAppointmentConfirmation(
    scope: AdapterScope,
    input: AppointmentConfirmationInput,
  ): Promise<ConnectorResult<AppointmentConfirmationData>> {
    return this.exec(
      scope,
      'appointment.confirmation.read',
      input,
      (body, spec) => {
        const schedulerStatus = str(dig(body, spec.statusField));
        const start = str(dig(body, spec.confirmedStartField));
        // CONFIRMED needs the scheduler's own confirmed status AND its confirmed start.
        const confirmed =
          !!schedulerStatus &&
          !!start &&
          (spec.confirmedValues ?? []).includes(schedulerStatus);
        return {
          status: confirmed ? 'CONFIRMED' : 'REQUESTED',
          reason: confirmed ? null : 'not_confirmed_by_scheduler',
          providerReference: input.providerRequestId,
          data: {
            confirmed,
            confirmedStart: confirmed ? start : null,
            schedulerStatus,
            asOf: new Date().toISOString(),
          },
        };
      },
    );
  }

  followUpHook(
    scope: AdapterScope,
    input: FollowUpHookInput,
  ): Promise<ConnectorResult<FollowUpHookData>> {
    return this.exec(scope, 'followup.hook', input, (body, spec) =>
      this.refOrUncertain(body, spec, 'QUEUED', (ref) => ({ hookId: ref })),
    );
  }

  async reconcile(
    scope: AdapterScope,
    operation: ConnectorOperation,
    idempotencyKey: string,
  ): Promise<ConnectorResult<ReconcileData>> {
    const cfg = await this.config(scope).catch(() => NO_TEKION_CONFIG);
    const rb = cfg.endpoints[operation]?.readBack;
    if (tekionBlockReason(cfg, operation) || !rb)
      return super.reconcile(scope, operation, idempotencyKey);
    const out = await this.http(
      scope,
      cfg,
      { method: 'GET', path: rb.path },
      { idempotencyKey },
      undefined,
      idempotencyKey,
    ).catch(() => null);
    const label: CapabilityStatus =
      cfg.verifiedOperations[operation] ?? 'NOT TESTED';
    const evidenceSource = `tekion_apc:${cfg.environment ?? 'unknown_environment'}:read_back`;
    const ref =
      out?.kind === 'ok' ? str(dig(out.body, rb.referenceField)) : null;
    if (ref)
      return {
        receipt: receipt(this.key, operation, idempotencyKey, {
          status: 'CRM_MATCHED',
          statusLabel: label,
          evidenceSource,
          providerReference: ref,
        }),
        data: { outcome: 'FOUND' },
      };
    if (out?.kind === 'not_found')
      return {
        receipt: receipt(this.key, operation, idempotencyKey, {
          status: 'FAILED',
          statusLabel: label,
          evidenceSource,
          reason: 'not_found_on_read_back',
        }),
        data: { outcome: 'NOT_FOUND' },
      };
    return {
      receipt: receipt(this.key, operation, idempotencyKey, {
        status: 'UNCERTAIN',
        statusLabel: label,
        evidenceSource,
        reason: 'read_back_unavailable',
      }),
      data: { outcome: 'UNKNOWN' },
    };
  }
}
