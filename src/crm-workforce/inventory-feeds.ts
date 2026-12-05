import { PrismaService } from '../prisma/prisma.service';
import { DIAL_DIFFERENCE_FEED_SOURCES } from '../integrations/vauto/dial-difference-feed-map';

export type FeedState =
  | 'ARRIVING'
  | 'STALE'
  | 'FAILING'
  | 'NOT_ARRIVING'
  | 'NOT_EXPECTED';

/**
 * For one store: each expected vAuto feed (new and used, from the Dial Difference map), whether
 * runs are arriving, how many vehicles it currently supplies, and — when nothing arrives — the
 * exact missing dependency. Read-only; never triggers an import and never touches the separate
 * Google Vehicle Listing Ads feed pipeline.
 */
export async function feedStatusForStore(
  prisma: PrismaService,
  tenantId: string,
  locationId: string,
  now = new Date(),
) {
  const loc = await prisma.location.findFirst({
    where: { id: locationId, tenantId },
    select: { slug: true, tenant: { select: { slug: true } } },
  });
  // These three values describe the request process, for existing API clients.
  // Feed health itself comes from worker receipts written to the shared database.
  const requestService = {
    syncEnabled: process.env.INVENTORY_SYNC_ENABLED === 'true',
    sftpEnabled: process.env.AMQUR_VAUTO_SFTP_ENABLED === 'true',
    sftpCredentials: [
      'AMQUR_VAUTO_SFTP_HOST',
      'AMQUR_VAUTO_SFTP_USER',
      'AMQUR_VAUTO_SFTP_PASSWORD',
      'AMQUR_VAUTO_SFTP_HOST_FINGERPRINT',
    ].every((key) => Boolean(process.env[key]?.trim())),
    configurationScope: 'request_service',
  };
  if (!loc) return { ...requestService, feeds: [], pricesPublished: false };
  const configuredAge = Number(process.env.AMQUR_VAUTO_MAX_SOURCE_AGE_MINUTES);
  const freshnessPolicyMinutes =
    Number.isFinite(configuredAge) && configuredAge > 0 ? configuredAge : null;
  const expected = DIAL_DIFFERENCE_FEED_SOURCES.filter(
    (f) => f.tenantSlug === loc.tenant.slug && f.locationSlug === loc.slug,
  );
  const feeds = await Promise.all(
    expected.map(async (feed) => {
      const where = { tenantId, locationId, feedSourceKey: feed.feedSourceKey };
      const [
        latest,
        exportReceipt,
        download,
        validation,
        lastImport,
        vehicles,
      ] = await Promise.all([
        prisma.inventoryImportRun.findFirst({
          where,
          orderBy: { startedAt: 'desc' },
        }),
        prisma.inventoryImportRun.findFirst({
          where: { ...where, sourceModifiedAt: { not: null } },
          orderBy: { sourceModifiedAt: 'desc' },
          select: { sourceModifiedAt: true },
        }),
        prisma.inventoryImportRun.findFirst({
          where: { ...where, downloadedAt: { not: null } },
          orderBy: { downloadedAt: 'desc' },
          select: { downloadedAt: true },
        }),
        prisma.inventoryImportRun.findFirst({
          where: { ...where, validatedAt: { not: null } },
          orderBy: { validatedAt: 'desc' },
          select: {
            validatedAt: true,
            recordCount: true,
            validCount: true,
            rejectedCount: true,
          },
        }),
        prisma.inventoryImportRun.findFirst({
          where: {
            ...where,
            status: 'SUCCEEDED',
            OR: [
              { errorMessage: null },
              { errorMessage: { not: 'duplicate_checksum_skipped' } },
            ],
          },
          orderBy: { completedAt: 'desc' },
          select: { startedAt: true, completedAt: true },
        }),
        prisma.vehicle.groupBy({
          by: ['status'],
          where,
          _count: { _all: true },
        }),
      ]);
      const latestExportAt = exportReceipt?.sourceModifiedAt ?? null;
      const currentInventoryCount = vehicles.reduce(
        (count, group) => count + group._count._all,
        0,
      );
      const vehiclesAvailable = vehicles
        .filter(
          (group) =>
            group.status === 'AVAILABLE' || group.status === 'IN_TRANSIT',
        )
        .reduce((count, group) => count + group._count._all, 0);
      const freshness =
        latestExportAt === null || freshnessPolicyMinutes === null
          ? 'unknown'
          : now.getTime() - latestExportAt.getTime() >
              freshnessPolicyMinutes * 60_000
            ? 'stale'
            : 'fresh';
      const failed =
        latest?.status === 'FAILED' || latest?.status === 'REJECTED_ANOMALY';
      const state: FeedState = !latest
        ? 'NOT_ARRIVING'
        : freshness === 'stale'
          ? 'STALE'
          : failed
            ? 'FAILING'
            : lastImport
              ? 'ARRIVING'
              : 'NOT_ARRIVING';
      const lastError = failed
        ? (latest.errorMessage ?? latest.status).slice(0, 200)
        : null;
      const connected =
        latest?.sourceModifiedAt ||
        latest?.downloadedAt ||
        latest?.errorMessage === 'no_export_file'
          ? true
          : lastError &&
              /^sftp_(host_key_mismatch|auth_failed|transport_failed)$/.test(
                lastError,
              )
            ? false
            : null;
      return {
        feedSourceKey: feed.feedSourceKey,
        name: feed.displayName,
        condition: feed.condition,
        state,
        connected,
        latestExportAt,
        lastDownloadAt: download?.downloadedAt ?? null,
        lastValidationAt: validation?.validatedAt ?? null,
        lastRunAt: latest?.startedAt ?? null,
        lastSuccessAt: lastImport?.completedAt ?? null,
        importDurationMs: lastImport?.completedAt
          ? lastImport.completedAt.getTime() - lastImport.startedAt.getTime()
          : null,
        rowCount: validation?.recordCount ?? null,
        validRowCount: validation?.validCount ?? null,
        invalidRowCount: validation?.rejectedCount ?? null,
        currentInventoryCount,
        vehiclesAvailable,
        freshness,
        lastError,
        missingDependency: !latest
          ? ['No import receipt from the vAuto worker']
          : lastError
            ? [lastError]
            : [],
      };
    }),
  );
  const pricesPublished =
    (await prisma.vehicle.count({
      where: {
        tenantId,
        locationId,
        feedSourceKey: { in: expected.map((f) => f.feedSourceKey) },
        status: { in: ['AVAILABLE', 'IN_TRANSIT'] },
        price: { not: null },
      },
    })) > 0;
  return { ...requestService, feeds, freshnessPolicyMinutes, pricesPublished };
}

