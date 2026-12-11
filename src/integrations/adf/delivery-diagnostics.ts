/**
 * Lead-delivery diagnostics, as pure functions (unit-tested): the per-delivery timeline with
 * the evidence behind every step, and the per-store / per-route summary.
 *
 * Three different facts, never merged and never called "success":
 *   - "Accepted by mail provider"               — the provider's API took the message;
 *   - "Delivered to recipient's mail server"    — the provider reported delivery (webhook/poll);
 *   - "Confirmed in CRM"                        — a person entered a CRM record reference.
 */
import type { DeliveryStatus } from './lead-delivery-state';

export type EvidenceSource = 'webhook' | 'poll' | 'system' | 'staff';

export type DiagnosticDelivery = {
  id: string;
  status: DeliveryStatus;
  deliveryMode: string | null;
  providerName: string | null;
  providerFailureReason: string | null;
  providerRetryCount: number;
  crmRecordRef: string | null;
  blockedReason: string | null;
  lastErrorCode: string | null;
  createdAt: Date;
  queuedAt: Date | null;
  sentAt: Date | null;
  acceptedAt: Date | null;
  deliveredAt: Date | null;
  crmParsedAt: Date | null;
  crmMatchedAt: Date | null;
  crmRejectedAt: Date | null;
  failedAt: Date | null;
  deadAt: Date | null;
  blockedAt: Date | null;
};

export type DiagnosticEvent = {
  fromStatus: string | null;
  toStatus: string;
  reasonCode: string | null;
  source: string;
  providerEventId: string | null;
  createdAt: Date;
};

export type StepState =
  | 'done'
  | 'waiting'
  | 'failed'
  | 'unknown'
  | 'not_reached';

export type TimelineStep = {
  key:
    | 'created'
    | 'queued'
    | 'submitted'
    | 'provider_accepted'
    | 'provider_outcome'
    | 'crm_acknowledged';
  label: string;
  state: StepState;
  at: Date | null;
  /** Where the evidence for this step came from; null when there is none yet. */
  evidenceSource: EvidenceSource | null;
  evidence: string;
};

export type ChannelHealth = {
  /** A signed webhook event has been received at least once. */
  webhookSeen: boolean;
  /** 'yes' | 'no' (401/403 on a status read) | 'unknown' (never observed). */
  apiKeyCanReadStatus: 'yes' | 'no' | 'unknown';
};

export const RECEIPT_UNKNOWN_LABEL = 'Receipt unknown';

/** Hours an ACCEPTED delivery may wait for a provider report before it is "receipt unknown". */
export function receiptUnknownThresholdMs(
  env: Record<string, string | undefined> = process.env,
): number {
  const n = Number(env.OPS_WATCHDOG_ACCEPTED_STALE_HOURS);
  return (Number.isFinite(n) && n > 0 ? n : 2) * 60 * 60 * 1000;
}

/**
 * ACCEPTED, live, and older than the threshold with no provider report. It STAYS accepted —
 * nothing here (or anywhere) promotes it.
 */
export function receiptUnknown(
  d: Pick<DiagnosticDelivery, 'status' | 'acceptedAt' | 'deliveryMode'>,
  now: Date,
  thresholdMs: number,
): boolean {
  return (
    d.status === 'ACCEPTED' &&
    d.deliveryMode !== 'sandbox' &&
    !!d.acceptedAt &&
    now.getTime() - d.acceptedAt.getTime() > thresholdMs
  );
}

/** Why no receipt exists: no channel can report one, or the provider simply has not yet. */
export function receiptUnknownReason(
  health: ChannelHealth,
): 'no_evidence_channel' | 'no_provider_report' {
  return !health.webhookSeen && health.apiKeyCanReadStatus !== 'yes'
    ? 'no_evidence_channel'
    : 'no_provider_report';
}

const FAILURE_TEXT: Record<string, string> = {
  hard_bounce:
    'Bounced: the recipient’s mail server permanently refused it. The destination needs review.',
  soft_bounce:
    'Bounced temporarily (soft bounce). Sent again automatically, a limited number of times.',
  complaint:
    'The recipient’s mailbox reported it as spam. The destination needs review.',
  provider_failed: 'The mail provider could not send it.',
};
export const providerFailureText = (reason: string | null): string =>
  (reason && FAILURE_TEXT[reason]) || 'The mail provider reported a failure.';

const asSource = (s: string | undefined | null): EvidenceSource | null =>
  s === 'webhook' || s === 'poll' || s === 'system' || s === 'staff' ? s : null;

const SOURCE_TEXT: Record<EvidenceSource, string> = {
  webhook: 'signed provider webhook',
  poll: 'provider status check',
  system: 'AMQUR pipeline',
  staff: 'entered by staff',
};
export const evidenceSourceText = (s: EvidenceSource | null): string =>
  s ? SOURCE_TEXT[s] : 'no evidence yet';

/** The last history row that moved the delivery into `status`. */
function lastInto(
  events: DiagnosticEvent[],
  status: string,
): DiagnosticEvent | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1)
    if (events[i].toStatus === status && events[i].fromStatus !== status)
      return events[i];
  return undefined;
}

