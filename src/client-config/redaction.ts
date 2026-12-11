import type { ConfigChange } from './client-config.types';

export const REDACTED = '[REDACTED]';

const SECRET_KEY =
  /secret|password|passwd|token|api[-_]?key|authorization|credential|ciphertext|authtag|\biv\b|private[-_]?key|signature|cookie|fingerprint|mfa/i;
const PII_KEY =
  /e-?mail|recipient|destination|first[-_]?name|last[-_]?name|full[-_]?name|evidence|ssn|dob|birth/i;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

const maskEmail = (m: string) => {
  const at = m.lastIndexOf('@');
  const domain = m.slice(at + 1);
  const dot = domain.lastIndexOf('.');
  return `${m[0]}***@${domain[0]}***${dot > 0 ? domain.slice(dot) : ''}`;
};

/**
 * Make one value safe for an audit row. A secret-named field is replaced outright; a
 * person/contact-named field is masked; any e-mail address inside any string is masked.
 * Store phone numbers and addresses are public business facts and are kept.
 */
export function redactValue(field: string, value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value ?? null;
  if (SECRET_KEY.test(field)) return REDACTED;
  if (typeof value === 'string') {
    if (PII_KEY.test(field)) {
      const masked = value.replace(EMAIL, maskEmail);
      return masked !== value ? masked : REDACTED;
    }
    return value.replace(EMAIL, maskEmail).slice(0, 2000);
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (value instanceof Date) return value.toISOString();
  if (depth > 6) return REDACTED;
  if (Array.isArray(value))
    return value.slice(0, 200).map((v) => redactValue(field, v, depth + 1));
  if (typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [
        k,
        redactValue(k, v, depth + 1),
      ]),
    );
  return REDACTED;
}

const same = (a: unknown, b: unknown) =>
  JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** Field-level before/after for the fields that actually changed, already redacted. */
export function diffForAudit(
  before: Record<string, unknown> | null,
  after: Record<string, unknown> | null,
  fields?: readonly string[],
): ConfigChange[] {
  const keys = fields ?? [
    ...new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]),
  ];
  const out: ConfigChange[] = [];
  for (const field of keys) {
    const b = before?.[field];
    const a = after?.[field];
    if (same(b, a)) continue;
    out.push({
      field,
      before: redactValue(field, b),
      after: redactValue(field, a),
    });
  }
  return out;
}
