import { isProductionTier } from '../../config/deployment-tier';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  InventoryFreshnessState,
  InventoryImportStatus,
  IntegrationProvider,
  Prisma,
  VehicleStatus,
} from '@prisma/client';
import { createHash } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { InventoryFeedService } from '../../inventory-feed/inventory-feed.service';
import { VehicleNormalizer } from '../../inventory-feed/normalizer/vehicle.normalizer';
import { InventoryService } from '../../inventory/inventory.service';
import { tryAcquireSftpIngestLock } from '../../inventory-sync/sftp-ingest-lock';
import {
  normalizeDialDifferenceCsv,
  parseDialDifferenceCsv,
} from './dial-difference-csv';
import { MetricsService } from '../../observability/metrics.service';
import { OpsAlertService } from '../../observability/ops-alert.service';
import {
  DIAL_DIFFERENCE_FEED_SOURCES,
  type DialDifferenceFeedSource,
  feedSourceByKey,
  selectDialDifferenceSources,
} from './dial-difference-feed-map';
import { FixtureSftpTransport } from './sftp/fixture-sftp-transport';
import { SftpGoClient } from './sftp/sftpgo-client';
import type { InventorySftpTransport } from './sftp/sftp-transport';
import type { InventoryFeedFormat } from '../core/inventory-feed.provider';
import { validateNormalizedFeedVehicles } from './feed-record-validation';
import { InventoryReconciliationService } from '../../inventory-reconciliation/inventory-reconciliation.service';
import { headerColumnNames } from '../../inventory-reconciliation/feed-evidence';
import type { FeedObserved } from '../../inventory-reconciliation/feed-evidence';

const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;

export type SftpIngestResult = {
  feedSourceKey: string;
  status:
    | 'SUCCEEDED'
    | 'REJECTED_ANOMALY'
    | 'FAILED'
    | 'DRY_RUN'
    | 'SKIPPED_LOCKED'
    | 'SKIPPED_DISABLED'
    | 'SKIPPED_NO_FILE'
    | 'SKIPPED_UNMAPPED_TENANT';
  runId?: string;
  validCount?: number;
  anomalies?: string[];
  preservedInventory?: boolean;
  detail?: string;
  retryable?: boolean;
  rows?: number;
  inserts?: number;
  updates?: number;
  duplicates?: number;
  rejected?: number;
  missing?: number;
  checksum?: string;
  /** VINs taken over from the store's other feed after that feed stopped listing them. */
  ownershipTransfers?: number;
};

/**
 * Dial Difference SFTPGo → AMQUR inventory for all ten New/Used sources.
 * Default-off. Customer-facing prices/photos stay suppressed until explicitly enabled.
 */
@Injectable()
export class VAutoSftpIngestionService {
  private readonly logger = new Logger(VAutoSftpIngestionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly feed: InventoryFeedService,
    private readonly inventory: InventoryService,
    private readonly metrics: MetricsService,
    private readonly opsAlerts: OpsAlertService,
    /** Field-level verification; absent in narrow unit tests, always wired in the app. */
    @Optional()
    private readonly reconciliation?: InventoryReconciliationService,
  ) {}

  isEnabled(): boolean {
    return this.config.get<string>('AMQUR_VAUTO_SFTP_ENABLED') === 'true';
  }

  /** Live SFTP credentials present (password never returned). */
  credentialsConfigured(): boolean {
    const host = this.config.get<string>('AMQUR_VAUTO_SFTP_HOST') ?? '';
    const user = this.config.get<string>('AMQUR_VAUTO_SFTP_USER') ?? '';
    const pass = this.config.get<string>('AMQUR_VAUTO_SFTP_PASSWORD') ?? '';
    const fp =
      this.config.get<string>('AMQUR_VAUTO_SFTP_HOST_FINGERPRINT') ?? '';
    return Boolean(host && user && pass && fp);
  }

  /**
   * Operator-safe Dial Difference SFTP status (no secrets).
   * Does not open a network connection — configuration and flag presence only.
   */
  operatorStatus(): {
    ingestEnabled: boolean;
    inventorySyncEnabled: boolean;
    credentialsConfigured: boolean;
    publishPrices: boolean;
    publishPhotos: boolean;
    hostConfigured: boolean;
    feedSourceCount: number;
  } {
    return {
      ingestEnabled: this.isEnabled(),
      inventorySyncEnabled:
        this.config.get<string>('INVENTORY_SYNC_ENABLED') === 'true',
      credentialsConfigured: this.credentialsConfigured(),
      publishPrices: this.publishPrices(),
      publishPhotos: this.publishPhotos(),
      hostConfigured: Boolean(
        (this.config.get<string>('AMQUR_VAUTO_SFTP_HOST') ?? '').trim(),
      ),
      feedSourceCount: DIAL_DIFFERENCE_FEED_SOURCES.length,
    };
  }