/**
 * created → queued → submitted → provider accepted → delivered | bounced/failed → CRM
 * acknowledged, each with its own evidence. A later step never implies an earlier or later one.
 */
export function buildTimeline(
  d: DiagnosticDelivery,
  events: DiagnosticEvent[],
  ctx: { now: Date; thresholdMs: number; health: ChannelHealth },
): TimelineStep[] {
  const sandbox = d.deliveryMode === 'sandbox';
  const steps: TimelineStep[] = [
    {
      key: 'created',
      label: 'Created',
      state: 'done',
      at: d.createdAt,
      evidenceSource: 'system',
      evidence: 'The delivery record was written with the lead.',
    },
  ];

  const blocked = d.status === 'BLOCKED';
  steps.push({
    key: 'queued',
    label: 'Queued',
    state:
      blocked && !d.sentAt ? 'failed' : d.queuedAt ? 'done' : 'not_reached',
    at: blocked && !d.sentAt ? d.blockedAt : d.queuedAt,
    evidenceSource: 'system',
    evidence:
      blocked && !d.sentAt
        ? `Not sent: a sending rule stopped it (${d.blockedReason ?? 'no reason recorded'}).`
        : 'Saved for sending. Nothing has left AMQUR.',
  });

  const transportFailed =
    (d.status === 'FAILED' || d.status === 'DEAD') &&
    !d.providerFailureReason &&
    !d.acceptedAt;
  steps.push({
    key: 'submitted',
    label: 'Submitted to mail provider',
    state: transportFailed ? 'failed' : d.sentAt ? 'done' : 'not_reached',
    at: transportFailed ? (d.deadAt ?? d.failedAt) : d.sentAt,
    evidenceSource: d.sentAt || transportFailed ? 'system' : null,
    evidence: transportFailed
      ? `The hand-off failed (${d.lastErrorCode ?? 'no code recorded'}).`
      : d.sentAt
        ? 'Handed to the mail transport. The outcome was not known at this point.'
        : 'Not handed to a mail transport yet.',
  });

  const accepted = lastInto(events, 'ACCEPTED');
  steps.push({
    key: 'provider_accepted',
    label: sandbox
      ? 'Accepted by test transport (not sent to the store)'
      : 'Accepted by mail provider',
    state: d.acceptedAt
      ? 'done'
      : d.sentAt && !transportFailed
        ? 'waiting'
        : 'not_reached',
    at: d.acceptedAt,
    evidenceSource: d.acceptedAt
      ? (asSource(accepted?.source) ?? 'system')
      : null,
    evidence: d.acceptedAt
      ? asSource(accepted?.source) === 'staff'
        ? 'A staff member confirmed acceptance from a mailbox or relay log. Not proof of delivery or of a CRM lead.'
        : 'The mail provider answered the send request with a message id. Not proof of delivery or of a CRM lead.'
      : 'No acknowledgement from the mail provider.',
  });

  // delivered | bounced / failed | receipt unknown
  const delivered = lastInto(events, 'DELIVERED');
  const providerFailure = [...events]
    .reverse()
    .find(
      (e) =>
        e.toStatus === 'FAILED' &&
        (e.source === 'webhook' || e.source === 'poll'),
    );
  const failedNow =
    !!d.providerFailureReason && (d.status === 'FAILED' || d.status === 'DEAD');
  let outcome: TimelineStep;
  if (failedNow)
    outcome = {
      key: 'provider_outcome',
      label:
        d.providerFailureReason === 'complaint'
          ? 'Reported as spam by the recipient'
          : d.providerFailureReason === 'provider_failed'
            ? 'Failed at the mail provider'
            : 'Bounced',
      state: 'failed',
      at: providerFailure?.createdAt ?? d.failedAt,
      evidenceSource: asSource(providerFailure?.source),
      evidence:
        providerFailureText(d.providerFailureReason) +
        (d.status === 'DEAD' && d.providerFailureReason === 'soft_bounce'
          ? ' The automatic re-sends ran out.'
          : ''),
    };
  else if (d.deliveredAt)
    outcome = {
      key: 'provider_outcome',
      label: 'Delivered to recipient’s mail server',
      state: 'done',
      at: d.deliveredAt,
      evidenceSource: asSource(delivered?.source),
      evidence:
        'The mail provider reported that the recipient’s mail server took the message. Not proof that anyone read it, and not a CRM record.',
    };
  else if (receiptUnknown(d, ctx.now, ctx.thresholdMs))
    outcome = {
      key: 'provider_outcome',
      label: RECEIPT_UNKNOWN_LABEL,
      state: 'unknown',
      at: null,
      evidenceSource: null,
      evidence:
        receiptUnknownReason(ctx.health) === 'no_evidence_channel'
          ? 'No delivery report can arrive: no signed webhook event has been received and the API key cannot read message status. The delivery stays "accepted by mail provider".'
          : 'The mail provider has not reported delivery or a bounce for this message yet. The delivery stays "accepted by mail provider".',
    };
  else
    outcome = {
      key: 'provider_outcome',
      label: 'Delivered to recipient’s mail server',
      state: d.acceptedAt && !sandbox ? 'waiting' : 'not_reached',
      at: null,
      evidenceSource: null,
      evidence: sandbox
        ? 'A test hand-off is never delivered to a store.'
        : providerFailure && d.providerRetryCount > 0
          ? `An earlier attempt bounced temporarily; re-send ${d.providerRetryCount} is in progress.`
          : 'Waiting for the mail provider’s delivery report.',
    };
  steps.push(outcome);

  const crm = lastInto(events, 'CRM_MATCHED') ?? lastInto(events, 'CRM_PARSED');
  const rejected = d.status === 'CRM_REJECTED';
  steps.push({
    key: 'crm_acknowledged',
    label: rejected
      ? 'Rejected by CRM (recorded by staff)'
      : d.crmMatchedAt
        ? 'Confirmed in CRM (manually confirmed by staff)'
        : d.crmParsedAt
          ? 'CRM read it (recorded by staff) — record not yet matched'
          : 'Confirmed in CRM',
    state: rejected
      ? 'failed'
      : d.crmMatchedAt || d.crmParsedAt
        ? 'done'
        : 'not_reached',
    at: rejected ? d.crmRejectedAt : (d.crmMatchedAt ?? d.crmParsedAt),
    evidenceSource:
      rejected || d.crmMatchedAt || d.crmParsedAt ? 'staff' : null,
    evidence: rejected
      ? 'A staff member recorded that the CRM did not accept this lead.'
      : d.crmMatchedAt
        ? `A staff member found the lead in the CRM and entered its record reference (${d.crmRecordRef ?? 'reference missing'}). AMQUR has no automatic acknowledgement from the CRM.`
        : crm
          ? 'A staff member recorded that the CRM read the lead. No CRM record reference yet.'
          : 'Not confirmed. AMQUR receives no automatic acknowledgement from the CRM; a staff member confirms it with the CRM record reference.',
  });
  return steps;
}

