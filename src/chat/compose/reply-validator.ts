/**
 * Grounding validator for model-composed replies.
 *
 * The model may phrase, reorder, shorten, answer more directly, add general automotive
 * knowledge and handle small talk. It may NOT introduce dealership facts. Practical checks:
 *  1. complete output (no cut-off sentence, not empty, not absurdly long)
 *  2. every number it states (money, %, plain numbers, clock times) exists in an allowed
 *     source: the server draft, tool facts, the customer's own recent words, live-info data
 *  3. no commitment words ("confirmed", "booked", "approved", "notified", "reserved", "on
 *     hold", "guaranteed", "sold to you") unless the draft itself used them
 *  4. limiting words survive where the related claim is repeated: an appointment mentioned
 *     → "request"; a monthly amount → "estimate"; the credit app → "preview" when the draft
 *     said preview; an in-transit vehicle offered for a drive/pickup → "transit"
 *  5. no scores ("24-17") or forecasts presented as live unless live data was provided
 *  6. a count is not replaced by a vague word ("5 Gladiators" → "several Gladiators")
 * Harmless wording changes never fail the check.
 */
export type ValidationResult = { ok: true } | { ok: false; reasons: string[] };

const NUM =
  /(?<![A-Za-z0-9])\$?\d[\d,]*(?:\.\d+)?%?(?![A-Za-z0-9])|\b\d{1,2}(?::\d{2})?\s?(?:am|pm)\b/gi;

export function numbersIn(text: string): string[] {
  return (text.match(NUM) ?? []).map((x) =>
    x
      .toLowerCase()
      .replace(/[$,\s]/g, '')
      .replace(/\.00$/, '')
      .replace(/%$/, ''),
  );
}

const COMMIT =
  /\b(confirmed|booked|approved|pre-?approved|notified|reserved|on hold|guaranteed|locked in|sold to you|confirmad[oa]s?|reservad[oa]s?|(?:pre)?aprobad[oa]s?|agendad[oa]s?|notificad[oa]s?|garantizad[oa]s?)\b/i;

/** Words that stand in for a count ("several", "varios") when the number itself was dropped. */
const VAGUE_COUNT =
  /\b(several|a few|some|many|plenty|a number of|a couple|multiple|numerous|varios|varias|algunos|algunas|muchos|muchas|unos cuantos|unas cuantas|un par)\b/gi;

export type FinanceApprovalFlag =
  | 'approval_claim'
  | 'guaranteed_rate'
  | 'real_apr'
  | 'unguarded_apr_percent';