  private publishPrices(): boolean {
    return this.config.get<string>('AMQUR_VAUTO_PUBLISH_PRICES') === 'true';
  }

  private publishPhotos(): boolean {
    return this.config.get<string>('AMQUR_VAUTO_PUBLISH_PHOTOS') === 'true';
  }

  private maxBytes(): number {
    const n = Number(this.config.get<string>('AMQUR_VAUTO_SFTP_MAX_BYTES'));
    return Number.isFinite(n) && n > 0 ? n : DEFAULT_MAX_BYTES;
  }

  /**
   * Build a transport. Prefers fixture root for tests; otherwise live SFTP when enabled+configured.
   */
  createTransport(fixtureRoot?: string): InventorySftpTransport {
    if (fixtureRoot) return new FixtureSftpTransport(fixtureRoot);
    if (!this.credentialsConfigured()) {
      throw new Error('sftp_credentials_not_configured');
    }
    return new SftpGoClient({
      host: this.config.get<string>('AMQUR_VAUTO_SFTP_HOST')!,
      port: Number(this.config.get<string>('AMQUR_VAUTO_SFTP_PORT') ?? 2022),
      username: this.config.get<string>('AMQUR_VAUTO_SFTP_USER')!,
      password: this.config.get<string>('AMQUR_VAUTO_SFTP_PASSWORD')!,
      hostFingerprintSha256: this.config.get<string>(
        'AMQUR_VAUTO_SFTP_HOST_FINGERPRINT',
      )!,
    });
  }

  detectFormat(filename: string, body: Buffer): InventoryFeedFormat | null {
    const lower = filename.toLowerCase();
    if (lower.endsWith('.xml')) return 'XML';
    if (lower.endsWith('.json')) return 'JSON';
    if (lower.endsWith('.csv') || lower.endsWith('.txt')) return 'CSV';
    const head = body.subarray(0, 256).toString('utf8').trimStart();
    if (head.startsWith('<')) return 'XML';
    if (head.startsWith('{') || head.startsWith('[')) return 'JSON';
    if (head.includes(',') && /vin/i.test(head.slice(0, 200))) return 'CSV';
    return null;
  }

  async runAllSources(opts?: {
    fixtureRoot?: string;
    onlyKeys?: string[];
    dryRun?: boolean;
  }): Promise<SftpIngestResult[]> {
    const enabled =
      this.isEnabled() || Boolean(opts?.fixtureRoot || opts?.dryRun);
    const explicitKeys = this.config.get<string>(
      'AMQUR_VAUTO_SFTP_SOURCE_KEYS',
    );
    const production =
      process.env.RAILWAY_ENVIRONMENT_NAME === 'production' ||
      isProductionTier();
    const sources = selectDialDifferenceSources(
      explicitKeys,
      opts?.onlyKeys,
      enabled && production,
    );
    if (!enabled) {
      return sources.map((source) => ({
        feedSourceKey: source.feedSourceKey,
        status: 'SKIPPED_DISABLED',
      }));
    }
    const results: SftpIngestResult[] = [];
    for (const source of sources) {
      const transport = this.createTransport(opts?.fixtureRoot);
      let release: (() => Promise<void>) | null = null;
      try {
        if (!opts?.dryRun) {
          // The PostgreSQL transaction also serializes cross-condition changes for this tenant.
          release = await tryAcquireSftpIngestLock(
            undefined,
            source.feedSourceKey,
          );
          if (!release) {
            results.push({
              feedSourceKey: source.feedSourceKey,
              status: 'SKIPPED_LOCKED',
            });
            continue;
          }
        }
        results.push(await this.runOneSource(source, transport, opts?.dryRun));
      } catch {
        results.push({
          feedSourceKey: source.feedSourceKey,
          status: 'FAILED',
          detail: 'ingest_or_lock_unavailable',
          retryable: true,
        });
      } finally {
        await Promise.allSettled([transport.dispose(), release?.()]);
      }
    }
    return results;
  }

