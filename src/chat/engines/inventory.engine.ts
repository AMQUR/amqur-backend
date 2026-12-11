import {
  customerInventoryFreshness,
  customerStatusClause,
  OTHER_INVENTORY_SOURCES,
  VAUTO_SFTP_SOURCE,
  vautoAgeLimitMs,
} from '../../integrations/vauto/customer-inventory-policy';
import { Injectable } from '@nestjs/common';
import { Prisma, Vehicle, VehicleStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import type { InventoryVehicle } from '../types/vehicle.types';
import { FEATURE_SYNONYMS } from '../understanding/turn-understanding';
import {
  groupScopeFor,
  groupVehicleScope,
} from '../../group-routing/group-read-scope';
import { isProductionTier } from '../../config/deployment-tier';
import {
  fieldVerified,
  stockNumberAmbiguous,
} from '../../inventory-reconciliation/field-verification';

export type InventoryCriteria = {
  tenantId: string;
  locationId?: string | null;
  /** When the dealer group permits cross-rooftop search, pass all permitted location ids. */
  locationIds?: string[] | null;
  query?: string;
  make?: string;
  model?: string;
  year?: number;
  yearMin?: number;
  maxPrice?: number;
  maxMileage?: number;
  color?: string;
  bodyType?: string;
  drivetrain?: string;
  condition?: 'new' | 'used' | 'certified';
  fuel?: 'electric' | 'hybrid' | 'gas' | 'diesel';
  features?: string[];
  includeInTransit?: boolean;
  sortBy?: 'price_asc' | 'price_desc' | 'miles_asc' | 'newest';
  limit?: number;
};

export type StaffInventoryFilters = {
  tenantId: string;
  locationId?: string | null;
  vin?: string;
  stock?: string;
  make?: string;
  model?: string;
  q?: string;
  limit?: number;
};

export type StaffInventorySearch = StaffInventoryFilters & {
  year?: number;
  trim?: string;
  condition?: 'new' | 'used' | 'certified';
  status?: VehicleStatus;
  minPrice?: number;
  maxPrice?: number;
  cursor?: string;
};

function vautoCardFreshness(v: Vehicle): Vehicle['freshnessState'] {
  if (!v.sourceTimestamp) return 'UNAVAILABLE';
  if (v.freshnessState !== 'FRESH') return v.freshnessState;
  const ageLimit = vautoAgeLimitMs();
  const age = Date.now() - v.sourceTimestamp.getTime();
  if (ageLimit === null || age < 0) return 'UNAVAILABLE';
  return age > ageLimit ? 'STALE' : 'FRESH';
}

export function vehicleHasFeature(
  features: unknown,
  canonical: string,
): boolean | null {
  if (!Array.isArray(features) || features.length === 0) return null; // unknown, not "no"
  const hay = features.map((f) => String(f).toLowerCase()).join(' | ');
  const syns = [canonical, ...(FEATURE_SYNONYMS[canonical] ?? [])];
  return syns.some((s) => hay.includes(s.trim().toLowerCase()));
}

/**
 * inventory.search / inventory.getVehicle tool. Facts come only from the Vehicle table that
 * feed ingestion maintains. No payment math here (FinancialAssumptionPolicy owns that), no
 * stock/demo imagery, and no mutation of authoritative inventory.
 */
export const SYNTHETIC_SOURCE = 'synthetic_demo';

/**
 * Body-type words a customer (or the model) uses, mapped to the spellings feeds store.
 * vAuto writes "4D Sport Utility" / "4D Crew Cab", so "SUV" or "Truck" alone matched nothing.
 */
export function bodyTypeTerms(bodyType: string): string[] {
  const b = bodyType.trim().toLowerCase();
  if (b === 'suv' || b.includes('sport utility'))
    return ['SUV', 'Sport Utility'];
  if (b === 'truck' || b === 'pickup')
    return [
      'truck',
      'pickup',
      'Crew Cab',
      'Quad Cab',
      'Regular Cab',
      'Extended Cab',
      'King Cab',
    ];
  if (b === 'van' || b === 'minivan') return ['van'];
  return [bodyType.trim()];
}

@Injectable()
export class InventoryEngine {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Synthetic demo vehicles (source=synthetic_demo) exist for local/demo and isolated
   * staging (DEPLOYMENT_TIER=staging). On the production deployment tier they are invisible
   * to every customer-facing read, so a fixture can never be presented as dealership stock.
   * Do not use NODE_ENV alone — hosted staging also runs NODE_ENV=production.
   */
  static liveOnly(): Prisma.VehicleWhereInput {
    return isProductionTier() ? { NOT: { source: SYNTHETIC_SOURCE } } : {};
  }

  /**
   * Which tenant's vehicles a customer-facing read covers: always exactly `tenantId` — except
   * inside a group-site conversation's read scope, where a read for the GROUP SITE tenant
   * covers the group's listed rooftops (each with its own location filter) instead. The
   * widening itself lives in group-routing/group-read-scope.ts; this is its only caller, and
   * staff browse never uses it.
   */
  private static ownerScope(tenantId: string): Prisma.VehicleWhereInput {
    const group = groupScopeFor(tenantId);
    if (!group) return { tenantId };
    group.outcome.reads += 1;
    return groupVehicleScope(group.searchable);
  }

  /** True when this read is a group-site read (the member clause carries the locations). */
  private static groupRead(tenantId: string): boolean {
    return !!groupScopeFor(tenantId);
  }

  /** What kind of inventory backs this rooftop — drives honest "no match" wording. */
  async sourceKind(
    tenantId: string,
    locationId: string | null | undefined,
  ): Promise<'synthetic' | 'live' | 'mixed' | 'empty'> {
    const where: Prisma.VehicleWhereInput = {
      ...(locationId && !InventoryEngine.groupRead(tenantId)
        ? { OR: [{ locationId }, { locationId: null }] }
        : {}),
      ...InventoryEngine.ownerScope(tenantId),
      ...InventoryEngine.liveOnly(),
    };
    const [synthetic, total] = await Promise.all([
      this.prisma.vehicle.count({
        where: { ...where, source: SYNTHETIC_SOURCE },
      }),
      this.prisma.vehicle.count({ where }),
    ]);
    if (!total) return 'empty';
    if (synthetic === total) return 'synthetic';
    return synthetic ? 'mixed' : 'live';
  }

  static toCard(
    v: Vehicle,
  ): InventoryVehicle & { features?: string[]; condition?: string | null } {
    const fromVauto = v.source?.startsWith(VAUTO_SFTP_SOURCE) === true;
    // Per-field policy for vAuto units: the publish switch is a hard gate, and the field's
    // own verification record must also say verified. Either one missing withholds the value.
    const showPrice =
      !fromVauto ||
      (process.env.AMQUR_VAUTO_PUBLISH_PRICES === 'true' &&
        fieldVerified(v.fieldVerification, 'price'));
    const showPhotos =
      !fromVauto ||
      (process.env.AMQUR_VAUTO_PUBLISH_PHOTOS === 'true' &&
        fieldVerified(v.fieldVerification, 'photos'));
    // A stock number two VINs of the store share does not identify a unit: it is not quoted.
    const stockAmbiguous =
      fromVauto && stockNumberAmbiguous(v.fieldVerification);
    return {
      id: v.id,
      vin: v.vin,
      stock: stockAmbiguous ? null : v.stock,
      year: v.year,
      make: v.make,
      model: v.model,
      trim: v.trim ?? undefined,
      price: showPrice ? (v.price ?? undefined) : undefined,
      msrp: showPrice ? (v.msrp ?? undefined) : undefined,
      mileage: v.mileage ?? undefined,
      color: v.color ?? undefined,
      drivetrain: v.drivetrain ?? undefined,
      bodyType: v.bodyType ?? undefined,
      transmission: v.transmission ?? undefined,
      fuelType: v.fuelType ?? undefined,
      photos:
        showPhotos && Array.isArray(v.photos)
          ? (v.photos as unknown[])
              .filter(
                (p): p is string =>
                  typeof p === 'string' && /^https:\/\//.test(p),
              )
              .slice(0, 12)
          : [],
      features: Array.isArray(v.features)
        ? (v.features as unknown[]).map(String).slice(0, 60)
        : undefined,
      condition: v.condition,
      status: v.status,
      locationId: v.locationId,
      lastSeenAt:
        (fromVauto ? v.sourceTimestamp : v.lastSeenAt)?.toISOString() ?? null,
      source: v.source ?? null,
      simulated: v.source === SYNTHETIC_SOURCE,
      freshnessState: fromVauto
        ? vautoCardFreshness(v)
        : (v.freshnessState ?? null),
      ...(fromVauto &&
      v.lifecycleState === 'IN_TRANSIT' &&
      fieldVerified(v.fieldVerification, 'lifecycle')
        ? { lifecycle: 'IN_TRANSIT' as const }
        : {}),
    };
  }

  private customerSearchWhere(
    c: InventoryCriteria,
  ): Prisma.VehicleWhereInput[] {
    const AND: Prisma.VehicleWhereInput[] = [
      InventoryEngine.ownerScope(c.tenantId),
      InventoryEngine.liveOnly(),
      customerInventoryFreshness(),
      customerStatusClause(
        c.includeInTransit === false
          ? ['AVAILABLE']
          : ['AVAILABLE', 'IN_TRANSIT'],
      ),
    ];
    if (InventoryEngine.groupRead(c.tenantId)) {
      // group-site read: each rooftop's own locations are already in the member clause
    } else if (c.locationIds?.length)
      AND.push({ locationId: { in: c.locationIds } });
    else if (c.locationId)
      AND.push({ OR: [{ locationId: c.locationId }, { locationId: null }] });
    if (c.make) AND.push({ make: { equals: c.make, mode: 'insensitive' } });
    if (c.model)
      AND.push({
        model: { contains: c.model.replace(/s$/i, ''), mode: 'insensitive' },
      });
    if (c.year) AND.push({ year: c.year });
    if (c.yearMin) AND.push({ year: { gte: c.yearMin } });
    const priceSort = c.sortBy === 'price_asc' || c.sortBy === 'price_desc';
    if (c.maxPrice !== undefined) AND.push({ price: { lte: c.maxPrice } });
    if (priceSort) AND.push({ price: { not: null } });
    if (
      (c.maxPrice !== undefined || priceSort) &&
      process.env.AMQUR_VAUTO_PUBLISH_PRICES !== 'true'
    ) {
      AND.push(OTHER_INVENTORY_SOURCES);
    }
    if (c.maxMileage) AND.push({ mileage: { lte: c.maxMileage } });
    if (c.color)
      AND.push({ color: { contains: c.color, mode: 'insensitive' } });
    if (c.bodyType)
      AND.push({
        OR: bodyTypeTerms(c.bodyType).map((term) => ({
          bodyType: { contains: term, mode: 'insensitive' as const },
        })),
      });
    if (c.drivetrain) {
      const dt =
        c.drivetrain === '4WD' ? ['4WD', '4x4', 'Four'] : [c.drivetrain];
      AND.push({
        OR: dt.map((d) => ({
          drivetrain: { contains: d, mode: 'insensitive' as const },
        })),
      });
    }
    if (c.condition) {
      AND.push(
        c.condition === 'used'
          ? {
              OR: [
                {
                  condition: { in: ['used', 'certified', 'Used', 'Certified'] },
                },
              ],
            }
          : { condition: { equals: c.condition, mode: 'insensitive' } },
      );
    }
    if (c.fuel === 'electric')
      AND.push({ fuelType: { contains: 'electric', mode: 'insensitive' } });
    if (c.fuel === 'hybrid')
      AND.push({
        OR: [
          { fuelType: { contains: 'hybrid', mode: 'insensitive' } },
          { trim: { contains: '4xe', mode: 'insensitive' } },
        ],
      });
    if (c.fuel === 'diesel')
      AND.push({ fuelType: { contains: 'diesel', mode: 'insensitive' } });
    const q = c.query?.trim();
    if (q && !c.model && !c.make) {
      const terms = q
        .toLowerCase()
        .split(/\s+/)
        .filter((w) => w.length > 2)
        .slice(0, 4);
      for (const term of terms) {
        AND.push({
          OR: [
            { make: { contains: term, mode: 'insensitive' } },
            { model: { contains: term, mode: 'insensitive' } },
            { trim: { contains: term, mode: 'insensitive' } },
          ],
        });
      }
    }
    return AND;
  }

  /**
   * Exact number of customer-visible matches. searchVehicles returns at most `limit` rows, so
   * its length is not a total: quoting it as "N listed" understated real stock. Null when a
   * feature filter applies (that filter runs after the query, so a DB count would overstate).
   */
  async countVehicles(c: InventoryCriteria): Promise<number | null> {
    if (c.features?.length) return null;
    return this.prisma.vehicle.count({
      where: { AND: this.customerSearchWhere(c) },
    });
  }

  /**
   * New / used split of the customer-visible matches, ignoring any condition filter in `c`:
   * "2 new" alone hid three used units of the same model. Certified counts as used, the way
   * the search treats it; rows with no usable condition are reported as `other`.
   */
  async conditionCounts(
    c: InventoryCriteria,
  ): Promise<{ new: number; used: number; other: number } | null> {
    if (c.features?.length) return null;
    const rows = await this.prisma.vehicle.groupBy({
      by: ['condition'],
      where: { AND: this.customerSearchWhere({ ...c, condition: undefined }) },
      _count: { _all: true },
    });
    const out = { new: 0, used: 0, other: 0 };
    for (const r of rows) {
      const k = (r.condition ?? '').trim().toLowerCase();
      const n = r._count._all;
      if (k === 'new') out.new += n;
      else if (k === 'used' || k === 'certified') out.used += n;
      else out.other += n;
    }
    return out;
  }

  async searchVehicles(c: InventoryCriteria) {
    const AND = this.customerSearchWhere(c);
    const orderBy: Prisma.VehicleOrderByWithRelationInput[] =
      c.sortBy === 'price_asc'
        ? [{ price: 'asc' }]
        : c.sortBy === 'price_desc'
          ? [{ price: 'desc' }]
          : c.sortBy === 'miles_asc'
            ? [{ mileage: 'asc' }]
            : [{ lastSeenAt: 'desc' }, { createdAt: 'desc' }];
    const rows = await this.prisma.vehicle.findMany({
      where: { AND },
      orderBy,
      take: Math.min(c.limit ?? 24, 60),
    });
    let cards = rows.map(InventoryEngine.toCard);
    if (c.features?.length) {
      // Only VERIFIED feature data can satisfy a feature constraint; unknown ≠ match.
      cards = cards.filter((v) =>
        c.features!.every((f) => vehicleHasFeature(v.features, f) === true),
      );
    }
    return cards;
  }

  async getVehiclesByVin(tenantId: string, vins: string[]) {
    const rows = await this.prisma.vehicle.findMany({
      where: {
        ...InventoryEngine.ownerScope(tenantId),
        vin: { in: vins.map((v) => v.toUpperCase()) },
        ...InventoryEngine.liveOnly(),
        AND: [customerInventoryFreshness()],
      },
    });
    const byVin = new Map(rows.map((r) => [r.vin, InventoryEngine.toCard(r)]));
    return vins
      .map((v) => byVin.get(v.toUpperCase()))
      .filter((v): v is NonNullable<typeof v> => !!v);
  }

  /** Caller must check status before claiming availability. vAuto requires a current sellable source. */
  async getVehicleByVin(tenantId: string, vin: string) {
    const row = await this.prisma.vehicle.findFirst({
      where: {
        ...InventoryEngine.ownerScope(tenantId),
        vin: vin.toUpperCase(),
        ...InventoryEngine.liveOnly(),
        AND: [customerInventoryFreshness()],
      },
    });
    return row ? InventoryEngine.toCard(row) : null;
  }

  async getVehicleByStock(tenantId: string, stock: string) {
    const row = await this.prisma.vehicle.findFirst({
      where: {
        ...InventoryEngine.ownerScope(tenantId),
        stock: { equals: stock, mode: 'insensitive' },
        ...InventoryEngine.liveOnly(),
        AND: [customerInventoryFreshness()],
      },
    });
    // Two VINs sharing the stock number: the lookup cannot say which one was meant.
    if (row && stockNumberAmbiguous(row.fieldVerification)) return null;
    return row ? InventoryEngine.toCard(row) : null;
  }

  /** Similar sellable vehicles when the requested one is sold/missing. */
  async alternatives(
    tenantId: string,
    locationId: string | null | undefined,
    v: { make?: string; model?: string; bodyType?: string; price?: number },
  ) {
    const first = await this.searchVehicles({
      tenantId,
      locationId,
      make: v.make,
      model: v.model,
      limit: 6,
    });
    if (first.length) return first;
    return this.searchVehicles({
      tenantId,
      locationId,
      bodyType: v.bodyType,
      maxPrice: v.price ? Math.round(v.price * 1.15) : undefined,
      limit: 6,
    });
  }

  /**
   * Command Center browse — same Vehicle table as chat, all lifecycle statuses, no
   * customer-facing availability claims (callers display `status` verbatim).
   */
  async browseForStaff(c: StaffInventoryFilters) {
    const vin = c.vin?.trim();
    const stock = c.stock?.trim();
    if (vin || stock) {
      const row = await this.prisma.vehicle.findFirst({
        where: {
          tenantId: c.tenantId,
          ...(c.locationId ? { locationId: c.locationId } : {}),
          ...InventoryEngine.liveOnly(),
          ...(vin
            ? { vin: vin.toUpperCase() }
            : { stock: { equals: stock, mode: 'insensitive' } }),
        },
      });
      return row ? [InventoryEngine.toCard(row)] : [];
    }

    const rows = await this.prisma.vehicle.findMany({
      where: { AND: this.staffSearchClauses(c, true) },
      orderBy: [{ lastSeenAt: 'desc' }, { createdAt: 'desc' }],
      take: Math.min(c.limit ?? 50, 100),
    });
    return rows.map(InventoryEngine.toCard);
  }

  async searchForStaff(c: StaffInventorySearch) {
    const AND = this.staffSearchClauses(c);
    if (c.vin) AND.push({ vin: c.vin.toUpperCase() });
    if (c.stock) AND.push({ stock: { equals: c.stock, mode: 'insensitive' } });
    if (c.status) AND.push({ status: c.status });
    if (c.year) AND.push({ year: c.year });
    if (c.trim) AND.push({ trim: { contains: c.trim, mode: 'insensitive' } });
    if (c.condition) {
      AND.push(
        c.condition === 'used'
          ? { condition: { in: ['used', 'Used', 'certified', 'Certified'] } }
          : { condition: { equals: c.condition, mode: 'insensitive' } },
      );
    }
    if (c.minPrice !== undefined || c.maxPrice !== undefined) {
      AND.push({ price: { gte: c.minPrice, lte: c.maxPrice } });
      if (process.env.AMQUR_VAUTO_PUBLISH_PRICES !== 'true') {
        AND.push(OTHER_INVENTORY_SOURCES);
      }
    }
    const take = Math.max(1, Math.min(c.limit ?? 50, 100));
    const [total, rows] = await Promise.all([
      this.prisma.vehicle.count({ where: { AND } }),
      this.prisma.vehicle.findMany({
        where: { AND, ...(c.cursor ? { id: { gt: c.cursor } } : {}) },
        orderBy: { id: 'asc' },
        take: take + 1,
      }),
    ]);
    const page = rows.slice(0, take);
    return {
      total,
      items: page.map(InventoryEngine.toCard),
      nextCursor: rows.length > take ? page[page.length - 1].id : null,
    };
  }

  private staffSearchClauses(
    c: StaffInventoryFilters,
    includeUnassigned = false,
  ) {
    const AND: Prisma.VehicleWhereInput[] = [
      { tenantId: c.tenantId },
      InventoryEngine.liveOnly(),
    ];
    if (c.locationId) {
      AND.push(
        includeUnassigned
          ? { OR: [{ locationId: c.locationId }, { locationId: null }] }
          : { locationId: c.locationId },
      );
    }
    const make = c.make?.trim();
    if (make) AND.push({ make: { contains: make, mode: 'insensitive' } });
    const model = c.model?.trim();
    if (model)
      AND.push({
        model: { contains: model.replace(/s$/i, ''), mode: 'insensitive' },
      });
    const q = c.q?.trim();
    if (q) {
      const upper = q.toUpperCase();
      AND.push({
        OR: [
          { make: { contains: q, mode: 'insensitive' } },
          { model: { contains: q, mode: 'insensitive' } },
          { trim: { contains: q, mode: 'insensitive' } },
          { vin: { contains: upper } },
          { stock: { contains: q, mode: 'insensitive' } },
        ],
      });
    }

    return AND;
  }
}
