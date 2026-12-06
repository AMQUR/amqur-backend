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

export function customerInventoryFreshness(
  now = new Date(),
): Prisma.VehicleWhereInput {
  const ageLimit = vautoAgeLimitMs();
  if (
    process.env.AMQUR_VAUTO_PUBLISH_AVAILABILITY !== 'true' ||
    ageLimit === null
  ) {
    return OTHER_INVENTORY_SOURCES;
  }
  return {
    OR: [
      OTHER_INVENTORY_SOURCES,
      {
        source: { startsWith: VAUTO_SFTP_SOURCE },
        freshnessState: 'FRESH',
        status: { in: ['AVAILABLE', 'IN_TRANSIT'] },
        sourceTimestamp: { gte: new Date(now.getTime() - ageLimit), lte: now },
      },
    ],
  };
}