  async runOneSource(
    source: DialDifferenceFeedSource,
    transport: InventorySftpTransport,
    dryRun = false,
  ): Promise<SftpIngestResult> {
    const feedSourceKey = source.feedSourceKey;
    const tenant = await this.prisma.tenant.findFirst({
      where: { slug: source.tenantSlug },
      select: { id: true },
    });
    const location =
      tenant &&
      (await this.prisma.location.findFirst({
        where: { tenantId: tenant.id, slug: source.locationSlug },
      }));
    if (!tenant || !location)
      return { feedSourceKey, status: 'SKIPPED_UNMAPPED_TENANT' };

    const feedScope = {
      tenantId: tenant.id,
      locationId: location.id,
      feedSourceKey,
    };
    let receipt: Prisma.InventoryImportRunUncheckedCreateInput = {
      ...feedScope,
      provider: IntegrationProvider.VAUTO,
      transport: 'SFTP',
      sourceCondition: source.condition,
      startedAt: new Date(),
    };
    let phase = 'download';
    try {
      const files = await transport.list(source.remoteDir);
      files.sort(
        (a, b) =>
          b.modifyTimeMs - a.modifyTimeMs || a.name.localeCompare(b.name),
      );
      const chosen = files[0];
      if (!chosen) {
        if (!dryRun) await this.reportFailure(receipt, 'no_export_file', false);
        return {
          feedSourceKey,
          status: 'SKIPPED_NO_FILE',
          detail: 'no_export_file',
        };
      }
      receipt = {
        ...receipt,
        sourceIdentifier: chosen.remotePath,
        rawArtifactPath: chosen.remotePath,
      };
      if (files[1]?.modifyTimeMs === chosen.modifyTimeMs) {
        if (!dryRun)
          await this.reportFailure(receipt, 'ambiguous_latest_export', false);
        return {
          feedSourceKey,
          status: 'REJECTED_ANOMALY',
          anomalies: ['ambiguous_latest_export'],
        };
      }
      const file = await transport.download(chosen.remotePath, this.maxBytes());
      if (
        file.modifyTimeMs !== chosen.modifyTimeMs ||
        file.size !== chosen.size
      ) {
        throw new Error('sftp_partial_upload');
      }

      phase = 'validation';
      const sourceModifiedAt = new Date(file.modifyTimeMs);
      const format = this.detectFormat(file.name, file.body);
      receipt = {
        ...receipt,
        sourceModifiedAt,
        downloadedAt: new Date(),
        checksum: file.checksumSha256,
        format,
      };
      if (
        !format ||
        (format !== 'CSV' && !(transport instanceof FixtureSftpTransport)) ||
        !Number.isFinite(file.modifyTimeMs) ||
        file.modifyTimeMs <= 0 ||
        file.modifyTimeMs > Date.now() + 60_000
      ) {
        throw new Error('invalid_export_metadata');
      }

      const sourceAgeLimit = Number(
        this.config.get<string>('AMQUR_VAUTO_MAX_SOURCE_AGE_MINUTES'),
      );
      if (
        Number.isFinite(sourceAgeLimit) &&
        sourceAgeLimit > 0 &&
        Date.now() - file.modifyTimeMs > sourceAgeLimit * 60_000
      ) {
        throw new Error('source_export_stale');
      }

      const reconcile = async (
        db: Prisma.TransactionClient,
      ): Promise<SftpIngestResult> => {
        phase = 'database';
        const previous = await db.inventoryImportRun.findFirst({
          where: { ...feedScope, status: InventoryImportStatus.SUCCEEDED },
          orderBy: [
            { sourceModifiedAt: { sort: 'desc', nulls: 'last' } },
            { completedAt: 'desc' },
          ],
        });
        if (
          previous?.sourceModifiedAt &&
          (previous.sourceModifiedAt > sourceModifiedAt ||
            (previous.sourceModifiedAt.getTime() ===
              sourceModifiedAt.getTime() &&
              previous.checksum !== file.checksumSha256))
        ) {
          phase = 'validation';
          throw new Error('out_of_order_export');
        }

        // A retry of the current export does not create receipts or touch vehicle rows.
        if (
          previous?.checksum === file.checksumSha256 &&
          previous.sourceModifiedAt?.getTime() === sourceModifiedAt.getTime()
        ) {
          // Verification is recomputed from stored data only, and only rows that changed are
          // written: this is how units imported before field verification get backfilled.
          if (!dryRun && this.reconciliation)
            await this.reconciliation.recomputeTenant(db, tenant.id, {
              onlyIfChanged: true,
            });
          return {
            feedSourceKey,
            status: dryRun ? 'DRY_RUN' : 'SUCCEEDED',
            runId: previous.id,
            validCount: previous.validCount ?? 0,
            duplicates: previous.validCount ?? 0,
            checksum: file.checksumSha256,
            detail: 'duplicate_checksum_skipped',
            preservedInventory: true,
          };
        }

        phase = 'validation';
        const anomalies: string[] = [];
        const records =
          format === 'CSV'
            ? parseDialDifferenceCsv(file.body)
            : this.feed.parseFeed(format, file.body.toString('utf8'));
        if (records.length > 10_000)
          throw new Error('too_many_vehicle_records');
        const expectedCondition = source.condition === 'new' ? 'N' : 'U';
        if (
          format === 'CSV' &&
          records.some((row) => row.DealerId?.trim() !== source.dealerId)
        ) {
          anomalies.push('wrong_rooftop');
        }
        if (
          format === 'CSV' &&
          records.some(
            (row) =>
              row['New/Used']?.trim().toUpperCase() !== expectedCondition,
          )
        ) {
          anomalies.push('wrong_condition');
        }
        const normalized = records
          .map((row) =>
            format === 'CSV'
              ? normalizeDialDifferenceCsv(row, source.condition)
              : VehicleNormalizer.normalize(row),
          )
          .filter((vehicle) => vehicle !== null);
        const validated = validateNormalizedFeedVehicles(normalized);
        const byVin = new Map(
          normalized.map((vehicle) => [
            vehicle.vin.toUpperCase().trim(),
            vehicle,
          ]),
        );
        const vehicles = validated.accepted.map((vehicle) => ({
          ...byVin.get(vehicle.vin)!,
          vin: vehicle.vin,
          stock: vehicle.stock ?? undefined,
          condition: source.condition,
        }));
        const rejected = records.length - vehicles.length;
        anomalies.push(...validated.anomalies);
        if (rejected) anomalies.push('invalid_vehicle_records');
        const stockKeys = vehicles.flatMap((vehicle) =>
          vehicle.stock ? [vehicle.stock.toUpperCase()] : [],
        );
        if (new Set(stockKeys).size !== stockKeys.length)
          anomalies.push('duplicate_stock_in_feed');

        phase = 'database';
        const current = await db.vehicle.findMany({
          where: {
            tenantId: tenant.id,
            OR: [
              { feedSourceKey },
              { vin: { in: vehicles.map((vehicle) => vehicle.vin) } },
            ],
          },
          select: {
            vin: true,
            locationId: true,
            feedSourceKey: true,
            status: true,
          },
        });
        // Same VIN in the store's New and Used feeds: the feed that listed it first keeps it
        // and the later export is rejected whole — unless the first feed has stopped listing
        // it (MISSING / REMOVED_FROM_LISTING), in which case the unit moves to this feed.
        const released = (vehicle: (typeof current)[number]) =>
          vehicle.locationId === location.id &&
          vehicle.feedSourceKey !== feedSourceKey &&
          (vehicle.status === VehicleStatus.MISSING ||
            vehicle.status === VehicleStatus.REMOVED_FROM_LISTING);
        const incoming = new Set(vehicles.map((vehicle) => vehicle.vin));
        const currentSource = current.filter(
          (vehicle) =>
            vehicle.locationId === location.id &&
            vehicle.feedSourceKey === feedSourceKey,
        );
        if (
          current.some(
            (vehicle) =>
              incoming.has(vehicle.vin) &&
              !released(vehicle) &&
              (vehicle.locationId !== location.id ||
                vehicle.feedSourceKey !== feedSourceKey),
          )
        ) {
          anomalies.push('existing_vin_owned_by_another_source');
        }
        if (vehicles.length < Math.max(1, location.inventoryMinRecords ?? 1))
          anomalies.push('below_min_records');
        const previousCount =
          previous?.validCount ??
          currentSource.filter(
            (vehicle) =>
              vehicle.status !== VehicleStatus.MISSING &&
              vehicle.status !== VehicleStatus.REMOVED_FROM_LISTING,
          ).length;
        if (
          previousCount > 20 &&
          vehicles.length < Math.ceil(previousCount / 2)
        ) {
          anomalies.push('size_drop_anomaly');
        }
        const existing = new Set(currentSource.map((vehicle) => vehicle.vin));
        const inserts = vehicles.filter(
          (vehicle) => !existing.has(vehicle.vin),
        ).length;
        const duplicateContent = previous?.checksum === file.checksumSha256;
        const result = {
          feedSourceKey,
          rows: records.length,
          validCount: vehicles.length,
          rejected,
          inserts: duplicateContent ? 0 : inserts,
          updates: duplicateContent ? 0 : vehicles.length - inserts,
          duplicates: duplicateContent
            ? vehicles.length
            : validated.duplicateVinCount,
          missing: currentSource.filter((vehicle) => !incoming.has(vehicle.vin))
            .length,
          checksum: file.checksumSha256,
          anomalies,
          ownershipTransfers: current.filter(
            (vehicle) => incoming.has(vehicle.vin) && released(vehicle),
          ).length,
        };
        receipt = {
          ...receipt,
          recordCount: result.rows,
          validCount: result.validCount,
          rejectedCount: result.rejected,
          validatedAt: new Date(),
          anomalyFlags: anomalies,
          headerColumns: headerColumnNames(records),
        };
        if (anomalies.length || dryRun) {
          return {
            ...result,
            status: anomalies.length ? 'REJECTED_ANOMALY' : 'DRY_RUN',
            preservedInventory: true,
          };
        }

        phase = 'database';
        const run = await db.inventoryImportRun.create({
          data: {
            ...receipt,
            status: InventoryImportStatus.RECONCILING,
            errorMessage: duplicateContent
              ? 'duplicate_checksum_skipped'
              : null,
          },
        });
        // What each row carried for price, photos, detail page and lot status. Stored as
        // hashes and counts; a value is published only when its field verifies AND the
        // matching publish switch is on.
        const rawByVin = new Map<string, Record<string, unknown>>();
        for (const row of records as Array<Record<string, unknown>>) {
          const rowVin = String(row.VIN ?? row.vin ?? row.Vin ?? '')
            .toUpperCase()
            .trim();
          if (rowVin && !rawByVin.has(rowVin)) rawByVin.set(rowVin, row);
        }
        const evidence = this.reconciliation
          ? await this.reconciliation.evidenceForImport(db, {
              tenantId: tenant.id,
              rows: vehicles.flatMap((vehicle) => {
                const raw = rawByVin.get(vehicle.vin);
                return raw ? [{ vin: vehicle.vin, raw }] : [];
              }),
              importRunId: run.id,
            })
          : null;
        const config = this.reconciliation?.config();
        const publishable = vehicles.map((vehicle) => {
          const row = evidence?.get(vehicle.vin);
          if (!row || !config) return vehicle;
          const o = row.observed;
          const priceVerified =
            o.priceHash !== null &&
            o.priceInBounds === true &&
            (o.priceStableImports >= config.priceStableImports ||
              o.priceChangedWithTimestamp);
          return {
            ...vehicle,
            price:
              this.publishPrices() && priceVerified
                ? row.publishable.price
                : undefined,
            msrp:
              this.publishPrices() && priceVerified
                ? row.publishable.msrp
                : undefined,
            photos: this.publishPhotos() ? row.publishable.photos : undefined,
          };
        });
        if (duplicateContent) {
          // A republished identical export can advance the provider timestamp only.
          await db.vehicle.updateMany({
            where: { ...feedScope, vin: { in: [...incoming] } },
            data: { sourceTimestamp: sourceModifiedAt },
          });
        } else {
          await this.inventory.upsertVehicles(
            tenant.id,
            location.id,
            publishable,
            {
              source: `vauto_sftp:${feedSourceKey}`,
              importRunId: run.id,
              sourceTimestamp: sourceModifiedAt,
              freshnessState: InventoryFreshnessState.FRESH,
              feedSourceKey,
              // The vendor has not defined which values confirm physical availability.
              status: VehicleStatus.PENDING_RECONCILIATION,
              publishPrices: this.publishPrices(),
              publishPhotos: this.publishPhotos(),
              tx: db,
            },
          );
          await this.inventory.updateVehicleLifecycle(location.id, {
            feedSourceKey,
            snapshotStartedAt: run.startedAt,
            tx: db,
          });
        }
        // Complete, accepted import: record what it observed and re-verify the store's units.
        // Rejected, failed and partial imports return before this point and change nothing.
        if (this.reconciliation) {
          await this.reconciliation.recomputeTenant(db, tenant.id, {
            importContext: {
              locationId: location.id,
              feedSourceKey,
              runId: run.id,
              sourceCondition: source.condition,
              presentVins: incoming,
              evidence: new Map<string, FeedObserved>(
                [...(evidence ?? new Map())].map(([vin, row]) => [
                  vin,
                  row.observed,
                ]),
              ),
            },
          });
        }
        await db.inventoryImportRun.update({
          where: { id: run.id },
          data: {
            status: InventoryImportStatus.SUCCEEDED,
            completedAt: new Date(),
          },
        });
        this.metrics.increment('inventory.sftp.import.succeeded');
        return {
          ...result,
          status: 'SUCCEEDED',
          runId: run.id,
          preservedInventory: Boolean(duplicateContent),
        };
      };

      const result = dryRun
        ? await reconcile(this.prisma)
        : await this.prisma.$transaction(
            async (tx) => {
              const [lock] = await tx.$queryRaw<Array<{ acquired: boolean }>>`
          SELECT pg_try_advisory_xact_lock(hashtextextended(${'amqur:vauto:' + tenant.id}, 0)) AS acquired
        `;
              if (!lock?.acquired)
                return { feedSourceKey, status: 'SKIPPED_LOCKED' as const };
              return reconcile(tx);
            },
            { timeout: 45_000 },
          );
      if (!dryRun && result.status === 'REJECTED_ANOMALY') {
        await this.reportFailure(
          receipt,
          result.anomalies?.join(',') ?? 'invalid_export',
          true,
        );
      }
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      const safeValidationErrors = [
        'duplicate_csv_header',
        'missing_required_csv_header',
        'invalid_export_metadata',
        'out_of_order_export',
        'too_many_vehicle_records',
        'source_export_stale',
      ];
      const detail =
        phase === 'validation'
          ? safeValidationErrors.includes(message)
            ? message
            : 'invalid_export_schema'
          : phase === 'database'
            ? 'database_write_failed'
            : /host_key|fingerprint|host verification/i.test(message)
              ? 'sftp_host_key_mismatch'
              : /auth|permission denied/i.test(message)
                ? 'sftp_auth_failed'
                : /partial_upload/i.test(message)
                  ? 'sftp_partial_upload'
                  : /file_too_large/i.test(message)
                    ? 'sftp_file_too_large'
                    : 'sftp_transport_failed';
      const rejected =
        phase === 'validation' || detail === 'sftp_file_too_large';
      if (!dryRun) await this.reportFailure(receipt, detail, rejected);
      return {
        feedSourceKey,
        status: rejected ? 'REJECTED_ANOMALY' : 'FAILED',
        detail,
        retryable: [
          'database_write_failed',
          'sftp_partial_upload',
          'sftp_transport_failed',
        ].includes(detail),
        preservedInventory: true,
      };
    }
  }

