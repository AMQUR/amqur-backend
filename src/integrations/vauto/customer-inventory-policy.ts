import type { Prisma } from '@prisma/client';

export const VAUTO_SFTP_SOURCE = 'vauto_sftp:';
export const OTHER_INVENTORY_SOURCES: Prisma.VehicleWhereInput = {
  OR: [
    { source: null },
    { NOT: { source: { startsWith: VAUTO_SFTP_SOURCE } } },
  ],
};

export function vautoAgeLimitMs(): number | null {
  const minutes = Number(process.env.AMQUR_VAUTO_MAX_SOURCE_AGE_MINUTES);
  return Number.isSafeInteger(minutes) && minutes > 0 && minutes <= 525_600
    ? minutes * 60_000
    : null;
}

/**
 * Listed mode (owner decision 2026-12-08): the vendor export leaves Availability blank and
 * Disposition "R" on every row, so a unit in the current, fresh export is shown as LISTED in
 * the store's current inventory as of the export time — never as available or in stock.
 * Same semantic the group website uses. Needs a source age limit; prices and photos stay
 * under their own switches.
 */
export function vautoListedMode(): boolean {
  return (
    process.env.AMQUR_VAUTO_PUBLISH_LISTED === 'true' &&
    vautoAgeLimitMs() !== null
  );
}

/**
 * Customer replies about listed vAuto units must say "listed", never "in stock" or "available".
 * True whenever listed mode is on: the availability switch no longer turns the wording off for
 * every unit at once. A unit leaves listed wording only by its own verification — its row
 * status becomes AVAILABLE or IN_TRANSIT when lifecycle and freshness verify AND the
 * availability switch is on (inventory-reconciliation/field-verification.ts deriveRowStatus).
 */
export function vautoListingOnly(): boolean {
  return vautoListedMode();
}

/** Status clause for customer searches: listed vAuto units join the sellable statuses. */
export function customerStatusClause(
  statuses: Array<'AVAILABLE' | 'IN_TRANSIT'>,
): Prisma.VehicleWhereInput {
  if (!vautoListedMode()) return { status: { in: statuses } };
  return {
    OR: [
      { status: { in: statuses } },
      {
        status: 'PENDING_RECONCILIATION',
        source: { startsWith: VAUTO_SFTP_SOURCE },
      },
    ],
  };
}

export function customerInventoryFreshness(
  now = new Date(),
): Prisma.VehicleWhereInput {
  const ageLimit = vautoAgeLimitMs();
  const availability = process.env.AMQUR_VAUTO_PUBLISH_AVAILABILITY === 'true';
  const listed = vautoListedMode();
  if (ageLimit === null || (!availability && !listed)) {
    return OTHER_INVENTORY_SOURCES;
  }
  const statuses: Array<'AVAILABLE' | 'IN_TRANSIT' | 'PENDING_RECONCILIATION'> =
    [
      ...(availability ? (['AVAILABLE', 'IN_TRANSIT'] as const) : []),
      ...(listed ? (['PENDING_RECONCILIATION'] as const) : []),
    ];
  return {
    OR: [
      OTHER_INVENTORY_SOURCES,
      {
        source: { startsWith: VAUTO_SFTP_SOURCE },
        freshnessState: 'FRESH',
        status: { in: statuses },
        sourceTimestamp: { gte: new Date(now.getTime() - ageLimit), lte: now },
      },
    ],
  };
}

/** What the sellable check reads off a vehicle card. */
type SellableFields = {
  status?: string | null;
  source?: string | null;
  freshnessState?: string | null;
};

/**
 * A fresh vAuto unit shown under listed mode: in the store's current export, with no
 * availability field from the vendor. Customer reads already filter by export age
 * (customerInventoryFreshness); the card's own freshness state is checked again here so a
 * stale card held in memory is never treated as listed.
 */
export function isListedUnit(v: SellableFields): boolean {
  return (
    vautoListedMode() &&
    v.status === 'PENDING_RECONCILIATION' &&
    typeof v.source === 'string' &&
    v.source.startsWith(VAUTO_SFTP_SOURCE) &&
    v.freshnessState === 'FRESH'
  );
}

/**
 * The one answer to "may the assistant keep working with this vehicle?" (select it, request a
 * test drive, start a purchase request). AVAILABLE and IN_TRANSIT as before, plus listed units.
 * It says nothing about wording: a listed unit is still never called available.
 */
export function isCustomerSellable(v: SellableFields): boolean {
  return (
    v.status === 'AVAILABLE' || v.status === 'IN_TRANSIT' || isListedUnit(v)
  );
}

/** "Dec 9, 9:30 AM CST" in the store's timezone, or null when the timestamp is unusable. */
function exportTime(
  lang: 'en' | 'es',
  asOf?: string | null,
  timezone?: string | null,
): string | null {
  const at = asOf ? new Date(asOf) : null;
  if (!at || Number.isNaN(at.getTime())) return null;
  try {
    return new Intl.DateTimeFormat(lang === 'es' ? 'es-US' : 'en-US', {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZone: timezone || 'America/Chicago',
      timeZoneName: 'short',
    })
      .format(at)
      .replace(/[\u202f\u00a0]/g, ' ');
  } catch {
    return null;
  }
}

