import { normalizeEmail, normalizePhone } from './contact-identity';

/**
 * Cross-conversation lead dedupe — pure decision logic (docs/LEAD_DEDUPE.md).
 *
 * A second conversation by the same person about the same thing must not produce a second
 * delivery to the store. Everything here is conservative: when in doubt the answer is "new
 * lead", because a wrongly suppressed lead is worse than a duplicate one. A name is never
 * part of the match.
 */
export type DedupeDepartment = 'SALES' | 'SERVICE' | 'PARTS';

export type DedupeFacts = {
  department: DedupeDepartment;
  /** Coarse intent: test_drive | appointment | trade | finance | hold | purchase | callback | service | parts | general */
  intent: string;
  /** `vin:…` | `stock:…` | `model:<year>|<model>` | null (no vehicle) */
  vehicleKey: string | null;
  /** An explicit, specific request such as a test-drive time: `appointment:2026-12-12T15:00` */
  requestKey: string | null;
};

export type DedupeConfig = { enabled: boolean; windowHours: number };

export const DEDUPE_WINDOW_DEFAULT_HOURS = 72;
export const DEDUPE_WINDOW_MIN_HOURS = 1;
export const DEDUPE_WINDOW_MAX_HOURS = 24 * 30;
export const DEDUPE_FLAG_KEY = 'leadDedupe';

/** Per-tenant setting, stored in the tenant config JSON (`Tenant.featureFlags.leadDedupe`). */
export function readDedupeConfig(featureFlags: unknown): DedupeConfig {
  const raw =
    featureFlags && typeof featureFlags === 'object'
      ? (featureFlags as Record<string, unknown>)[DEDUPE_FLAG_KEY]
      : null;
  const o =
    raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const h = Number(o.windowHours);
  return {
    enabled: o.enabled !== false,
    windowHours:
      Number.isFinite(h) && h > 0
        ? Math.min(
            DEDUPE_WINDOW_MAX_HOURS,
            Math.max(DEDUPE_WINDOW_MIN_HOURS, Math.round(h)),
          )
        : DEDUPE_WINDOW_DEFAULT_HOURS,
  };
}

/** Validation for the settings endpoint: out-of-bounds values are refused, not clamped. */
export function validateDedupeConfigInput(input: {
  enabled?: unknown;
  windowHours?: unknown;
}): { ok: true; value: Partial<DedupeConfig> } | { ok: false; error: string } {
  const value: Partial<DedupeConfig> = {};
  if (input.enabled !== undefined) {
    if (typeof input.enabled !== 'boolean')
      return { ok: false, error: 'enabled must be true or false' };
    value.enabled = input.enabled;
  }
  if (input.windowHours !== undefined) {
    const h = Number(input.windowHours);
    if (
      !Number.isInteger(h) ||
      h < DEDUPE_WINDOW_MIN_HOURS ||
      h > DEDUPE_WINDOW_MAX_HOURS
    )
      return {
        ok: false,
        error: `windowHours must be a whole number from ${DEDUPE_WINDOW_MIN_HOURS} to ${DEDUPE_WINDOW_MAX_HOURS}`,
      };
    value.windowHours = h;
  }
  if (value.enabled === undefined && value.windowHours === undefined)
    return { ok: false, error: 'nothing to change' };
  return { ok: true, value };
}

export function normalizeContact(c: {
  phone?: string | null;
  email?: string | null;
}): { phone: string | null; email: string | null } {
  return { phone: normalizePhone(c.phone), email: normalizeEmail(c.email) };
}

/** VIN, else stock, else model + year, else none. */
export function vehicleKeyOf(v: {
  vin?: string | null;
  stock?: string | null;
  model?: string | null;
  year?: number | null;
}): string | null {
  const vin = v.vin?.trim().toUpperCase();
  if (vin && /^[A-HJ-NPR-Z0-9]{17}$/.test(vin)) return `vin:${vin}`;
  const stock = v.stock?.trim().toUpperCase();
  if (stock) return `stock:${stock}`;
  const model = v.model?.trim().toLowerCase().replace(/\s+/g, ' ');
  if (model && v.year) return `model:${v.year}|${model}`;
  return null;
}

export function parseDedupeFacts(raw: unknown): DedupeFacts | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (
    o.department !== 'SALES' &&
    o.department !== 'SERVICE' &&
    o.department !== 'PARTS'
  )
    return null;
  if (typeof o.intent !== 'string' || !o.intent) return null;
  return {
    department: o.department,
    intent: o.intent,
    vehicleKey: typeof o.vehicleKey === 'string' ? o.vehicleKey : null,
    requestKey: typeof o.requestKey === 'string' ? o.requestKey : null,
  };
}

export type DedupeIncoming = {
  tenantId: string;
  locationId: string | null;
  phone: string | null;
  email: string | null;
  facts: DedupeFacts;
  isSynthetic: boolean;
};

export type DedupeCandidate = {
  id: string;
  tenantId: string;
  locationId: string | null;
  phone: string | null;
  email: string | null;
  createdAt: Date;
  facts: DedupeFacts | null;
  isSynthetic: boolean;
  /** The store was (or is being) handed this lead: a delivery in motion or a CRM sync. */
  deliveryInMotion: boolean;
};