  private async reportFailure(
    receipt: Prisma.InventoryImportRunUncheckedCreateInput,
    detail: string,
    rejected: boolean,
  ): Promise<void> {
    const code = rejected
      ? 'inventory.sftp.rejected_anomaly'
      : `inventory.sftp.${detail}`;
    this.metrics.increment(
      rejected
        ? 'inventory.sftp.import.rejected'
        : 'inventory.sftp.import.failed',
    );
    await Promise.allSettled([
      this.prisma.inventoryImportRun.create({
        data: {
          ...receipt,
          status: rejected
            ? InventoryImportStatus.REJECTED_ANOMALY
            : InventoryImportStatus.FAILED,
          completedAt: new Date(),
          errorMessage: detail,
        },
      }),
      this.opsAlerts.notify({
        code,
        severity: /auth|host_key|database/.test(detail)
          ? 'critical'
          : 'warning',
        summary: `vAuto SFTP check failed for ${receipt.feedSourceKey}`,
        context: {
          feedSourceKey: receipt.feedSourceKey ?? null,
          errorClass: detail,
        },
      }),
    ]);
  }

  /** Resolve a source by key for ops/tests. */
  source(key: string): DialDifferenceFeedSource | undefined {
    return feedSourceByKey(key);
  }

  /** Fingerprint helper for ops docs (no network). */
  static checksum(buf: Buffer): string {
    return createHash('sha256').update(buf).digest('hex');
  }
}
