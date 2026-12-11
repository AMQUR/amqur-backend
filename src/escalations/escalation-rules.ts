import {
  EscalationDepartment,
  EscalationNotificationStatus,
  EscalationPriority,
  EscalationUrgency,
} from '@prisma/client';
import {
  addDays,
  fromZoned,
  isValidTimeZone,
  parseClock,
  toZoned,
  WeekdayKey,
} from '../common/time/zoned-time';

/**
 * Deterministic rules for the handoff queue. Pure functions only: the same input always gives
 * the same department, priority, SLA and status, so a queue row can be explained to a manager.
 */

// ---------------------------------------------------------------- department

function asObject(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

function departmentFromLabel(raw: unknown): EscalationDepartment | null {
  if (typeof raw !== 'string') return null;
  const v = raw.trim().toLowerCase();
  if (!v) return null;
  if (v === 'service' || v === 'body_shop' || v === 'collision')
    return EscalationDepartment.SERVICE;
  if (v === 'parts') return EscalationDepartment.PARTS;
  // Finance questions are worked by the sales desk at these stores.
  if (['sales', 'finance', 'new', 'used', 'trade', 'purchase'].includes(v))
    return EscalationDepartment.SALES;
  return null;
}

/**
 * Department recorded for the conversation when the handoff was raised: first what the chat
 * turn stored on the escalation, then the conversation state. Never guessed from free text —
 * with nothing recorded it is GENERAL.
 */
export function deriveDepartment(input: {
  metadata?: unknown;
  conversationState?: unknown;
}): EscalationDepartment {
  return (
    departmentFromLabel(asObject(input.metadata).department) ??
    departmentFromLabel(asObject(input.conversationState).department) ??
    EscalationDepartment.GENERAL
  );
}

// ---------------------------------------------------------------- reason category + priority

export type ReasonCategory =
  | 'SAFETY'
  | 'ALLEGATION'
  | 'COMPLAINT'
  | 'CALLBACK'
  | 'PURCHASE'
  | 'VEHICLE_HOLD'
  | 'HUMAN_REQUEST'
  | 'OTHER';

/** Privacy-safe label for why the handoff exists. Reads the system-written reason only. */
export function reasonCategory(
  reason: string | null | undefined,
): ReasonCategory {
  const r = (reason ?? '').toLowerCase();
  if (/danger|emergency|safety|threat|injur/.test(r)) return 'SAFETY';
  if (/allegation/.test(r)) return 'ALLEGATION';
  if (/complaint|frustrated|dissatisf|angry|upset/.test(r)) return 'COMPLAINT';
  if (/call ?back|call me|phone call/.test(r)) return 'CALLBACK';
  if (/purchase|buy|deal/.test(r)) return 'PURCHASE';
  if (/\bhold\b/.test(r)) return 'VEHICLE_HOLD';
  if (/human|person|assistance|staff|agent|representative/.test(r))
    return 'HUMAN_REQUEST';
  return 'OTHER';
}

const CALL_NOW =
  /\b(call me (right )?now|call me asap|right away|immediately|asap|urgent(ly)?|as soon as possible)\b/i;

const PRIORITY_RANK: Record<EscalationPriority, number> = {
  LOW: 0,
  NORMAL: 1,
  HIGH: 2,
  URGENT: 3,
};

export function priorityRank(p: EscalationPriority | string): number {
  return PRIORITY_RANK[p as EscalationPriority] ?? 1;
}

/**
 * Priority rules, highest match wins:
 *   URGENT  safety report, or urgency CRITICAL
 *   HIGH    allegation or complaint; an explicit "call me now / asap / urgent"; urgency HIGH
 *   LOW     urgency LOW
 *   NORMAL  everything else
 * `summary` is read only to spot an explicit "call me now"; nothing from it is stored.
 */
export function derivePriority(input: {
  urgency?: EscalationUrgency | string | null;
  reason?: string | null;
  summary?: string | null;
}): EscalationPriority {
  const category = reasonCategory(input.reason);
  if (category === 'SAFETY' || input.urgency === 'CRITICAL')
    return EscalationPriority.URGENT;
  if (
    category === 'ALLEGATION' ||
    category === 'COMPLAINT' ||
    input.urgency === 'HIGH' ||
    CALL_NOW.test(input.summary ?? '') ||
    CALL_NOW.test(input.reason ?? '')
  )
    return EscalationPriority.HIGH;
  if (input.urgency === 'LOW') return EscalationPriority.LOW;
  return EscalationPriority.NORMAL;
}

// ---------------------------------------------------------------- SLA

/** Minutes allowed before somebody acknowledges, counted in the department's open hours. */
export const SLA_MINUTES: Record<EscalationPriority, number> = {
  URGENT: 15,
  HIGH: 60,
  NORMAL: 4 * 60,
  LOW: 24 * 60,
};

type DayWindow = { open: number; close: number };
export type WeeklyHours = Partial<Record<WeekdayKey, DayWindow>>;

const DAYS: WeekdayKey[] = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

function parseWeek(raw: unknown): WeeklyHours | null {
  const week = asObject(raw);
  const out: WeeklyHours = {};
  for (const day of DAYS) {
    const d = asObject(week[day]);
    if (typeof d.open !== 'string' || typeof d.close !== 'string') continue;
    const open = parseClock(d.open);
    const close = parseClock(d.close);
    if (open === null || close === null || close <= open) continue;
    out[day] = { open, close };
  }
  return Object.keys(out).length ? out : null;
}

/**
 * Weekly hours for a department: its own hours when the store recorded them, otherwise the
 * store's hours, otherwise null (unknown → the SLA clock runs 24x7).
 */
export function hoursForDepartment(
  location:
    | { departmentHours?: unknown; storeHours?: unknown }
    | null
    | undefined,
  department: EscalationDepartment,
): WeeklyHours | null {
  if (!location) return null;
  const own =
    department === EscalationDepartment.GENERAL
      ? null
      : parseWeek(asObject(location.departmentHours)[department.toLowerCase()]);
  return own ?? parseWeek(location.storeHours);
}

/**
 * When the handoff must be acknowledged by. With known hours and a valid timezone the SLA
 * minutes are counted only while the department is open (DST-safe); otherwise they are
 * counted around the clock. `mode` says which, so the UI never implies business hours it
 * does not know.
 */
export function computeSlaDueAt(input: {
  from: Date;
  priority: EscalationPriority;
  hours?: WeeklyHours | null;
  timeZone?: string | null;
}): { dueAt: Date; mode: 'business_hours' | '24x7' } {
  const minutes = SLA_MINUTES[input.priority];
  const tz = input.timeZone;
  if (!input.hours || !isValidTimeZone(tz))
    return {
      dueAt: new Date(input.from.getTime() + minutes * 60_000),
      mode: '24x7',
    };
  let remaining = minutes * 60_000;
  const start = toZoned(input.from, tz);
  let day = { year: start.year, month: start.month, day: start.day };
  let weekday = start.weekday;
  // 21 days is far beyond any SLA; it only bounds the loop for a store that is never open.
  for (let i = 0; i < 21; i++) {
    const w = input.hours[weekday];
    if (w) {
      const at = (m: number) =>
        fromZoned({ ...day, hour: Math.floor(m / 60), minute: m % 60 }, tz);
      const opens = at(w.open);
      const closes = at(w.close);
      const begin = opens.getTime() > input.from.getTime() ? opens : input.from;
      if (closes.getTime() > begin.getTime()) {
        const available = closes.getTime() - begin.getTime();
        if (available >= remaining)
          return {
            dueAt: new Date(begin.getTime() + remaining),
            mode: 'business_hours',
          };
        remaining -= available;
      }
    }
    day = addDays(day, 1);
    weekday = DAYS[(DAYS.indexOf(weekday) + 1) % 7];
  }
  return {
    dueAt: new Date(input.from.getTime() + minutes * 60_000),
    mode: '24x7',
  };
}

/** Breached when nobody acknowledged by the due time. No due time → never breached. */
export function isSlaBreached(
  e: {
    slaDueAt: Date | null;
    acknowledgedAt: Date | null;
    slaBreachedAt?: Date | null;
    status?: string;
  },
  now: Date,
): boolean {
  if (e.slaBreachedAt) return true;
  if (!e.slaDueAt) return false;
  if (e.acknowledgedAt)
    return e.acknowledgedAt.getTime() > e.slaDueAt.getTime();
  if (e.status === 'RESOLVED' || e.status === 'DISMISSED') return false;
  return now.getTime() > e.slaDueAt.getTime();
}

// ---------------------------------------------------------------- notifications

export const NOTIFY_MAX_ATTEMPTS = 5;
/** Minutes to wait before attempt n+1 (index = attempts already made − 1). */
export const NOTIFY_BACKOFF_MINUTES = [1, 5, 15, 60];

export function nextNotifyAttemptAt(
  attemptsMade: number,
  now: Date,
): Date | null {
  if (attemptsMade >= NOTIFY_MAX_ATTEMPTS) return null;
  const idx = Math.max(
    0,
    Math.min(attemptsMade, NOTIFY_BACKOFF_MINUTES.length) - 1,
  );
  return new Date(now.getTime() + NOTIFY_BACKOFF_MINUTES[idx] * 60_000);
}

export const NOTIFY_REASONS = {
  noRecipientConfigured: 'no_recipient_configured',
  inAppOnly: 'in_app_only_no_verified_recipient',
  synthetic: 'synthetic_conversation',
  externalDisabled: 'in_app_only_external_notifications_disabled',
  historical: 'historical_item_awaiting_manager_review',
} as const;

export type NotificationRowState = {
  status: string;
  attemptCount: number;
  nextAttemptAt: Date | null;
  lastErrorClass: string | null;
};

/**
 * One status for the handoff from its per-recipient rows:
 *   DELIVERED  a webhook recipient answered 2xx
 *   SENT       a mail provider accepted the message (accepted is not delivered)
 *   QUEUED     something is still waiting or will be retried
 *   FAILED     every recipient failed and nothing will retry
 */
export function aggregateNotification(rows: NotificationRowState[]): {
  status: EscalationNotificationStatus;
  reason: string;
} | null {
  if (!rows.length) return null;
  const n = (s: string) => rows.filter((r) => r.status === s).length;
  const retrying = rows.filter(
    (r) => r.status === 'QUEUED' || (r.status === 'FAILED' && r.nextAttemptAt),
  ).length;
  const total = rows.length;
  if (n('DELIVERED'))
    return {
      status: EscalationNotificationStatus.DELIVERED,
      reason: `delivered_${n('DELIVERED')}_of_${total}`,
    };
  if (n('SENT'))
    return {
      status: EscalationNotificationStatus.SENT,
      reason: `accepted_by_provider_${n('SENT')}_of_${total}`,
    };
  if (retrying) {
    const last = rows.find((r) => r.lastErrorClass)?.lastErrorClass;
    return {
      status: EscalationNotificationStatus.QUEUED,
      reason: last ? `retry_scheduled:${last}` : 'queued',
    };
  }
  const classes = [
    ...new Set(rows.map((r) => r.lastErrorClass).filter(Boolean)),
  ].slice(0, 3);
  return {
    status: EscalationNotificationStatus.FAILED,
    reason: `all_recipients_failed:${classes.join(',') || 'unknown'}`,
  };
}

// ---------------------------------------------------------------- privacy

export function maskEmail(email: string | null | undefined): string | null {
  if (!email) return null;
  const [local, domain] = email.split('@');
  if (!domain) return '***';
  return `${local.slice(0, 1)}***@${domain}`;
}

export function maskPhone(phone: string | null | undefined): string | null {
  if (!phone) return null;
  const digits = phone.replace(/\D/g, '');
  return digits.length >= 4 ? `***-***-${digits.slice(-4)}` : '***';
}

export function maskName(
  first: string | null | undefined,
  last: string | null | undefined,
): string | null {
  const f = first?.trim();
  const l = last?.trim();
  if (!f && !l) return null;
  return [f ? `${f[0]}.` : null, l ? `${l[0]}.` : null]
    .filter(Boolean)
    .join(' ');
}

/**
 * Test-traffic marker. Reads a first-class `isSynthetic` column when the Conversation model has
 * one (it is being added separately) and the existing `state.synthetic` flag either way, so this
 * compiles and behaves correctly before and after that column exists.
 */
export function isSyntheticConversation(conversation: unknown): boolean {
  const c = asObject(conversation);
  return c.isSynthetic === true || asObject(c.state).synthetic === true;
}