const FINANCE_APPROVAL_PATTERNS: Array<{
  flag: FinanceApprovalFlag;
  re: RegExp;
}> = [
  {
    flag: 'approval_claim',
    re: /\b(you'?re|you are|we got you|you got) (?:all )?(?:approved|pre-?approved)\b/i,
  },
  {
    flag: 'approval_claim',
    re: /\b(will be|you'll be|you would be) approved\b/i,
  },
  {
    flag: 'guaranteed_rate',
    re: /\bguaranteed (?:apr|interest rate|rate|financing|payment|approval)\b/i,
  },
  {
    flag: 'guaranteed_rate',
    re: /\b(?:apr|interest rate|rate|payment|financing) (?:is )?guaranteed\b/i,
  },
  {
    flag: 'real_apr',
    re: /\b(your|the) (?:real|actual|true) (?:apr|interest rate|rate)\b/i,
  },
];

function unguardedAprPercent(text: string): boolean {
  const re = /\b(\d+(?:\.\d+)?)\s*%\s*(?:apr|interest rate|rate)\b/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const window = text
      .slice(Math.max(0, m.index - 72), m.index + m[0].length + 48)
      .toLowerCase();
    if (
      !/\b(estimat|example|illustrat|ballpark|rough(?:ly)?|about|around|demo)\b/.test(
        window,
      )
    )
      return true;
  }
  return false;
}

/** Banned approval / guaranteed-rate / unlabeled APR claims in finance education replies. */
export function flagsBannedFinanceApprovalPhrases(
  text: string,
): FinanceApprovalFlag[] {
  const flags: FinanceApprovalFlag[] = [];
  for (const { flag, re } of FINANCE_APPROVAL_PATTERNS) {
    if (re.test(text) && !flags.includes(flag)) flags.push(flag);
  }
  if (unguardedAprPercent(text) && !flags.includes('unguarded_apr_percent'))
    flags.push('unguarded_apr_percent');
  return flags;
}

const FINANCE_CONTEXT =
  /\b(financ|credit|apr|payment|loan|lease|pre-?approv|interest rate)\b/i;

export function validateComposedReply(params: {
  reply: string;
  draft: string;
  /** tool results / verified facts (strings) */
  facts: string[];
  /** the customer's recent messages (their own numbers are fine to repeat) */
  customerText: string[];
  /** live data shown to the model (weather periods etc.) */
  liveText?: string;
}): ValidationResult {
  const reasons: string[] = [];
  const r = params.reply.trim();
  const d = params.draft;
  if (!r) return { ok: false, reasons: ['empty'] };
  if (!/[.!?…)"”’]\s*$/.test(r)) reasons.push('truncated');
  // Concise customer replies: reject walls of text so the orchestrator falls
  // back to the (policy-tightened) server draft. Detailed asks can still pass
  // via a higher ceiling when the draft itself is long.
  const draftLen = d.trim().length;
  const maxLen = draftLen > 500 ? 900 : 480;
  if (r.length > maxLen) reasons.push('too_long');
  const qMarks = (r.replace(/https?:\/\/\S+/gi, '').match(/\?/g) ?? []).length;
  if (qMarks > 1) reasons.push('multiple_questions');
  const sentenceApprox = r
    .replace(/\b(U\.S|U\.K|Inc|Ltd|Dr|Mr|Mrs|Ms)\./gi, (m) =>
      m.replace(/\./g, ''),
    )
    .split(/(?<=[.!?…])\s+/)
    .filter((s) => s.trim()).length;
  if (draftLen <= 500 && sentenceApprox > 2) reasons.push('too_many_sentences');
  if (/\b(i'?d be more than happy|great question|absolutely[!])/i.test(r))
    reasons.push('banned_filler');

  const allowed = new Set(
    [d, ...params.facts, ...params.customerText, params.liveText ?? ''].flatMap(
      numbersIn,
    ),
  );
  const unsupported = numbersIn(r).filter((n) => !allowed.has(n));
  if (unsupported.length)
    reasons.push(`unsupported_numbers:${[...new Set(unsupported)].join(',')}`);

  // "I found 5 Gladiators" must not come back as "several": a vague quantity word the draft
  // did not use, together with a draft number that is gone, is a dropped count.
  const vague = (r.match(VAGUE_COUNT) ?? []).filter(
    (w) => !new RegExp(`\\b${w}\\b`, 'i').test(d),
  );
  if (vague.length) {
    const kept = new Set(numbersIn(r));
    const dropped = numbersIn(d).filter((n) => !kept.has(n));
    if (dropped.length)
      reasons.push(`dropped_count:${[...new Set(dropped)].join(',')}`);
  }

  const commit = COMMIT.exec(r);
  if (commit && !new RegExp(`\\b${commit[1]}\\b`, 'i').test(d))
    reasons.push(`commitment_word:${commit[1].toLowerCase()}`);

  const low = r.toLowerCase();
  const dl = d.toLowerCase();
  if (
    /\brequest/.test(dl) &&
    /\b(appointment|visit|test drive|service visit)\b/.test(low) &&
    !/\brequest/.test(low)
  )
    reasons.push('dropped_request_status');
  if (
    /\bestimate/.test(dl) &&
    /(\$[\d,]+\s*(?:a|per|\/)\s*mo|a month|per month)/.test(low) &&
    !/\bestimat/.test(low)
  )
    reasons.push('dropped_estimate_label');
  if (
    /\bpreview\b/.test(dl) &&
    /credit app/.test(low) &&
    !/\bpreview\b/.test(low)
  )
    reasons.push('dropped_preview_label');
  if (
    /in transit/.test(dl) &&
    /\b(test drive|drive it|take it home|pick it up|on the lot)\b/.test(low) &&
    !/transit|isn.t (?:here|on the lot)|not (?:here|on the lot)|arriv/.test(low)
  )
    reasons.push('dropped_in_transit');
  if (
    /\b\d{1,3}\s?-\s?\d{1,3}\b/.test(r) &&
    !params.liveText &&
    !/\b\d{1,3}\s?-\s?\d{1,3}\b/.test(d)
  )
    reasons.push('score_like_without_live_data');

  if (FINANCE_CONTEXT.test(d) || FINANCE_CONTEXT.test(r)) {
    for (const flag of flagsBannedFinanceApprovalPhrases(r))
      reasons.push(`finance_${flag}`);
  }

  return reasons.length ? { ok: false, reasons } : { ok: true };
}
