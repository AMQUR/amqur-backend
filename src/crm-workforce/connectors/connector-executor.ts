import { AdapterScope } from '../adapters/crm-adapter';
import {
  ConnectorOperation,
  ConnectorResult,
  CrmConnector,
  ExecutionReceipt,
  receipt,
} from './crm-connector';

/** Durable receipt ledger: one row per (tenant, connector, operation, idempotency key). */
export interface ReceiptStore {
  get(
    scope: AdapterScope,
    connectorKey: string,
    operation: ConnectorOperation,
    idempotencyKey: string,
  ): Promise<StoredReceipt | null>;
  put(scope: AdapterScope, r: StoredReceipt): Promise<void>;
}

export type StoredReceipt = {
  receipt: ExecutionReceipt;
  data: unknown;
  /** Retries made after a reconcile found nothing. At most one is ever allowed. */
  reconcileRetries: number;
};

export class InMemoryReceiptStore implements ReceiptStore {
  private rows = new Map<string, StoredReceipt>();
  private k(
    s: AdapterScope,
    c: string,
    o: ConnectorOperation,
    key: string,
  ): string {
    return `${s.tenantId}|${s.locationId}|${c}|${o}|${key}`;
  }
  async get(s: AdapterScope, c: string, o: ConnectorOperation, key: string) {
    return this.rows.get(this.k(s, c, o, key)) ?? null;
  }
  async put(s: AdapterScope, r: StoredReceipt) {
    this.rows.set(
      this.k(
        s,
        r.receipt.connectorKey,
        r.receipt.operation,
        r.receipt.idempotencyKey,
      ),
      r,
    );
  }
  size() {
    return this.rows.size;
  }
}

export interface Breaker {
  isOpen(key: string): boolean;
  recordSuccess(key: string): void;
  recordFailure(key: string): void;
}

export type ExecutorOptions = {
  timeoutMs?: number;
  /** Total attempts for a FAILED+retryable result (definite non-delivery). */
  maxAttempts?: number;
  backoffMs?: number;
  sleep?: (ms: number) => Promise<void>;
  onStep?: (e: ExecutorEvent) => void | Promise<void>;
};

export type ExecutorEvent = {
  scope: AdapterScope;
  connectorKey: string;
  operation: ConnectorOperation;
  idempotencyKey: string;
  event:
    | 'replayed'
    | 'attempt'
    | 'retry_backoff'
    | 'uncertain'
    | 'reconciled'
    | 'retry_after_reconcile'
    | 'circuit_open'
    | 'completed';
  status?: string;
  reason?: string | null;
};

class TimeoutError extends Error {
  constructor() {
    super('connector_timeout');
  }
}

/** Receipts in these states are final for their key: the same key returns the same receipt. */
const SETTLED = new Set([
  'DRAFT',
  'REQUESTED',
  'QUEUED',
  'SENT',
  'ACCEPTED',
  'DELIVERED',
  'CRM_MATCHED',
  'CONFIRMED',
]);

/**
 * Runs one connector operation with the reliability rules every CRM call obeys:
 *
 *  - idempotency: a settled receipt for the same key is returned as-is — one key, one effect;
 *  - timeout: a call that does not answer in time is UNCERTAIN (the CRM may have acted);
 *  - retry with backoff ONLY when the connector says the CRM definitely did not act
 *    (FAILED + retryable); a timeout or thrown error is never retried blindly;
 *  - UNCERTAIN is resolved by `reconcile` (a read-back): FOUND → CRM_MATCHED, NOT_FOUND → one
 *    retry with the SAME key, UNKNOWN → stays UNCERTAIN for a person;
 *  - circuit breaker per connector + rooftop: while open, nothing is sent and the receipt is
 *    BLOCKED (not stored, so the work is not lost).
 */
export class ConnectorExecutor {
  private inflight = new Map<string, Promise<ConnectorResult<unknown>>>();
  constructor(
    private readonly store: ReceiptStore,
    private readonly breaker: Breaker,
    private readonly opts: ExecutorOptions = {},
  ) {}

  private breakerKey(c: CrmConnector, s: AdapterScope) {
    return `crmconn:${s.tenantId}:${s.locationId}:${c.key}`;
  }

  async run<T>(
    connector: CrmConnector,
    scope: AdapterScope,
    operation: ConnectorOperation,
    idempotencyKey: string,
    call: () => Promise<ConnectorResult<T>>,
  ): Promise<ConnectorResult<T>> {
    const k = `${scope.tenantId}|${scope.locationId}|${connector.key}|${operation}|${idempotencyKey}`;
    const running = this.inflight.get(k);
    if (running) return running as Promise<ConnectorResult<T>>;
    const p = this.runOnce(connector, scope, operation, idempotencyKey, call);
    this.inflight.set(k, p as Promise<ConnectorResult<unknown>>);
    try {
      return await p;
    } finally {
      this.inflight.delete(k);
    }
  }

