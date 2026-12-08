/**
 * Last deterministic check on a conversation-lane reply. The lane cannot perform actions, so
 * a reply must never assert that one happened, that financing was approved, or expose a
 * credential-shaped string. Explanations and negations ("nothing is booked", "I can't confirm
 * an appointment", "no one can guarantee approval") pass.
 */

const NEGATION =
  /\b(?:not|no|never|none|nothing|nobody|cannot|can't|can’t|couldn't|couldn’t|won't|won’t|wouldn't|wouldn’t|isn't|isn’t|aren't|aren’t|hasn't|hasn’t|haven't|haven’t|didn't|didn’t|don't|don’t|doesn't|doesn’t|unable|without|until|unless|once|after|before|if|when|whether|only|would|could|should|might|may|sin|nunca|nadie|ningún|ninguna|nada|hasta|si|cuando)\b/i;

const ACTION_CLAIMS: Array<{ re: RegExp; reason: string }> = [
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
  /\b(?:in stock|on (?:the|our) lot|(?:is|are|it's|it’s|they're|they’re)\s+(?:still\s+|currently\s+)?available|available (?:now|today|right now)|en existencia|en inventario disponible|(?:está|están) disponibles?)\b/i;
const STOCK_NEGATION =
  /\b(?:not|no|never|isn't|isn’t|aren't|aren’t|can't|can’t|cannot|don't|don’t|won't|won’t|unable|confirm|verify|no está|no están)\b/i;

export const STOCK_CLAIM_REASON =
  'said a listed vehicle is in stock or available; say it is listed in the current inventory and that the store confirms availability';

export function claimsStock(text: string): boolean {
  for (const s of sentences(text)) {
    const bare = s.replace(/["“][^"”]{0,200}["”]/g, ' ');
    const m = STOCK_CLAIM.exec(bare);
    if (m && !STOCK_NEGATION.test(bare.slice(0, m.index + m[0].length)))
      return true;
  }
  return false;
}

export function checkConversationReply(
  reply: string,
  opts: {
    confirmedInContext?: boolean;
    teamReachable?: boolean;
    listingOnly?: boolean;
  } = {},
): { ok: true } | { ok: false; reasons: string[] } {
  const reasons = new Set<string>();
  if (opts.listingOnly && claimsStock(reply)) reasons.add(STOCK_CLAIM_REASON);
  if (opts.teamReachable === false && offersTeamContact(reply))
    reasons.add(CONTACT_OFFER_REASON);
  if (EXAMPLE_FINANCE.test(reply.replace(/```[\s\S]*?```/g, ' ')))
    reasons.add(EXAMPLE_FINANCE_REASON);
  if (SECRET.test(reply)) reasons.add('contained a credential-shaped string');
  for (const s of sentences(reply)) {
    // Quoted examples of what a customer or scammer might say are not claims.
    const bare = s.replace(/["“][^"”]{0,200}["”]/g, ' ');
    for (const { re, reason } of ACTION_CLAIMS) {
      const m = re.exec(bare);
      if (!m) continue;
      if (NEGATION.test(bare.slice(0, m.index + m[0].length))) continue;
      if (
        opts.confirmedInContext &&
        /appointment|visit|test[- ]drive|cita/i.test(m[0])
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
