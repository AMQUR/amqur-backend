import { ConflictException, Injectable, Logger } from '@nestjs/common';
import {
  InventoryFreshnessState,
  InventoryImportStatus,
  Prisma,
  VehicleStatus,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { VAUTO_SFTP_SOURCE } from '../integrations/vauto/customer-inventory-policy';
import {
  extractFeedEvidence,
  readFeedObserved,
  type FeedObserved,
  type FeedRowEvidence,
} from './feed-evidence';
import {
  defaultFeedStoreResolver,
  type FeedStoreResolver,
} from './feed-store-resolver';
import {
  deriveReconciliationStatus,
  deriveRowStatus,
  lifecycleStateOf,
  readFieldVerification,
  reconciliationConfig,
  verifyVehicle,
  type ReconciliationConfig,
  type VehicleFacts,
  type VehicleFieldVerification,
  type VerificationField,
} from './field-verification';
import {
  aggregateReconciliation,
  type ReportRunRow,
  type ReportVehicleRow,
} from './reconciliation-report';

type Db = Prisma.TransactionClient | PrismaService;

export type ReconciliationScope = {
  tenantId: string;
  locationId?: string | null;
};

export type RecomputeSummary = {
  tenantId: string;
  vehicles: number;
  reconciledBasic: number;
  pending: number;
  withheld: number;
  missing: number;
  removed: number;
  rowsWritten: number;
};

/** What the import that just completed knows and the stored rows do not yet say. */
export type ImportContext = {
  locationId: string;
  feedSourceKey: string;
  runId: string;
  sourceCondition: string | null;
  /** VINs present in this complete, accepted export. */
  presentVins: Set<string>;
  /** Evidence per present VIN; absent for formats that carry none. */
  evidence: Map<string, FeedObserved>;
};

const ROW_SELECT = {
  id: true,
  vin: true,
  stock: true,
  year: true,
  make: true,
  model: true,
  trim: true,
  mileage: true,
  condition: true,
  status: true,
  locationId: true,
  feedSourceKey: true,
  importRunId: true,
  sourceTimestamp: true,
  consecutiveAbsences: true,
  feedObserved: true,
  fieldVerification: true,
  reconciliationStatus: true,
  lifecycleState: true,
  explicitSoldEvidence: true,
  listingRemovedAt: true,
  rawSource: true,
} satisfies Prisma.VehicleSelect;

const ABSENT_STATUSES: VehicleStatus[] = [
  VehicleStatus.MISSING,
  VehicleStatus.REMOVED_FROM_LISTING,
  VehicleStatus.SOLD,
];

function hostsOf(...values: unknown[]): string[] {
  const out = new Set<string>();
  for (const value of values) {
    if (typeof value !== 'string') continue;
    for (const part of value.split(',')) {
      try {
        const u = new URL(part.trim());
        if (u.protocol === 'https:') out.add(u.hostname.toLowerCase());
      } catch {
        // not a URL — ignored
      }
    }
  }
  return [...out];
}

function websiteUrl(publicConfig: unknown): unknown {
  return publicConfig && typeof publicConfig === 'object'
    ? (publicConfig as Record<string, unknown>).websiteUrl
    : null;
}

/** Staff quarantine is the recorded reason. Computed quarantine has no reason and may clear. */
function manualQuarantineReason(rawSource: unknown): string | null {
  if (!rawSource || typeof rawSource !== 'object' || Array.isArray(rawSource))
    return null;
  const reason = (rawSource as Record<string, unknown>).quarantineReason;
  return typeof reason === 'string' && reason.trim() ? reason.trim() : null;
}

/** Records compared without their evaluation timestamps, so an unchanged unit is not rewritten. */
function signature(v: VehicleFieldVerification | null): string {
  if (!v) return '';
  return JSON.stringify(
    Object.entries(v.fields).map(([field, r]) => [
      field,
      r.verified,
      r.reasons,
      r.sourceRecordId,
      r.evidence,
    ]),
    (key, value: unknown) => (key === 'ageMinutes' ? undefined : value),
  );
}

@Injectable()
export class InventoryReconciliationService {
  private readonly logger = new Logger(InventoryReconciliationService.name);
  /** Source key → store(s); replaceable without touching the rules. */
  resolveStores: FeedStoreResolver = defaultFeedStoreResolver;

  constructor(private readonly prisma: PrismaService) {}

  config(): ReconciliationConfig {
    return reconciliationConfig();
  }

  private publishAvailability(): boolean {
    return process.env.AMQUR_VAUTO_PUBLISH_AVAILABILITY === 'true';
  }

  /**
   * Evidence for the rows of one accepted export, against what was stored for the same VINs.
   * Returns, per VIN, what to store (hashes and counts) and what this import could publish.
   */
  async evidenceForImport(
    db: Db,
    input: {
      tenantId: string;
      rows: Array<{ vin: string; raw: Record<string, unknown> }>;
      importRunId: string;
      now?: Date;
    },
  ): Promise<Map<string, FeedRowEvidence>> {
    const now = input.now ?? new Date();
    const config = this.config();
    const previous = await db.vehicle.findMany({
      where: {
        tenantId: input.tenantId,
        vin: { in: input.rows.map((r) => r.vin) },
      },
      select: { vin: true, feedObserved: true },
    });
    const prior = new Map(
      previous.map((p) => [p.vin, readFeedObserved(p.feedObserved)]),
    );
    const out = new Map<string, FeedRowEvidence>();
    for (const row of input.rows) {
      out.set(
        row.vin,
        extractFeedEvidence(row.raw, prior.get(row.vin) ?? null, {
          importRunId: input.importRunId,
          now,
          config,
        }),
      );
    }
    return out;
  }

  /**
   * Recomputes every vAuto unit of one store from stored data. With `importContext` it also
   * records what the import that just completed observed: present units are stamped with the
   * run and their absence counter is cleared; units of that feed the export did not contain
   * gain one absence. Only a complete, accepted import may pass a context — a failed, partial
   * or anomaly-rejected one never reaches this method, so it can never remove a unit.
   */
  async recomputeTenant(
    db: Db,
    tenantId: string,
    opts: {
      importContext?: ImportContext;
      /** Skip rows whose verification and status did not change. */
      onlyIfChanged?: boolean;
      now?: Date;
    } = {},
  ): Promise<RecomputeSummary> {
    const now = opts.now ?? new Date();
    const config = this.config();
    const ctx = opts.importContext;

    const [tenant, locations, rows] = await Promise.all([
      db.tenant.findUnique({
        where: { id: tenantId },
        select: { slug: true, allowedOrigins: true, publicConfig: true },
      }),
      db.location.findMany({
        where: { tenantId },
        select: { id: true, slug: true, publicConfig: true },
      }),
      db.vehicle.findMany({
        where: { tenantId, source: { startsWith: VAUTO_SFTP_SOURCE } },
        select: ROW_SELECT,
      }),
    ]);
    const summary: RecomputeSummary = {
      tenantId,
      vehicles: rows.length,
      reconciledBasic: 0,
      pending: 0,
      withheld: 0,
      missing: 0,
      removed: 0,
      rowsWritten: 0,
    };
    if (!tenant || !rows.length) return summary;
    const locationById = new Map(locations.map((l) => [l.id, l]));

    // What each row looks like after this import's observations are applied.
    const facts = rows.map((row) => {
      const present =
        ctx !== undefined &&
        row.feedSourceKey === ctx.feedSourceKey &&
        ctx.presentVins.has(row.vin);
      const absentNow =
        ctx !== undefined &&
        row.feedSourceKey === ctx.feedSourceKey &&
        !ctx.presentVins.has(row.vin);
      // Rows from before this module carry no counter; their stored status says they are gone.
      const inferred =
        row.status === VehicleStatus.REMOVED_FROM_LISTING
          ? Math.max(row.consecutiveAbsences, config.removedAfterAbsences)
          : row.status === VehicleStatus.MISSING
            ? Math.max(row.consecutiveAbsences, 1)
            : row.consecutiveAbsences;
      const consecutiveAbsences = present
        ? 0
        : absentNow
          ? row.status === VehicleStatus.REMOVED_FROM_LISTING
            ? inferred
            : row.consecutiveAbsences + 1
          : inferred;
      const feedObserved =
        (present ? ctx.evidence.get(row.vin) : undefined) ??
        readFeedObserved(row.feedObserved);
      return {
        row,
        present,
        facts: {
          vin: row.vin,
          stock: row.stock,
          year: row.year,
          make: row.make,
          model: row.model,
          trim: row.trim,
          mileage: row.mileage,
          condition: row.condition,
          locationId: row.locationId,
          feedSourceKey: row.feedSourceKey,
          importRunId: present ? ctx.runId : row.importRunId,
          sourceTimestamp: row.sourceTimestamp,
          consecutiveAbsences,
          feedObserved,
        } satisfies VehicleFacts,
      };
    });

    // Cross-row facts are counted over units currently in a feed only.
    const active = facts.filter(
      (f) =>
        f.facts.consecutiveAbsences === 0 &&
        f.row.status !== VehicleStatus.SOLD,
    );
    const vinCount = new Map<string, number>();
    const stockVins = new Map<string, Set<string>>();
    for (const f of active) {
      const storeKey = f.facts.locationId ?? '';
      const vk = `${storeKey}\u0000${f.facts.vin}`;
      vinCount.set(vk, (vinCount.get(vk) ?? 0) + 1);
      const stock = f.facts.stock?.trim().toUpperCase();
      if (!stock) continue;
      const sk = `${storeKey}\u0000${stock}`;
      if (!stockVins.has(sk)) stockVins.set(sk, new Set());
      stockVins.get(sk)!.add(f.facts.vin);
    }

    const elsewhere = await db.vehicle.findMany({
      where: {
        tenantId: { not: tenantId },
        vin: { in: active.map((f) => f.facts.vin) },
        source: { startsWith: VAUTO_SFTP_SOURCE },
        consecutiveAbsences: 0,
        status: { notIn: ABSENT_STATUSES },
      },
      select: { vin: true, tenantId: true },
    });
    const otherStores = new Map<string, Set<string>>();
    for (const e of elsewhere) {
      if (!otherStores.has(e.vin)) otherStores.set(e.vin, new Set());
      otherStores.get(e.vin)!.add(e.tenantId);
    }

    const feedKeys = [
      ...new Set(
        rows.flatMap((r) => (r.feedSourceKey ? [r.feedSourceKey] : [])),
      ),
    ];
    const latestRun = new Map<
      string,
      { id: string; sourceCondition: string | null }
    >();
    for (const feedSourceKey of feedKeys) {
      if (ctx && ctx.feedSourceKey === feedSourceKey) {
        latestRun.set(feedSourceKey, {
          id: ctx.runId,
          sourceCondition: ctx.sourceCondition,
        });
        continue;
      }
      const run = await db.inventoryImportRun.findFirst({
        where: {
          tenantId,
          feedSourceKey,
          status: InventoryImportStatus.SUCCEEDED,
        },
        orderBy: [
          { sourceModifiedAt: { sort: 'desc', nulls: 'last' } },
          { completedAt: 'desc' },
        ],
        select: { id: true, sourceCondition: true },
      });
      if (run) latestRun.set(feedSourceKey, run);
    }

    const tenantHosts = hostsOf(
      tenant.allowedOrigins,
      websiteUrl(tenant.publicConfig),
    );

    for (const f of facts) {
      const { row } = f;
      const location = row.locationId ? locationById.get(row.locationId) : null;
      const storeKey = f.facts.locationId ?? '';
      const stock = f.facts.stock?.trim().toUpperCase();
      const sharing = stock
        ? (stockVins.get(`${storeKey}\u0000${stock}`) ?? new Set<string>())
        : new Set<string>();
      const run = row.feedSourceKey ? latestRun.get(row.feedSourceKey) : null;
      const verification = verifyVehicle(f.facts, {
        now,
        config,
        vinCountInStore:
          f.facts.consecutiveAbsences === 0
            ? (vinCount.get(`${storeKey}\u0000${f.facts.vin}`) ?? 1)
            : 1,
        stockSharedWithOtherVins: [...sharing].filter((v) => v !== f.facts.vin)
          .length,
        otherStoresListingVin:
          f.facts.consecutiveAbsences === 0
            ? (otherStores.get(f.facts.vin)?.size ?? 0)
            : 0,
        resolvedStores: row.feedSourceKey
          ? this.resolveStores(row.feedSourceKey)
          : [],
        rowStore: location
          ? { tenantSlug: tenant.slug, locationSlug: location.slug }
          : null,
        feedCondition: run?.sourceCondition ?? null,
        latestSuccessfulRunId: run?.id ?? null,
        allowedDetailHosts: [
          ...new Set([
            ...tenantHosts,
            ...hostsOf(websiteUrl(location?.publicConfig)),
          ]),
        ],
      });
      const derived = deriveReconciliationStatus(verification);
      const lifecycleState = lifecycleStateOf(f.facts, config);
      // An evidenced sale and a staff hold are not this module's to overrule.
      const keepStatus =
        (row.status === VehicleStatus.SOLD &&
          Boolean(row.explicitSoldEvidence?.trim())) ||
        row.status === VehicleStatus.HOLD ||
        (row.status === VehicleStatus.QUARANTINED &&
          manualQuarantineReason(row.rawSource) !== null);
      const status = keepStatus
        ? row.status
        : (deriveRowStatus(verification, {
            publishAvailability: this.publishAvailability(),
          }) as VehicleStatus);

      if (derived.status === 'RECONCILED_BASIC') summary.reconciledBasic += 1;
      else summary.pending += 1;
      if (status === VehicleStatus.QUARANTINED) summary.withheld += 1;
      if (status === VehicleStatus.MISSING) summary.missing += 1;
      if (status === VehicleStatus.REMOVED_FROM_LISTING) summary.removed += 1;

      const unchanged =
        status === row.status &&
        derived.status === row.reconciliationStatus &&
        lifecycleState === row.lifecycleState &&
        f.facts.consecutiveAbsences === row.consecutiveAbsences &&
        f.facts.importRunId === row.importRunId &&
        signature(verification) ===
          signature(readFieldVerification(row.fieldVerification));
      if (opts.onlyIfChanged && unchanged) continue;

      await db.vehicle.update({
        where: { id: row.id },
        data: {
          fieldVerification: verification as unknown as Prisma.InputJsonValue,
          reconciliationStatus: derived.status,
          lifecycleState,
          consecutiveAbsences: f.facts.consecutiveAbsences,
          ...(f.present
            ? {
                importRunId: f.facts.importRunId,
                ...(f.facts.feedObserved
                  ? {
                      feedObserved: f.facts
                        .feedObserved as unknown as Prisma.InputJsonValue,
                    }
                  : {}),
              }
            : {}),
          ...(status !== row.status ? { status } : {}),
          ...(status === VehicleStatus.MISSING &&
          row.status !== VehicleStatus.MISSING
            ? { freshnessState: InventoryFreshnessState.DEGRADED }
            : {}),
          ...(status === VehicleStatus.REMOVED_FROM_LISTING &&
          row.status !== VehicleStatus.REMOVED_FROM_LISTING
            ? {
                freshnessState: InventoryFreshnessState.STALE,
                listingRemovedAt: row.listingRemovedAt ?? now,
              }
            : {}),
        },
      });
      summary.rowsWritten += 1;
    }
    return summary;
  }

  /** True when at least one vAuto unit of the store has never had its fields verified. */
  async needsBackfill(db: Db, tenantId: string): Promise<boolean> {
    const missing = await db.vehicle.count({
      where: {
        tenantId,
        source: { startsWith: VAUTO_SFTP_SOURCE },
        reconciliationStatus: null,
      },
    });
    return missing > 0;
  }

  /**
   * Admin-triggered recompute: verification only, from stored data. Serialized with the
   * store's imports by the same advisory lock, and safe to repeat.
   */
  async recompute(
    scope: ReconciliationScope,
    actor: { id: string },
  ): Promise<RecomputeSummary> {
    const summary = await this.prisma.$transaction(
      async (tx) => {
        const [lock] = await tx.$queryRaw<Array<{ acquired: boolean }>>`
          SELECT pg_try_advisory_xact_lock(hashtextextended(${'amqur:vauto:' + scope.tenantId}, 0)) AS acquired
        `;
        if (!lock?.acquired)
          throw new ConflictException(
            'An inventory import is running for this store; try again shortly.',
          );
        return this.recomputeTenant(tx, scope.tenantId);
      },
      { timeout: 45_000 },
    );
    await this.prisma.auditLog.create({
      data: {
        tenantId: scope.tenantId,
        userId: actor.id,
        action: 'inventory.reconciliation.recomputed',
        resource: 'Vehicle',
        metadata: {
          vehicles: summary.vehicles,
          reconciledBasic: summary.reconciledBasic,
          pending: summary.pending,
          withheld: summary.withheld,
          missing: summary.missing,
          removed: summary.removed,
        },
      },
    });
    this.logger.log(
      `Inventory verification recomputed tenant=${scope.tenantId} vehicles=${summary.vehicles}`,
    );
    return summary;
  }

  private vehicleWhere(scope: ReconciliationScope): Prisma.VehicleWhereInput {
    return {
      tenantId: scope.tenantId,
      ...(scope.locationId ? { locationId: scope.locationId } : {}),
      source: { startsWith: VAUTO_SFTP_SOURCE },
    };
  }

  /** Per-store, per-feed reconciliation aggregate for the staff console. Counts only. */
  async report(scope: ReconciliationScope, now = new Date()) {
    const runScope = {
      tenantId: scope.tenantId,
      ...(scope.locationId ? { locationId: scope.locationId } : {}),
      feedSourceKey: { not: null },
    };
    const runSelect = {
      id: true,
      tenantId: true,
      locationId: true,
      feedSourceKey: true,
      status: true,
      startedAt: true,
      completedAt: true,
      sourceModifiedAt: true,
      anomalyFlags: true,
      errorMessage: true,
      headerColumns: true,
    } satisfies Prisma.InventoryImportRunSelect;
    const [vehicles, recentRuns] = await Promise.all([
      this.prisma.vehicle.findMany({
        where: this.vehicleWhere(scope),
        select: {
          tenantId: true,
          locationId: true,
          feedSourceKey: true,
          status: true,
          reconciliationStatus: true,
          lifecycleState: true,
          fieldVerification: true,
        },
      }),
      this.prisma.inventoryImportRun.findMany({
        where: {
          ...runScope,
          startedAt: { gte: new Date(now.getTime() - 7 * 86_400_000) },
        },
        orderBy: { startedAt: 'desc' },
        take: 2_000,
        select: runSelect,
      }),
    ]);
    const runs: ReportRunRow[] = [...recentRuns];
    const feedKeys = new Set(
      [...vehicles, ...recentRuns].flatMap((r) =>
        r.feedSourceKey ? [r.feedSourceKey] : [],
      ),
    );
    for (const feedSourceKey of feedKeys) {
      if (
        recentRuns.some(
          (r) => r.feedSourceKey === feedSourceKey && r.status === 'SUCCEEDED',
        )
      )
        continue;
      const older = await this.prisma.inventoryImportRun.findFirst({
        where: { ...runScope, feedSourceKey, status: 'SUCCEEDED' },
        orderBy: { startedAt: 'desc' },
        select: runSelect,
      });
      if (older) runs.push(older);
    }
    const config = this.config();
    return {
      generatedAt: now.toISOString(),
      windowDays: 7,
      thresholds: {
        priceStableImports: config.priceStableImports,
        removedAfterAbsences: config.removedAfterAbsences,
        newMaxMileage: config.newMaxMileage,
        sourceAgeLimitMinutes:
          config.sourceAgeLimitMs === null
            ? null
            : config.sourceAgeLimitMs / 60_000,
      },
      publishing: {
        listed: process.env.AMQUR_VAUTO_PUBLISH_LISTED === 'true',
        prices: process.env.AMQUR_VAUTO_PUBLISH_PRICES === 'true',
        photos: process.env.AMQUR_VAUTO_PUBLISH_PHOTOS === 'true',
        availability: this.publishAvailability(),
      },
      stores: aggregateReconciliation(
        vehicles satisfies ReportVehicleRow[],
        runs,
        now,
      ),
    };
  }

  /** Per-vehicle drill-down: each field's verification and evidence. Staff only. */
  async vehicles(
    scope: ReconciliationScope,
    filters: {
      feedSourceKey?: string;
      derivedStatus?: string;
      failing?: VerificationField;
      q?: string;
      limit?: number;
    },
  ) {
    const q = filters.q?.trim();
    const rows = await this.prisma.vehicle.findMany({
      where: {
        ...this.vehicleWhere(scope),
        ...(filters.feedSourceKey
          ? { feedSourceKey: filters.feedSourceKey }
          : {}),
        ...(filters.derivedStatus === 'NOT_COMPUTED'
          ? { reconciliationStatus: null }
          : filters.derivedStatus
            ? { reconciliationStatus: filters.derivedStatus }
            : {}),
        ...(filters.failing
          ? {
              fieldVerification: {
                path: ['fields', filters.failing, 'verified'],
                equals: false,
              },
            }
          : {}),
        ...(q
          ? {
              OR: [
                { vin: { contains: q.toUpperCase() } },
                { stock: { contains: q, mode: 'insensitive' as const } },
                { model: { contains: q, mode: 'insensitive' as const } },
              ],
            }
          : {}),
      },
      orderBy: [{ reconciliationStatus: 'asc' }, { vin: 'asc' }],
      take: Math.max(1, Math.min(filters.limit ?? 50, 200)),
      select: {
        vin: true,
        stock: true,
        year: true,
        make: true,
        model: true,
        trim: true,
        condition: true,
        status: true,
        locationId: true,
        feedSourceKey: true,
        importRunId: true,
        sourceTimestamp: true,
        consecutiveAbsences: true,
        reconciliationStatus: true,
        lifecycleState: true,
        fieldVerification: true,
      },
    });
    return rows.map((r) => {
      const fv = readFieldVerification(r.fieldVerification);
      return {
        ...r,
        fieldVerification: undefined,
        derivedStatus: r.reconciliationStatus ?? 'NOT_COMPUTED',
        failingFields: fv
          ? Object.entries(fv.fields)
              .filter(([, rec]) => !rec.verified)
              .map(([field]) => field)
          : [],
        computedAt: fv?.computedAt ?? null,
        fields: fv?.fields ?? null,
      };
    });
  }
}
