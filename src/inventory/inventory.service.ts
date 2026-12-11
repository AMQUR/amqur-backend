import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { InventoryVehicle } from '../chat/types/vehicle.types';
import { VehicleStatus, Prisma, InventoryFreshnessState } from '@prisma/client';

type DbClient = Prisma.TransactionClient | PrismaService;

export type UpsertVehiclesMeta = {
  source?: string;
  importRunId?: string;
  freshnessState?: InventoryFreshnessState;
  feedSourceKey?: string;
  sourceTimestamp?: Date;
  status?: VehicleStatus;
  /** When false, strip advertised price even if present in the feed. */
  publishPrices?: boolean;
  /** When false, strip photo URLs (rights not verified). */
  publishPhotos?: boolean;
  /** Optional interactive-transaction client for atomic ingest. */
  tx?: Prisma.TransactionClient;
};

@Injectable()
export class InventoryService {
  constructor(private readonly prisma: PrismaService) {}

  async upsertVehicle(params: {
    tenantId: string;
    locationId?: string | null;
    vehicle: Partial<InventoryVehicle> & { vin: string };
  }) {
    const v = params.vehicle;
    if (!v?.vin) return;

    const vin = v.vin.toUpperCase().trim();

    return this.prisma.vehicle.upsert({
      where: {
        tenantId_vin: { tenantId: params.tenantId, vin },
      },
      update: {
        stock: v.stock ?? undefined,
        year: v.year,
        make: v.make,
        model: v.model,
        trim: v.trim ?? null,
        bodyType: v.bodyType ?? null,
        drivetrain: v.drivetrain ?? null,
        transmission: v.transmission ?? null,
        fuelType: v.fuelType ?? null,
        color: v.color ?? null,
        price: v.price ?? null,
        msrp: v.msrp ?? null,
        mileage: v.mileage ?? null,
        photos: (v.photos as Prisma.InputJsonValue) ?? undefined,
        locationId: params.locationId ?? null,
        status: VehicleStatus.AVAILABLE,
        lastSeenAt: new Date(),
      },
      create: {
        vin,
        stock: v.stock ?? null,
        year: v.year ?? 0,
        make: v.make ?? 'UNKNOWN',
        model: v.model ?? 'UNKNOWN',
        trim: v.trim ?? null,
        bodyType: v.bodyType ?? null,
        drivetrain: v.drivetrain ?? null,
        transmission: v.transmission ?? null,
        fuelType: v.fuelType ?? null,
        color: v.color ?? null,
        price: v.price ?? null,
        msrp: v.msrp ?? null,
        mileage: v.mileage ?? null,
        photos: (v.photos as Prisma.InputJsonValue) ?? undefined,
        tenantId: params.tenantId,
        locationId: params.locationId ?? null,
        status: VehicleStatus.AVAILABLE,
        lastSeenAt: new Date(),
      },
    });
  }

