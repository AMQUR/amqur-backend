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

/** Customer replies about vAuto units must say "listed", never "in stock" or "available". */
export function vautoListingOnly(): boolean {
  return (
    vautoListedMode() && process.env.AMQUR_VAUTO_PUBLISH_AVAILABILITY !== 'true'
  );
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

const LISTED_NOTE = {
  en: 'The store confirms availability.',
  es: 'La agencia confirma la disponibilidad.',
} as const;

/**
 * Rewrites availability words for listed units ("in stock" -> "listed in current inventory")
 * and adds one line saying the store confirms availability. Deterministic, so it also covers
 * the tool lane's fixed sentences.
 */
export function listedWording(text: string, lang: 'en' | 'es'): string {
  let out = text
    .replace(
      /\b(?:still |that are |I can verify |showing as |shows as )?in stock(?: right now| for that right now)?\b/gi,
      'listed in current inventory',
    )
    .replace(/\bon (?:the|our) lot\b/gi, 'listed in current inventory')
    .replace(
      /\b(?:que )?puedo verificar en existencia\b/gi,
      'en el inventario actual',
    )
    .replace(/\ben existencia\b/gi, 'en el inventario actual');
  if (!out.includes(LISTED_NOTE[lang]))
    out = `${out.trimEnd()} ${LISTED_NOTE[lang]}`;
  return out;
}