  private emit(
    c: CrmConnector,
    scope: AdapterScope,
    operation: ConnectorOperation,
    idempotencyKey: string,
    event: ExecutorEvent['event'],
    r?: ExecutionReceipt,
  ) {
    return Promise.resolve(
      this.opts.onStep?.({
        scope,
        connectorKey: c.key,
        operation,
        idempotencyKey,
        event,
        status: r?.status,
        reason: r?.reason,
      }),
    ).catch(() => undefined);
  }

  private async runOnce<T>(
    connector: CrmConnector,
    scope: AdapterScope,
    operation: ConnectorOperation,
    idempotencyKey: string,
    call: () => Promise<ConnectorResult<T>>,
  ): Promise<ConnectorResult<T>> {
    const emit = (e: ExecutorEvent['event'], r?: ExecutionReceipt) =>
      this.emit(connector, scope, operation, idempotencyKey, e, r);
    const prior = await this.store.get(
      scope,
      connector.key,
      operation,
      idempotencyKey,
    );
    let reconcileRetries = prior?.reconcileRetries ?? 0;
    if (prior && SETTLED.has(prior.receipt.status)) {
      await emit('replayed', prior.receipt);
      return { receipt: prior.receipt, data: prior.data as T | null };
    }
    if (prior?.receipt.status === 'UNCERTAIN') {
      // Never a blind resend: read the CRM back first.
      const rec = await this.guard(() =>
        connector.reconcile(scope, operation, idempotencyKey),
      ).catch(() => null);
      const outcome = rec?.data?.outcome ?? 'UNKNOWN';
      await emit('reconciled', rec?.receipt);
      if (outcome === 'FOUND') {
        const settled: ExecutionReceipt = {
          ...prior.receipt,
          status: 'CRM_MATCHED',
          reason: 'found_on_reconcile',
          providerReference:
            rec!.receipt.providerReference ?? prior.receipt.providerReference,
          completedAt: rec!.receipt.completedAt,
          evidenceSource: rec!.receipt.evidenceSource,
        };
        await this.store.put(scope, {
          receipt: settled,
          data: prior.data,
          reconcileRetries,
        });
        return { receipt: settled, data: prior.data as T | null };
      }
      if (outcome !== 'NOT_FOUND' || reconcileRetries >= 1)
        return { receipt: prior.receipt, data: prior.data as T | null };
      reconcileRetries += 1;
      await emit('retry_after_reconcile');
    }

    const bk = this.breakerKey(connector, scope);
    if (this.breaker.isOpen(bk)) {
      const r = receipt(connector.key, operation, idempotencyKey, {
        status: 'BLOCKED',
        statusLabel: 'BLOCKED',
        evidenceSource: 'amqur:circuit_breaker',
        reason: 'circuit_open',
      });
      await emit('circuit_open', r);
      return { receipt: r, data: null };
    }

    const max = Math.max(1, this.opts.maxAttempts ?? 3);
    const sleep =
      this.opts.sleep ??
      ((ms: number) => new Promise<void>((res) => setTimeout(res, ms)));
    let result: ConnectorResult<T> | null = null;
    for (let attempt = 1; attempt <= max; attempt++) {
      await emit('attempt');
      try {
        result = await this.guard(call);
        result = {
          ...result,
          receipt: { ...result.receipt, attempts: attempt },
        };
      } catch (e) {
        // Thrown or timed out mid-call: we do not know whether the CRM acted.
        result = {
          receipt: receipt(connector.key, operation, idempotencyKey, {
            status: 'UNCERTAIN',
            statusLabel: 'NOT TESTED',
            evidenceSource: 'amqur:no_response',
            reason:
              e instanceof TimeoutError
                ? 'timeout_result_unknown'
                : 'connector_error_result_unknown',
            completedAt: null,
            attempts: attempt,
          }),
          data: null,
        };
        this.breaker.recordFailure(bk);
        await emit('uncertain', result.receipt);
        break;
      }
      if (result.receipt.status === 'FAILED' && result.receipt.retryable) {
        this.breaker.recordFailure(bk);
        if (attempt < max && !this.breaker.isOpen(bk)) {
          await emit('retry_backoff', result.receipt);
          await sleep((this.opts.backoffMs ?? 200) * 2 ** (attempt - 1));
          continue;
        }
      } else if (result.receipt.status !== 'BLOCKED') {
        this.breaker.recordSuccess(bk);
      }
      break;
    }
    const final = result!;
    // BLOCKED is a closed gate, not an outcome: nothing is stored, so it can run once opened.
    if (final.receipt.status !== 'BLOCKED')
      await this.store.put(scope, {
        receipt: final.receipt,
        data: final.data,
        reconcileRetries,
      });
    await emit('completed', final.receipt);
    return final;
  }

  private guard<R>(fn: () => Promise<R>): Promise<R> {
    const ms = this.opts.timeoutMs ?? 8000;
    return new Promise<R>((resolve, reject) => {
      const timer = setTimeout(() => reject(new TimeoutError()), ms);
      fn().then(
        (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        (e: unknown) => {
          clearTimeout(timer);
          reject(e instanceof Error ? e : new Error('connector_error'));
        },
      );
    });
  }
}