  async upsertVehicles(
    tenantId: string,
    locationId: string | null,
    vehicles: InventoryVehicle[],
    meta?: UpsertVehiclesMeta,
  ) {
    const db: DbClient = meta?.tx ?? this.prisma;
    const now = new Date();
    const source = meta?.source ?? null;
    const importRunId = meta?.importRunId ?? null;
    const freshnessState =
      meta?.freshnessState ?? InventoryFreshnessState.FRESH;
    const feedSourceKey = meta?.feedSourceKey ?? null;
    const publishPrices = meta?.publishPrices === true;
    const publishPhotos = meta?.publishPhotos === true;

    for (const v of vehicles) {
      if (!v?.vin) continue;
      const vin = v.vin.toUpperCase().trim();
      const price = publishPrices ? (v.price ?? null) : null;
      // MSRP is also commercial pricing — suppress with the same publish gate.
      const msrp = publishPrices ? (v.msrp ?? null) : null;
      const photos = publishPhotos
        ? ((v.photos as Prisma.InputJsonValue) ?? undefined)
        : [];

      const existing = await db.vehicle.findUnique({
        where: { tenantId_vin: { tenantId, vin } },
        select: { status: true, explicitSoldEvidence: true, rawSource: true },
      });
      const keepExplicitSold =
        existing?.status === VehicleStatus.SOLD &&
        Boolean(existing.explicitSoldEvidence?.trim());
      // A staff quarantine (reason recorded on the row) survives feed upserts until release.
      const keepManualQuarantine =
        existing?.status === VehicleStatus.QUARANTINED &&
        manualQuarantineReason(existing.rawSource) !== null;

      await db.vehicle.upsert({
        where: {
          tenantId_vin: { tenantId, vin },
        },
        update: {
          stock: v.stock ?? null,
          year: v.year ?? 0,
          make: v.make ?? 'UNKNOWN',
          model: v.model ?? 'UNKNOWN',
          trim: v.trim ?? null,
          bodyType: v.bodyType ?? null,
          drivetrain: v.drivetrain ?? null,
          transmission: v.transmission ?? null,
          fuelType: v.fuelType ?? null,
          color: v.color ?? null,
          interiorColor: v.interiorColor,
          price,
          msrp,
          mileage: v.mileage ?? null,
          photos,
          condition: v.condition ?? undefined,
          locationId,
          // Never resurrect an explicitly evidenced SOLD row from a feed reappearance alone.
          ...(keepExplicitSold || keepManualQuarantine
            ? {}
            : {
                status: meta?.status ?? VehicleStatus.AVAILABLE,
                listingRemovedAt: null,
                explicitSoldEvidence: null,
              }),
          lastSeenAt: now,
          sourceTimestamp: meta?.sourceTimestamp,
          source: source ?? v.source ?? undefined,
          importRunId: importRunId ?? undefined,
          freshnessState,
          feedSourceKey: feedSourceKey ?? undefined,
        },
        create: {
          vin,
          stock: v.stock ?? null,
          year: v.year ?? 0,
          make: v.make ?? 'UNKNOWN',
          model: v.model ?? 'UNKNOWN',
          trim: v.trim ?? null,
          bodyType: v.bodyType ?? null,
          drivetrain: v.drivetrain ?? null,
          transmission: v.transmission ?? null,
          fuelType: v.fuelType ?? null,
          color: v.color ?? null,
          interiorColor: v.interiorColor,
          price,
          msrp,
          mileage: v.mileage ?? null,
          photos: photos ?? [],
          condition: v.condition ?? null,
          tenantId,
          locationId,
          status: meta?.status ?? VehicleStatus.AVAILABLE,
          lastSeenAt: now,
          sourceTimestamp: meta?.sourceTimestamp,
          source: source ?? v.source ?? null,
          importRunId,
          freshnessState,
          feedSourceKey,
        },
      });
    }
  }

  /**
   * After a *successful* snapshot for one feed source:
   * - Vehicles in that source not refreshed in this run → MISSING (not SOLD).
   * - Long-missing vehicles → REMOVED_FROM_LISTING (still not SOLD).
   * - SOLD is never inferred from absence; use {@link markExplicitlySold}.
   *
   * Scoping by feedSourceKey ensures a New feed cannot wipe Used stock (and vice versa).
   */
  async updateVehicleLifecycle(
    locationId: string,
    opts: {
      feedSourceKey?: string | null;
      /** Start of the successful import; rows with lastSeenAt >= this stay AVAILABLE. */
      snapshotStartedAt: Date;
      /** Days in MISSING before REMOVED_FROM_LISTING (default 14). */
      removedAfterDays?: number;
      tx?: Prisma.TransactionClient;
    },
  ) {
    const db: DbClient = opts.tx ?? this.prisma;
    const removedAfterDays = opts.removedAfterDays ?? 14;
    const removedThreshold = new Date(
      opts.snapshotStartedAt.getTime() - removedAfterDays * 24 * 60 * 60 * 1000,
    );
    // When feedSourceKey is omitted (legacy HTTPS), only touch rows that also lack a
    // feedSourceKey. Never let an HTTPS reconcile wipe Dial Difference SFTP stock.
    const sourceFilter = opts.feedSourceKey
      ? { feedSourceKey: opts.feedSourceKey }
      : { feedSourceKey: null };

    await db.vehicle.updateMany({
      where: {
        locationId,
        ...sourceFilter,
        status: {
          in: [
            VehicleStatus.AVAILABLE,
            VehicleStatus.IN_TRANSIT,
            VehicleStatus.HOLD,
            VehicleStatus.PENDING_RECONCILIATION,
          ],
        },
        OR: [
          { lastSeenAt: null },
          { lastSeenAt: { lt: opts.snapshotStartedAt } },
        ],
      },
      data: {
        status: VehicleStatus.MISSING,
        freshnessState: InventoryFreshnessState.DEGRADED,
      },
    });

    await db.vehicle.updateMany({
      where: {
        locationId,
        ...sourceFilter,
        status: VehicleStatus.MISSING,
        // Require a known lastSeenAt so never-seen null rows are not instantly removed.
        lastSeenAt: { lt: removedThreshold },
      },
      data: {
        status: VehicleStatus.REMOVED_FROM_LISTING,
        listingRemovedAt: new Date(),
        freshnessState: InventoryFreshnessState.STALE,
      },
    });
  }

