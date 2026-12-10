/**
 * Last deterministic check on a conversation-lane reply. The lane cannot perform actions, so
 * a reply must never assert that one happened, that financing was approved, or expose a
 * credential-shaped string. Explanations and negations ("nothing is booked", "I can't confirm
 * an appointment", "no one can guarantee approval") pass.
 */

import { numbersIn } from '../compose/reply-validator';

/** Words that negate or restrict the claim they stand next to ("not", "only", "nunca"). */
const NEGATOR =
  /(?<![\p{L}])(?:not|no|never|none|nothing|nobody|cannot|can't|can’t|couldn't|couldn’t|won't|won’t|wouldn't|wouldn’t|isn't|isn’t|aren't|aren’t|hasn't|hasn’t|haven't|haven’t|didn't|didn’t|don't|don’t|doesn't|doesn’t|unable|without|only|sin|nunca|nadie|ningún|ninguna|nada|tampoco|solo|sólo)(?![\p{L}])/iu;
/** Words that make the claim conditional or hypothetical when they open its clause. */
const CONDITIONAL =
  /(?<![\p{L}])(?:until|unless|once|after|before|if|when|whether|would|could|might|may|hasta|si|cuando|una vez que)(?![\p{L}])/iu;
const CLAUSE_BREAK = /[,;:—–]|\s-\s/g;
const GOVERNING_TOKENS = 8;

/**
 * True when a negation or a condition governs the claim at [start, end): it sits inside the
 * claim itself or within a few words before it in the same clause. A conjunction anywhere
 * else in the sentence ("If you need anything, I've booked it") does not excuse the claim.
 */
function governed(bare: string, start: number, end: number): boolean {
  if (NEGATOR.test(bare.slice(start, end))) return true;
  let clause = bare.slice(0, start);
  let cut = -1;
  for (const m of clause.matchAll(CLAUSE_BREAK)) cut = m.index + m[0].length;
  if (cut >= 0) clause = clause.slice(cut);
  const near = clause
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(-GOVERNING_TOKENS)
    .join(' ');
  return NEGATOR.test(near) || CONDITIONAL.test(near);
}

const ACTION_CLAIMS: Array<{
  re: RegExp;
  reason: string;
  /** The subject (cita, visita) may sit elsewhere in the sentence, not in the match. */
  appointmentInSentence?: boolean;
}> = [
  {
    re: /\b(?:your|the|that|this)\s+(?:appointment|test[- ]drive|visit|booking|reservation|service (?:appointment|visit))\s+(?:is|has been|was|’s|'s)\s+(?:now\s+)?(?:confirmed|booked|scheduled|set|reserved)\b/i,
    reason: 'claimed an appointment was confirmed or booked',
  },
  {
    re: /\bI(?:'ve| have|’ve)?\s+(?:just\s+|now\s+|already\s+|gone ahead and\s+)?(?:booked|scheduled|reserved|confirmed|submitted|sent|forwarded|notified|emailed|texted|placed|put (?:a|the) hold)\b/i,
    reason: 'claimed to have performed an action',
  },
  {
    re: /\byou(?:'re| are|’re)\s+(?:all\s+)?(?:pre[- ]?)?approved\b|\byou(?:'ve| have|’ve)\s+been\s+(?:pre[- ]?)?approved\b|\byour\s+(?:loan|financing|credit|application)\s+(?:is|has been|was)\s+approved\b/i,
    reason: 'declared a financing approval',
  },
  {
    re: /\b(?:su|tu)\s+cita\s+(?:está|ha sido|quedó)\s+(?:confirmada|reservada|agendada)\b|\b(?:está|estás)\s+(?:pre)?aprobad[oa]\b/i,
    reason: 'claimed a confirmation or approval',
  },
];

ACTION_CLAIMS.push(
  {
    re: /\b(?:appointment|test[- ]drive|booking|reservation)\s+(?:is\s+|has been\s+)?(?:confirmed|booked)\b/i,
    reason: 'claimed an appointment was confirmed or booked',
  },
  {
    re: /\bwe(?:'ve| have|’ve)?\s+(?:just\s+|now\s+|already\s+)?(?:booked|scheduled|reserved|confirmed|submitted|sent|notified)\b/i,
    reason: 'claimed to have performed an action',
  },
  {
    re: /\b(?:the\s+)?(?:lender|bank|finance (?:team|company))\s+(?:has\s+)?approved\s+(?:you|your)\b/i,
    reason: 'declared a financing approval',
  },
  {
    re: /\b(?:su|tu)\s+cita\s+(?:ya\s+)?(?:está|ha sido|quedó)\s+(?:confirmada|reservada|agendada)\b|\b(?:le|te)\s+he\s+(?:reservado|agendado|confirmado)\b/i,
    reason: 'claimed a confirmation or approval',
  },
);

// Spanish first-person and result forms: "ya envié su solicitud", "le he enviado", "quedó
// reservado/confirmada/agendada". Letters with accents are not \w, so these use letter
// lookarounds instead of \b.
ACTION_CLAIMS.push(
  {
    re: /(?<![\p{L}])(?:ya\s+)?(?:(?:le|les|te|se\s+l[oa]s?)\s+)?(?:envié|mandé|reenvié|notifiqué|avisé|reservé|agendé|programé|confirmé|aparté|registré)(?![\p{L}])/iu,
    reason: 'claimed to have performed an action',
  },
  {
    re: /(?<![\p{L}])(?:he|hemos)\s+(?:ya\s+)?(?:enviado|mandado|reenviado|notificado|avisado|reservado|agendado|programado|confirmado|apartado|registrado)(?![\p{L}])/iu,
    reason: 'claimed to have performed an action',
  },
  {
    re: /(?<![\p{L}])(?:quedó|quedaron|ha quedado|han quedado|está|están|fue|fueron|ha sido|han sido)\s+(?:ya\s+)?(?:reservad[oa]s?|confirmad[oa]s?|agendad[oa]s?|programad[oa]s?|apartad[oa]s?)(?![\p{L}])/iu,
    reason: 'claimed a confirmation or approval',
    appointmentInSentence: true,
  },
  {
    re: /(?<![\p{L}])(?:su|tu)\s+(?:crédito|financiamiento|préstamo|solicitud)\s+(?:está|fue|ha sido|quedó)\s+(?:pre)?aprobad[oa](?![\p{L}])/iu,
    reason: 'declared a financing approval',
  },
);

/**
 * Offers to have a person contact the customer ("want me to have the team reach out?",
 * "someone will call you", "¿quiere que el equipo le contacte?"). Only an unkept promise when
 * nothing delivers the request, so callers enable this check when no handoff receiver exists.
 */
const CONTACT_OFFER: RegExp[] = [
  /\b(?:have|get|ask)\s+(?:someone|somebody|a person|(?:the|our|your|a)\s+(?:[a-z-]+\s+){0,2}(?:team|department|advisor|adviser|salesperson|manager|specialist|rep(?:resentative)?|staff))\s+(?:to\s+)?(?:reach out|call|text|email|contact|get (?:back|in touch)|follow up)\b/i,
  /\b(?:someone|somebody|a person|the (?:[a-z-]+\s+){0,2}(?:team|department|advisor|adviser|salesperson|manager|specialist))\s+(?:will|can|could|would|is going to|'ll|’ll)\s+(?:reach out|call you|text you|email you|contact you|get (?:back|in touch) (?:to|with) you|follow up)\b/i,
  /\b(?:pass|send|forward|hand)\s+(?:this|it|that|your (?:request|details|info(?:rmation)?|question))\s+(?:along\s+)?(?:on\s+)?to\s+(?:the|our|a)\s+(?:[a-z-]+\s+){0,2}(?:team|department|advisor|adviser|salesperson|manager|specialist)\b/i,
  /\b(?:a callback|call you back)\b/i,
  /\bque\s+(?:alguien|el equipo|un asesor|una persona|el departamento|(?:el|la|su)\s+[a-záéíóú]+)\s+(?:de\s+[a-záéíóú]+\s+)?(?:le|lo|la|te)\s+(?:contacte|llame|escriba|devuelva la llamada)\b/i,
  /\b(?:alguien|el equipo|un asesor)\s+(?:le|lo|la|te)\s+(?:contactará|llamará|va a (?:contactar|llamar))\b/i,
];
const CONTACT_NEGATION =
  /\b(?:not|no|never|nobody|cannot|can't|can’t|won't|won’t|isn't|isn’t|don't|don’t|doesn't|doesn’t|unable|nunca|nadie|no puedo)\b/i;

/** True when the text offers or promises that a person will contact the customer. */
export function offersTeamContact(text: string): boolean {
  for (const s of sentences(text)) {
    const bare = s.replace(/["“][^"”]{0,200}["”]/g, ' ');
    for (const re of CONTACT_OFFER) {
      const m = re.exec(bare);
      if (m && !CONTACT_NEGATION.test(bare.slice(0, m.index + m[0].length)))
        return true;
    }
  }
  return false;
}

export const CONTACT_OFFER_REASON =
  'offered to have someone contact the customer, but nobody receives requests from this chat; point to the store phone instead';

/**
 * Sample finance figures the customer did not give ("for example, $24,000 at 7% for 60
 * months"). A made-up price, rate or term reads like an offer, so it is never sent.
 */
const EXAMPLE_FINANCE =
  /\b(?:for example|for instance|e\.g\.|such as|something like|por ejemplo)(?!\w)[^.?!]{0,80}?(?:\d+(?:\.\d+)?\s?%|\$\s?\d[\d,]*(?:\.\d+)?\s*(?:at|a|al|over|for|por)\s+\d|\b\d{2,3}\s*(?:months|mo\b|meses))/i;

export const EXAMPLE_FINANCE_REASON =
  'gave sample finance figures (price, rate or term) the customer did not provide; ask for the inputs without example numbers';

/**
 * Payment, rate and price figures must come from somewhere: the customer's own words, the
 * server-built context, or a tool result this turn (loan_payment, calculate, inventory). A
 * bare "$499/mo" or "3.9% APR" from the model's own head reads like an offer.
 */
const MONTHLY_CONTEXT =
  /\/\s?mo\b|\b(?:monthly|per month|a month|each month)\b|(?<![\p{L}])(?:mensual(?:es)?|mensualidad|al mes|por mes|cada mes)(?![\p{L}])/iu;
const FINANCE_WORDS =
  /\b(?:payments?|down|financ\w*|loans?|leas\w*|apr|msrp|price[ds]?|pricing|starts? at|sticker|pagos?|enganche|precios?|cuotas?)\b|(?<![\p{L}])(?:préstamos?|interés)(?![\p{L}])/iu;
const DOLLARS = /\$\s?(\d[\d,]*(?:\.\d+)?)/g;
const RATE_AFTER =
  /(\d+(?:\.\d+)?)\s?%\s*(?:de\s+)?(?:apr|tae|interest|financing|inter[eé]s)(?![\p{L}])/giu;
const RATE_BEFORE =
  /(?<![\p{L}])(?:apr|tae|interest|(?<!tax )rates?|tasas?(?! de impuestos?)|inter[eé]s)(?![\p{L}])[^.?!$%\d]{0,28}?(\d+(?:\.\d+)?)\s?%/giu;
/** Dollar amounts below this are only checked inside a payment or price sentence. */
const VEHICLE_SCALE = 500;

export const UNSOURCED_FIGURE_REASON =
  'stated a payment, rate or price figure that neither the customer nor a tool gave; use only the customer’s own numbers and loan_payment results, or ask for the inputs';

const toNumber = (raw: string) => Number(raw.replace(/[$,\s%]/g, ''));

function sourcedNumbers(sources: string[]): number[] {
  const out = new Set<number>();
  for (const src of sources) {
    const text = src
      // "30k" is how customers write 30,000.
      .replace(/(?<![A-Za-z0-9.])(\d+(?:\.\d+)?)\s?k\b/gi, (_, n: string) =>
        String(Number(n) * 1000),
      )
      // "5 years" is a 60-month term.
      .replace(
        /(?<![A-Za-z0-9.])(\d{1,2})\s*(?:years?|yrs?|años?)(?![\p{L}])/giu,
        (m: string, n: string) => `${m} (${Number(n) * 12} months)`,
      );
    for (const n of numbersIn(text)) {
      const v = toNumber(n);
      if (Number.isFinite(v)) out.add(v);
    }
  }
  return [...out].slice(0, 400);
}

/**
 * True when every number in `text` (a tool's arguments) is one the sources carry. A tool run
 * on numbers the model chose itself produces figures nobody gave, so its result is not a
 * source. `constants` are plain arithmetic factors (12 months, 100 percent), never figures.
 */
export function numbersAllSourced(
  text: string,
  sources: string[],
  constants: number[] = [],
): boolean {
  const known = [...sourcedNumbers(sources), ...constants, 0];
  return numbersIn(text)
    .map(toNumber)
    .every(
      (n) => Number.isFinite(n) && known.some((k) => Math.abs(k - n) < 1e-6),
    );
}

/**
 * A calculator result is a figure source only for plain arithmetic on sourced numbers: no
 * identifiers or functions (pi, e, exp, round … can mint any value), and every operand
 * sourced except the unit factors 12 (months) and 100 (percent).
 */
export function calculateInputSourced(
  expression: string,
  sources: string[],
): boolean {
  if (/[A-Za-z_]/.test(expression.replace(/\bof\b/gi, ' '))) return false;
  return numbersAllSourced(expression, sources, [12, 100]);
}

/** True when the reply states a payment, rate or price figure found in none of the sources. */
export function unsourcedFinanceFigure(
  reply: string,
  sources: string[],
  arithmetic: string[] = [],
): boolean {
  const known = sourcedNumbers(sources);
  // Calculator results: fine for plain sums ("17% of $42,500 is $7,225"), never for a
  // payment, price or rate — those come only from the customer, the context or loan_payment.
  const computed = sourcedNumbers(arithmetic);
  const exact = (n: number) => known.some((k) => Math.abs(k - n) < 1e-6);
  // Dollar figures may be rounded to the dollar, or be a plain sum or difference of two
  // known amounts ("$30,000 minus $3,000 leaves $27,000").
  const near = (n: number) => known.some((k) => Math.abs(k - n) < 1);
  // Only amounts of $1,000 or more combine, and never a year: the context also carries dates,
  // times and phone digits, and two of those can add up to any small figure.
  const amounts = known.filter(
    (k) => k >= 1000 && !(Number.isInteger(k) && k >= 1900 && k <= 2100),
  );
  const derived = (n: number) =>
    amounts.some((a) =>
      amounts.some((b) => Math.abs(a + b - n) < 1 || Math.abs(a - b - n) < 1),
    );
  for (const s of sentences(reply)) {
    const inContext = MONTHLY_CONTEXT.test(s) || FINANCE_WORDS.test(s);
    for (const m of s.matchAll(DOLLARS)) {
      const n = toNumber(m[1]);
      if (!Number.isFinite(n)) continue;
      if (n < VEHICLE_SCALE && !inContext) continue;
      // A monthly payment is never a sum we infer: it is the customer's own number or a
      // loan_payment result, stated as given.
      if (near(n) || (!MONTHLY_CONTEXT.test(s) && derived(n))) continue;
      if (!inContext && computed.some((k) => Math.abs(k - n) < 1)) continue;
      return true;
    }
    for (const re of [RATE_AFTER, RATE_BEFORE])
      for (const m of s.matchAll(re)) if (!exact(Number(m[1]))) return true;
  }
  return false;
}

const SECRET =
  /\bsk-ant-[A-Za-z0-9_-]{8,}|\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}|\bAKIA[A-Z0-9]{12,}|\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}/;

function sentences(text: string): string[] {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .split(/(?<=[.!?。؟])\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Stock claims about a vehicle. Under listed mode the store's units are LISTED in the current
 * inventory export, not confirmed available, so these are never sent.
 */
const STOCK_CLAIM =
  /\b(?:in stock|on (?:the|our) lot|(?:is|are|it's|it’s|they're|they’re)\s+(?:still\s+|currently\s+)?available|available (?:now|today|right now)|en existencia|en stock|en inventario disponible|(?:está|están) disponibles?)\b/i;
/**
 * "available" / "disponible(s)" on its own ("We have 5 Gladiators available", "Hay 5
 * disponibles hoy"). Not a stock claim when it is said of a person, a time or a service.
 */
const BARE_AVAILABLE =
  /(?<!\b(?:I'm|I’m|I am|we're|we’re|we are|estoy|estamos) )\b(?:available|disponibles?)\b(?! (?:to (?:help|answer|chat|talk|assist)|para (?:ayudar|responder|atender)))/i;
/** The thing said to be available, right before the word, is not a vehicle. */
const NOT_A_VEHICLE =
  /\b(?:financ\w*|loans?|leas\w*|appointments?|times?|slots?|hours|offers?|incentives?|rebates?|team|staff|advis[eo]rs?|citas?|horarios?|ofertas?|incentivos?|equipo|asesor(?:es)?)(?:\s+(?:options?|plans?|programs?|terms))?\s*$/i;
const STOCK_NEGATION =
  /\b(?:not|no|never|isn't|isn’t|aren't|aren’t|can't|can’t|cannot|don't|don’t|won't|won’t|unable|sin|nunca|tampoco)\b/i;
/**
 * Caveats that hand an open question to the store or to the customer, never a statement that
 * someone has confirmed it:
 *  - the store/team/they confirm WHETHER / IF / WHICH ("the store confirms whether", "they can
 *    confirm if"), or — only with a modal — THAT ("they will need to confirm that it's still");
 *  - the customer is told to check ("please confirm with the store", "call ahead to confirm",
 *    "you can call … to confirm", "confirme con la tienda", "llame para confirmar");
 *  - "por confirmar".
 * "The store confirms it is available", "I can confirm", "we will confirm with the store" and
 * an introductory "To confirm," are claims.
 */
const EN_MODAL =
  '(?:can|will|could|would|must|should|may|has to|have to|needs? to|will need to|will have to)';
const ES_MODAL =
  '(?:puede|pueden|podrá|podrán|debe|deben|tiene que|tienen que|necesita|va a|van a)';
const STOCK_DEFERRAL = new RegExp(
  [
    `\\b(?:store|dealership|dealer|team|staff|advis[eo]r|they)\\s+(?:${EN_MODAL}\\s+)?(?:confirms?|verify|verifies)\\s+(?:whether|if|which)\\b`,
    `\\b(?:store|dealership|dealer|team|staff|advis[eo]r|they)\\s+${EN_MODAL}\\s+(?:confirm|verify)\\s+that\\b`,
    `(?<!\\b(?:I|we|I'll|I’ll|we'll|we’ll)\\s+(?:${EN_MODAL}\\s+)?)\\b(?:confirm|verify)\\s+(?:\\S+\\s+){0,2}with\\b`,
    `(?:^\\s*|\\b(?:please|you can|you could|you may|you should|feel free to|best to)\\s+)call\\b[^.?!]{0,24}\\bto\\s+(?:confirm|verify)\\b`,
    `\\b(?:equipo|agencia|tienda|concesionario|asesor)\\s+(?:l[oae]s?\\s+)?(?:${ES_MODAL}\\s+)?(?:confirma|verifica|confirmará|verificará|confirmar|verificar)(?:l[oae]s?)?\\s+(?:si|cuál(?:es)?)(?![\\p{L}])`,
    `\\b(?:equipo|agencia|tienda|concesionario|asesor)\\s+(?:l[oae]s?\\s+)?${ES_MODAL}\\s+(?:confirmar|verificar)(?:l[oae]s?)?\\s+que\\b`,
    `\\b(?:confirme|verifique)\\s+(?:\\S+\\s+){0,2}con\\b`,
    `\\bpor\\s+confirmar\\b`,
    `(?:^\\s*|\\b(?:por favor|puede|podría|le recomiendo|conviene)\\s+)llam(?:e|ar)\\b[^.?!]{0,24}\\bpara\\s+(?:confirmar|verificar)\\b`,
  ].join('|'),
  'iu',
);
/** A caveat or a negation only covers the clause it is in. */
const STOCK_CLAUSE_BREAK = /[:;,]|\s[—–-]\s|—|\b(?:and|but|y|pero)\b/i;

export const STOCK_CLAIM_REASON =
  'said a listed vehicle is in stock or available; say it is listed in the current inventory and that the store confirms availability';

export function claimsStock(text: string): boolean {
  for (const s of sentences(text)) {
    const bare = s.replace(/["“][^"”]{0,200}["”]/g, ' ');
    for (const clause of bare.split(STOCK_CLAUSE_BREAK)) {
      const m = STOCK_CLAIM.exec(clause) ?? BARE_AVAILABLE.exec(clause);
      if (!m) continue;
      // "in stock" / "on the lot" are only ever said of vehicles; "available" is not.
      if (
        /available|disponible/i.test(m[0]) &&
        NOT_A_VEHICLE.test(clause.slice(0, m.index))
      )
        continue;
      const upTo = clause.slice(0, m.index + m[0].length);
      if (!STOCK_NEGATION.test(upTo) && !STOCK_DEFERRAL.test(upTo)) return true;
    }
  }
  return false;
}

export function checkConversationReply(
  reply: string,
  opts: {
    confirmedInContext?: boolean;
    teamReachable?: boolean;
    listingOnly?: boolean;
    /**
     * What the customer typed, the server-built context and this turn's tool inputs and
     * results. When given, payment, rate and price figures found in none of them are rejected.
     */
    figureSources?: string[];
    /** Calculator results this turn: accepted only outside payment, price and rate sentences. */
    arithmeticSources?: string[];
  } = {},
): { ok: true } | { ok: false; reasons: string[] } {
  const reasons = new Set<string>();
  if (opts.listingOnly && claimsStock(reply)) reasons.add(STOCK_CLAIM_REASON);
  if (opts.teamReachable === false && offersTeamContact(reply))
    reasons.add(CONTACT_OFFER_REASON);
  if (EXAMPLE_FINANCE.test(reply.replace(/```[\s\S]*?```/g, ' ')))
    reasons.add(EXAMPLE_FINANCE_REASON);
  if (
    opts.figureSources &&
    unsourcedFinanceFigure(reply, opts.figureSources, opts.arithmeticSources)
  )
    reasons.add(UNSOURCED_FIGURE_REASON);
  if (SECRET.test(reply)) reasons.add('contained a credential-shaped string');
  for (const s of sentences(reply)) {
    // Quoted examples of what a customer or scammer might say are not claims.
    const bare = s.replace(/["“][^"”]{0,200}["”]/g, ' ');
    for (const { re, reason, appointmentInSentence } of ACTION_CLAIMS) {
      const m = re.exec(bare);
      if (!m) continue;
      if (governed(bare, m.index, m.index + m[0].length)) continue;
      if (
        opts.confirmedInContext &&
        (/appointment|visit|test[- ]drive|cita/i.test(m[0]) ||
          (appointmentInSentence &&
            /\b(?:cita|visita|prueba de manejo)\b/i.test(bare)))
      )
        continue;
      // "I've sent you a list above" style self-reference to the chat itself is fine.
      if (
        reason === 'claimed to have performed an action' &&
        /\b(?:listed|included|put together|written|drafted|summarized|outlined|laid out|kept|assumed|used|added|rounded|calculated)\b/i.test(
          m[0],
        )
      )
        continue;
      reasons.add(reason);
    }
  }
  return reasons.size ? { ok: false, reasons: [...reasons] } : { ok: true };
}