/**
 * What changed in a store's inventory in the last `hours`: vehicles added, now missing from
 * the feed, or removed (never "sold" without vendor evidence), plus VINs this store lists that
 * another dealership OF THE SAME GROUP also lists as available (a data problem to check first).
 */
export async function inventoryChanges(
  prisma: PrismaService,
  tenantId: string,
  locationId: string,
  hours = 24,
  now = new Date(),
) {
  const since = new Date(
    now.getTime() - Math.min(Math.max(hours, 1), 168) * 3_600_000,
  );
  const sel = {
    vin: true,
    stock: true,
    year: true,
    make: true,
    model: true,
    trim: true,
    status: true,
    lastSeenAt: true,
    listingRemovedAt: true,
    createdAt: true,
  } as const;
  const [added, missing, removed, mine] = await Promise.all([
    prisma.vehicle.findMany({
      where: { tenantId, locationId, createdAt: { gte: since } },
      select: sel,
      take: 100,
      orderBy: { createdAt: 'desc' },
    }),
    prisma.vehicle.findMany({
      where: {
        tenantId,
        locationId,
        status: { in: ['MISSING', 'PENDING_RECONCILIATION'] },
        updatedAt: { gte: since },
      },
      select: sel,
      take: 100,
    }),
    prisma.vehicle.findMany({
      where: { tenantId, locationId, listingRemovedAt: { gte: since } },
      select: sel,
      take: 100,
    }),
    prisma.vehicle.findMany({
      where: {
        tenantId,
        locationId,
        status: { in: ['AVAILABLE', 'IN_TRANSIT'] },
      },
      select: { vin: true },
      take: 5000,
    }),
  ]);
  // Only dealerships of the SAME dealer group are compared: another client's inventory, or even
  // the fact that it lists a VIN, is never revealed. A store with no group gets no comparison.
  const own = await prisma.tenant.findUnique({
    where: { id: tenantId },
    select: { dealerGroupId: true },
  });
  const siblings = own?.dealerGroupId
    ? (
        await prisma.tenant.findMany({
          where: { dealerGroupId: own.dealerGroupId, id: { not: tenantId } },
          select: { id: true },
        })
      ).map((t) => t.id)
    : [];
  const dupes =
    mine.length && siblings.length
      ? await prisma.vehicle.findMany({
          where: {
            vin: { in: mine.map((v) => v.vin) },
            tenantId: { in: siblings },
            status: { in: ['AVAILABLE', 'IN_TRANSIT'] },
          },
          select: { vin: true, tenant: { select: { name: true } } },
          take: 100,
        })
      : [];
  return {
    since,
    added,
    missing,
    removed,
    duplicateVinsElsewhere: dupes.map((d) => ({
      vin: d.vin,
      alsoListedBy: d.tenant.name,
    })),
  };
}