  /**
   * Mark SOLD only with vendor/staff evidence. Absence from a feed is never enough.
   */
  async markExplicitlySold(params: {
    tenantId: string;
    vin: string;
    evidence: string;
  }) {
    const vin = params.vin.toUpperCase().trim();
    const evidence = params.evidence.trim().slice(0, 200);
    if (!evidence) throw new Error('sold_evidence_required');
    return this.prisma.vehicle.updateMany({
      where: { tenantId: params.tenantId, vin },
      data: {
        status: VehicleStatus.SOLD,
        explicitSoldEvidence: evidence,
        freshnessState: InventoryFreshnessState.UNAVAILABLE,
      },
    });
  }

  async quarantineVehicle(params: {
    tenantId: string;
    vin: string;
    reason: string;
  }) {
    const vin = params.vin.toUpperCase().trim();
    const reason = params.reason.trim().slice(0, 200);
    if (!reason) throw new Error('quarantine_reason_required');
    const rows = await this.prisma.vehicle.findMany({
      where: { tenantId: params.tenantId, vin },
      select: { id: true, rawSource: true },
    });
    for (const row of rows) {
      const prior =
        row.rawSource &&
        typeof row.rawSource === 'object' &&
        !Array.isArray(row.rawSource)
          ? (row.rawSource as Record<string, unknown>)
          : {};
      await this.prisma.vehicle.update({
        where: { id: row.id },
        data: {
          status: VehicleStatus.QUARANTINED,
          freshnessState: InventoryFreshnessState.UNAVAILABLE,
          rawSource: { ...prior, quarantineReason: reason },
        },
      });
    }
    return { count: rows.length };
  }

  /**
   * Authorized release of a manual quarantine. Computed quarantine (no recorded reason)
   * is left to reconciliation. Status returns to pending confirmation, never AVAILABLE.
   */
  async releaseQuarantine(params: {
    tenantId: string;
    vin: string;
    resolution: string;
  }) {
    const vin = params.vin.toUpperCase().trim();
    const resolution = params.resolution.trim().slice(0, 200);
    if (!resolution) throw new Error('quarantine_resolution_required');
    const rows = await this.prisma.vehicle.findMany({
      where: {
        tenantId: params.tenantId,
        vin,
        status: VehicleStatus.QUARANTINED,
      },
      select: { id: true, rawSource: true },
    });
    let released = 0;
    for (const row of rows) {
      if (manualQuarantineReason(row.rawSource) === null) continue;
      const prior =
        row.rawSource &&
        typeof row.rawSource === 'object' &&
        !Array.isArray(row.rawSource)
          ? (row.rawSource as Record<string, unknown>)
          : {};
      const rest = { ...prior };
      delete rest.quarantineReason;
      await this.prisma.vehicle.update({
        where: { id: row.id },
        data: {
          status: VehicleStatus.PENDING_RECONCILIATION,
          freshnessState: InventoryFreshnessState.DEGRADED,
          rawSource: {
            ...rest,
            quarantineReleasedAt: new Date().toISOString(),
            quarantineResolution: resolution,
          },
        },
      });
      released += 1;
    }
    return { count: released };
  }
}

function manualQuarantineReason(rawSource: unknown): string | null {
  if (!rawSource || typeof rawSource !== 'object' || Array.isArray(rawSource))
    return null;
  const reason = (rawSource as Record<string, unknown>).quarantineReason;
  return typeof reason === 'string' && reason.trim() ? reason.trim() : null;
}