/**
 * Owner-approved sentence for one listed unit: listed in <store>'s current inventory as of
 * <export time>, confirm with the store. The answer to "is it still available?".
 */
export function listedLine(
  lang: 'en' | 'es',
  o: {
    store?: string | null;
    asOf?: string | null;
    timezone?: string | null;
    /** The feed itself marks the unit in transit: say so; it is not at the store yet. */
    inTransit?: boolean;
  },
): string {
  const when = exportTime(lang, o.asOf, o.timezone);
  if (o.inTransit) {
    if (lang === 'es')
      return `Aparece en el inventario actual de ${o.store || 'la agencia'} al ${when ?? 'último corte de inventario'}, marcado en tránsito: aún no está en la agencia — confirme la llegada con la agencia.`;
    return `It's listed in ${o.store ? `${o.store}'s` : "the store's"} current inventory as of ${when ?? 'the latest inventory export'}, marked in transit: it isn't at the store yet — please confirm arrival with the store.`;
  }
  if (lang === 'es')
    return `Aparece en el inventario actual de ${o.store || 'la agencia'} al ${when ?? 'último corte de inventario'} — confirme con la agencia.`;
  return `It's listed in ${o.store ? `${o.store}'s` : "the store's"} current inventory as of ${when ?? 'the latest inventory export'} — please confirm with the store.`;
}

const LISTED_NOTE = {
  en: 'The store confirms availability.',
  es: 'La agencia confirma la disponibilidad.',
} as const;

// "available" said of a person, a time slot or a feature of this chat is not a stock word.
const AVAILABLE_EN =
  /(?<!\b(?:I'm|I’m|I am|we're|we’re|we are|team is|advisors? (?:is|are)|someone is|staff (?:is|are)|times?|slots?|appointments?|(?:that|this) (?:isn't|isn’t|is not)) )\b(?:still |currently |now )?available(?: right now| now| today)?\b(?! (?:to (?:help|answer|chat|talk|assist)|here\b|times?\b|slots?\b|appointments?\b))/gi;
const DISPONIBLE_ES =
  /(?<!\b(?:estoy|estamos|horarios?|citas?|(?:eso|esto) no está) )\bdisponibles?\b(?! (?:para (?:ayudar|responder|atender)|aquí\b))/gi;

/** Stock words -> listed wording; text without any comes back unchanged. */
export function rewriteStockWords(text: string): string {
  return text
    .replace(
      /\b(?:still |that are |I can verify |showing as |shows as )?in stock(?: right now| for that right now)?\b/gi,
      'listed in current inventory',
    )
    .replace(/\bon (?:the|our) lot\b/gi, 'listed in current inventory')
    .replace(
      /\b(?:que )?puedo verificar en existencia\b/gi,
      'en el inventario actual',
    )
    .replace(/\ben (?:existencia|stock)\b/gi, 'en el inventario actual')
    .replace(
      /\b(?:showing as |shows as )?available in (?=(?:the|our|its|their)\b)/gi,
      'listed in ',
    )
    .replace(
      /\bdisponibles? en el inventario actual\b/gi,
      'en el inventario actual',
    )
    .replace(AVAILABLE_EN, 'listed in current inventory')
    .replace(DISPONIBLE_ES, 'en el inventario actual');
}

/**
 * Rewrites availability words for listed units ("in stock", "available", "disponible" ->
 * "listed in current inventory") and adds one line saying the store confirms availability.
 * Deterministic, so it also covers the tool lane's fixed sentences.
 */
export function listedWording(text: string, lang: 'en' | 'es'): string {
  let out = rewriteStockWords(text);
  if (!out.includes(LISTED_NOTE[lang]))
    out = `${out.trimEnd()} ${LISTED_NOTE[lang]}`;
  return out;
}

/**
 * Availability is never promised, for any unit and in any mode: "guaranteed available" and
 * its variants are reduced to the plain statement. Only phrases that tie a guarantee to
 * availability are touched (a warranty or a rate "guarantee" is someone else's subject);
 * text without such a phrase comes back unchanged.
 */
export function neverGuaranteed(text: string): string {
  return text
    .replace(
      /\bguaranteed(?: to be)?(?: still)? (?=(?:available|in stock|on the lot|listed)\b)/gi,
      '',
    )
    .replace(
      /\bavailability is guaranteed\b/gi,
      'availability is confirmed by the store',
    )
    .replace(
      /\b(?:we|I) (?:can )?guarantee (?:that )?it(?:'s|’s| is)(?: still)? (?=(?:available|in stock|on the lot)\b)/gi,
      'the store confirms whether it is ',
    )
    .replace(
      /\b(?:we|I) (?:can )?guarantee availability\b/gi,
      'the store confirms availability',
    )
    .replace(
      /\bdisponibilidad (?:está )?garantizada\b/gi,
      'disponibilidad la confirma la agencia',
    )
    .replace(
      /\bgarantizad[oa]s? (?=(?:disponibles?|en existencia|en inventario)\b)/gi,
      '',
    )
    .replace(/\b(disponibles?|en existencia) garantizad[oa]s?\b/gi, '$1');
}