export type CandidateVerdict =
  | 'duplicate'
  | 'unrelated'
  | 'contact_conflict'
  | 'outside_window'
  | 'different_location'
  | 'no_facts'
  | 'different_department'
  | 'different_vehicle'
  | 'different_intent'
  | 'new_contact_channel'
  | 'new_request'
  | 'original_not_delivered';

export function matchedOn(
  a: { phone: string | null; email: string | null },
  b: { phone: string | null; email: string | null },
): 'phone' | 'email' | 'phone+email' | null {
  const phone = !!a.phone && a.phone === b.phone;
  const email = !!a.email && a.email === b.email;
  if (phone && email) return 'phone+email';
  return phone ? 'phone' : email ? 'email' : null;
}

/** How one existing lead relates to the incoming submission. Checks are ordered: isolation first. */
export function judgeCandidate(
  inc: DedupeIncoming,
  c: DedupeCandidate,
  cfg: DedupeConfig,
  now: Date,
): CandidateVerdict {
  // Never across tenants, and test traffic never matches real traffic (either way round).
  if (c.tenantId !== inc.tenantId || c.isSynthetic !== inc.isSynthetic)
    return 'unrelated';
  if (!matchedOn(inc, c)) return 'unrelated';
  // Same phone with a different e-mail (or the reverse) is NOT the same identity.
  if (
    (inc.phone && c.phone && inc.phone !== c.phone) ||
    (inc.email && c.email && inc.email !== c.email)
  )
    return 'contact_conflict';
  const age = now.getTime() - c.createdAt.getTime();
  if (age < 0 || age > cfg.windowHours * 3_600_000) return 'outside_window';
  if ((c.locationId ?? null) !== (inc.locationId ?? null))
    return 'different_location';
  if (!c.facts) return 'no_facts';
  if (c.facts.department !== inc.facts.department)
    return 'different_department';
  if ((c.facts.vehicleKey ?? null) !== (inc.facts.vehicleKey ?? null))
    return 'different_vehicle';
  if (c.facts.intent !== inc.facts.intent) return 'different_intent';
  if ((inc.phone && !c.phone) || (inc.email && !c.email))
    return 'new_contact_channel';
  if (inc.facts.requestKey && inc.facts.requestKey !== c.facts.requestKey)
    return 'new_request';
  // Suppressing against a lead the store never got would lose the customer's request.
  if (!c.deliveryInMotion) return 'original_not_delivered';
  return 'duplicate';
}

export const SUPPRESS_REASON = 'same_contact_vehicle_intent_within_window';

/** A conversation stays linked to another lead only while BOTH contact values still match. */
export const fullContactMatch = (
  a: { phone: string | null; email: string | null },
  b: { phone: string | null; email: string | null },
): boolean => matchedOn(a, b) === 'phone+email';

export type DedupeDecision =
  | {
      outcome: 'suppress';
      leadId: string;
      matchedOn: 'phone+email';
      reason: typeof SUPPRESS_REASON;
    }
  | {
      outcome: 'new';
      /** Recorded on the new lead for staff. Never a merge. */
      hint?: { kind: string; leadId: string };
    };

const HINT_VERDICTS: readonly CandidateVerdict[] = [
  'contact_conflict',
  'new_contact_channel',
  'new_request',
  'original_not_delivered',
];

export function decideDedupe(
  inc: DedupeIncoming,
  candidates: DedupeCandidate[],
  cfg: DedupeConfig,
  now: Date,
): DedupeDecision {
  if (!cfg.enabled) return { outcome: 'new' };
  if (!inc.phone && !inc.email) return { outcome: 'new' };
  const judged = candidates
    .map((c) => ({ c, verdict: judgeCandidate(inc, c, cfg, now) }))
    .sort((a, b) => b.c.createdAt.getTime() - a.c.createdAt.getTime());
  const duplicates = judged.filter((j) => j.verdict === 'duplicate');
  if (duplicates.length === 1) {
    const c = duplicates[0].c;
    // Contact details typed into a chat are unverified. One matching value (a phone OR an
    // e-mail) is not enough to treat two conversations as the same person and hold a lead
    // back: both must match. A single-channel match is delivered normally with a hint.
    if (matchedOn(inc, c) !== 'phone+email')
      return {
        outcome: 'new',
        hint: { kind: 'possible_duplicate:single_channel', leadId: c.id },
      };
    return {
      outcome: 'suppress',
      leadId: c.id,
      matchedOn: 'phone+email',
      reason: SUPPRESS_REASON,
    };
  }
  // More than one equal match: a human decides — no silent merge.
  if (duplicates.length > 1)
    return {
      outcome: 'new',
      hint: {
        kind: 'possible_duplicate:ambiguous',
        leadId: duplicates[0].c.id,
      },
    };
  for (const verdict of HINT_VERDICTS) {
    const hit = judged.find((j) => j.verdict === verdict);
    if (hit)
      return {
        outcome: 'new',
        hint: {
          kind:
            verdict === 'contact_conflict'
              ? 'possible_duplicate'
              : `related:${verdict}`,
          leadId: hit.c.id,
        },
      };
  }
  return { outcome: 'new' };
}