// ───────────────────────────────────────── summary

export type SummaryRow = {
  locationId: string | null;
  routeId: string | null;
  status: DeliveryStatus;
  deliveryMode: string | null;
  acceptedAt: Date | null;
};

export type SummaryBucket = {
  total: number;
  byStatus: Partial<Record<DeliveryStatus, number>>;
  /** Deliveries a mail provider accepted at least once (the bounce-rate denominator). */
  everAccepted: number;
  bounced: number;
  /** bounced / everAccepted, 0–1, or null when nothing was ever accepted. */
  bounceRate: number | null;
  receiptUnknown: number;
  oldestReceiptUnknownAgeMinutes: number | null;
};

const emptyBucket = (): SummaryBucket => ({
  total: 0,
  byStatus: {},
  everAccepted: 0,
  bounced: 0,
  bounceRate: null,
  receiptUnknown: 0,
  oldestReceiptUnknownAgeMinutes: null,
});

/**
 * Counts by state per store and per route. `bounces` lists the deliveries (store, route) that
 * a provider reported bounced, one entry per delivery.
 */
export function summarize(
  rows: SummaryRow[],
  bounces: Array<{ locationId: string | null; routeId: string | null }>,
  now: Date,
  thresholdMs: number,
): {
  overall: SummaryBucket;
  byLocation: Record<string, SummaryBucket>;
  byRoute: Record<string, SummaryBucket>;
} {
  const overall = emptyBucket();
  const byLocation: Record<string, SummaryBucket> = {};
  const byRoute: Record<string, SummaryBucket> = {};
  const targets = (locationId: string | null, routeId: string | null) => {
    const out = [overall];
    if (locationId) out.push((byLocation[locationId] ??= emptyBucket()));
    if (routeId) out.push((byRoute[routeId] ??= emptyBucket()));
    return out;
  };
  for (const r of rows) {
    const unknown = receiptUnknown(r, now, thresholdMs);
    const age =
      unknown && r.acceptedAt
        ? Math.round((now.getTime() - r.acceptedAt.getTime()) / 60_000)
        : null;
    for (const b of targets(r.locationId, r.routeId)) {
      b.total += 1;
      b.byStatus[r.status] = (b.byStatus[r.status] ?? 0) + 1;
      if (r.acceptedAt) b.everAccepted += 1;
      if (age !== null) {
        b.receiptUnknown += 1;
        b.oldestReceiptUnknownAgeMinutes = Math.max(
          b.oldestReceiptUnknownAgeMinutes ?? 0,
          age,
        );
      }
    }
  }
  for (const x of bounces)
    for (const b of targets(x.locationId, x.routeId)) b.bounced += 1;
  for (const b of [
    overall,
    ...Object.values(byLocation),
    ...Object.values(byRoute),
  ])
    b.bounceRate =
      b.everAccepted > 0
        ? Math.min(1, Math.round((b.bounced / b.everAccepted) * 1000) / 1000)
        : null;
  return { overall, byLocation, byRoute };
}
