export const INCIDENT_SEVERITIES = [
  'INFO',
  'WARN',
  'ERROR',
  'CRITICAL',
] as const;
export type IncidentSeverity = (typeof INCIDENT_SEVERITIES)[number];

export const INCIDENT_STATUSES = ['OPEN', 'ACKNOWLEDGED', 'RESOLVED'] as const;
export type IncidentStatus = (typeof INCIDENT_STATUSES)[number];

/** OpsState keys shared by the watchdog (writer) and the notification center (reader). */
export const WATCHDOG_HEALTH_KEY = 'watchdog.health';
export const WORKER_HEARTBEAT_STATE_KEY = 'worker.heartbeat';

/** Delivery attempts per destination before a delivery stays FAILED. */
export const DELIVERY_MAX_ATTEMPTS = 5;
/** Minutes to wait before attempt n+1 (index = attempts already made). */
export const DELIVERY_BACKOFF_MINUTES = [1, 5, 15, 60];

export type AlertDetails = Record<string, string | number | boolean | null>;

export type IncidentInput = {
  code: string;
  severity: IncidentSeverity;
  source: 'watchdog' | 'escalation';
  /** null = platform scope */
  tenantId: string | null;
  locationId?: string | null;
  subject?: string | null;
  summary: string;
  /** Counts, ids and ages only. */
  details?: AlertDetails;
};

export type AlertViewer = {
  sub: string;
  role: string;
  tenantId: string;
  locationId?: string | null;
};

const RANK: Record<IncidentSeverity, number> = {
  INFO: 0,
  WARN: 1,
  ERROR: 2,
  CRITICAL: 3,
};

export function severityRank(s: string): number {
  return RANK[s as IncidentSeverity] ?? 0;
}

export function isIncidentSeverity(s: unknown): s is IncidentSeverity {
  return (
    typeof s === 'string' &&
    (INCIDENT_SEVERITIES as readonly string[]).includes(s)
  );
}

/** Watchdog severities ('info' | 'warning' | 'critical') → incident severities. */
export function toIncidentSeverity(s: string): IncidentSeverity {
  if (s === 'critical') return 'CRITICAL';
  if (s === 'warning') return 'WARN';
  if (s === 'error') return 'ERROR';
  return 'INFO';
}

export function scopeKey(
  tenantId: string | null | undefined,
  locationId?: string | null,
): string {
  if (!tenantId) return 'platform';
  return locationId ? `t:${tenantId}/l:${locationId}` : `t:${tenantId}`;
}

/** One open incident per (code, scope, subject). */
export function incidentDedupeKey(i: {
  code: string;
  tenantId: string | null | undefined;
  locationId?: string | null;
  subject?: string | null;
}): string {
  return `${i.code}|${scopeKey(i.tenantId, i.locationId)}|${i.subject ?? ''}`;
}

export function nextDeliveryAttemptAt(
  attemptsMade: number,
  now: Date,
): Date | null {
  if (attemptsMade >= DELIVERY_MAX_ATTEMPTS) return null;
  const idx = Math.min(attemptsMade, DELIVERY_BACKOFF_MINUTES.length) - 1;
  const minutes = DELIVERY_BACKOFF_MINUTES[Math.max(0, idx)];
  return new Date(now.getTime() + minutes * 60_000);
}

/**
 * Keep only flat scalar values and drop anything that looks like contact data. Alert details are
 * written by our own code, so this is a second line of defence, not the first.
 */
export function sanitizeDetails(
  raw: Record<string, unknown> | null | undefined,
): AlertDetails {
  const out: AlertDetails = {};
  if (!raw) return out;
  for (const [k, v] of Object.entries(raw).slice(0, 40)) {
    if (
      /email|phone|(first|last|full|customer)name|address|message|summary|content|token|secret|password/i.test(
        k,
      )
    )
      continue;
    if (v === null || typeof v === 'number' || typeof v === 'boolean')
      out[k] = v;
    else if (typeof v === 'string') {
      if (v.includes('@') || /\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}/.test(v))
        continue;
      out[k] = v.slice(0, 300);
    }
  }
  return out;
}
