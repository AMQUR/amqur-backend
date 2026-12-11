import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { SecretVaultService } from '../integrations/core/secret-vault.service';
import {
  dealerDirectoryFor,
  setDealerDirectoryOverlay,
} from '../dealer-directory/dealer-directory';
import type {
  DealerDirectoryGroup,
  DealerDirectoryView,
  DealerLinkKey,
  DealerStore,
} from '../dealer-directory/dealer-directory';
import {
  activeFeedSources,
  feedSourceByKey,
  setFeedSourceOverlay,
} from '../integrations/vauto/dial-difference-feed-map';
import type { DialDifferenceFeedSource } from '../integrations/vauto/dial-difference-feed-map';
import { normalizeDestination } from '../integrations/adf/destination';
import { DEALER_LINK_KEYS, DEPARTMENTS } from './client-config.types';
import type { Department, FactProvenance } from './client-config.types';
import { originAllowed } from './origins';

export type ResolvedDepartment = FactProvenance & {
  department: Department;
  phone: string | null;
  enabled: boolean;
};

export type ConfigSnapshot = {
  loadedAt: number;
  directory: DealerDirectoryGroup[];
  feeds: DialDifferenceFeedSource[];
  disabledFeedKeys: string[];
};

const httpsUrl = (v: unknown): v is string => {
  if (typeof v !== 'string') return false;
  try {
    return new URL(v).protocol === 'https:';
  } catch {
    return false;
  }
};

/**
 * Reads the dealer directory and the inventory feed map from the database, caches them, and
 * publishes them to the synchronous accessors the runtime already calls
 * (`dealerDirectoryFor`, `activeFeedSources`, …). A store or feed with no database row keeps
 * working from the built-in constants (those accessors log a WARN when that happens), so a
 * deploy cannot interrupt a live installation.
 *
 * Runs in every process (API and worker). Another process's write is picked up within the TTL.
 */
@Injectable()
export class ConfigResolverService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ConfigResolverService.name);
  private snapshot: ConfigSnapshot | null = null;
  private inflight: Promise<ConfigSnapshot | null> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private readonly originCache = new Map<
    string,
    { csv: string | null; until: number }
  >();

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly vault?: SecretVaultService,
  ) {}

  ttlMs(): number {
    const n = Number(process.env.CLIENT_CONFIG_CACHE_TTL_MS);
    return Number.isFinite(n) && n >= 1000 ? n : 60_000;
  }

  async onModuleInit() {
    await this.refresh();
    this.timer = setInterval(() => void this.refresh(), this.ttlMs());
    this.timer.unref?.();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Drop every cache; the next read reloads. Call after any configuration write. */
  async invalidate(): Promise<void> {
    this.originCache.clear();
    await this.refresh();
  }

  /**
   * Load from the database and publish. A failed load keeps whatever was published before
   * (or the built-in fallback) and never throws: configuration reads must not take chat down.
   */
  refresh(): Promise<ConfigSnapshot | null> {
    if (this.inflight) return this.inflight;
    this.inflight = this.load()
      .then((snap) => {
        this.snapshot = snap;
        setDealerDirectoryOverlay(snap.directory);
        setFeedSourceOverlay({
          sources: snap.feeds,
          disabledKeys: snap.disabledFeedKeys,
        });
        return snap;
      })
      .catch((e: unknown) => {
        this.logger.warn(
          `Configuration load failed; keeping the previous configuration: ${e instanceof Error ? e.name : 'error'}`,
        );
        return this.snapshot;
      })
      .finally(() => {
        this.inflight = null;
      });
    return this.inflight;
  }

  private async fresh(): Promise<void> {
    if (!this.snapshot || Date.now() - this.snapshot.loadedAt > this.ttlMs())
      await this.refresh();
  }

  private async load(): Promise<ConfigSnapshot> {
    const [profiles, departments, feedRows] = await Promise.all([
      this.prisma.dealershipProfile.findMany({
        where: { verified: true },
        orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
      }),
      this.prisma.departmentConfig.findMany(),
      this.prisma.inventoryFeedAssignment.findMany({
        orderBy: [{ createdAt: 'asc' }, { sourceKey: 'asc' }],
      }),
    ]);
    const tenantIds = [
      ...new Set([
        ...profiles.map((p) => p.tenantId),
        ...feedRows.map((f) => f.tenantId),
      ]),
    ];
    const tenants = tenantIds.length
      ? await this.prisma.tenant.findMany({
          where: { id: { in: tenantIds } },
          select: { id: true, slug: true, dealerGroupId: true },
        })
      : [];
    const tenantById = new Map(tenants.map((t) => [t.id, t]));
    const groupIds = [
      ...new Set(tenants.map((t) => t.dealerGroupId).filter(Boolean)),
    ] as string[];
    const groups = groupIds.length
      ? await this.prisma.dealerGroup.findMany({
          where: { id: { in: groupIds } },
          select: {
            id: true,
            slug: true,
            groupSiteTenant: { select: { slug: true } },
          },
        })
      : [];
    const locationIds = [...new Set(feedRows.map((f) => f.locationId))];
    const locations = locationIds.length
      ? await this.prisma.location.findMany({
          where: { id: { in: locationIds } },
          select: { id: true, slug: true, tenantId: true },
        })
      : [];
    const locationById = new Map(locations.map((l) => [l.id, l]));

    // ── directory
    const byGroup = new Map<string, DealerDirectoryGroup>();
    const directory: DealerDirectoryGroup[] = [];
    for (const p of profiles) {
      const tenant = tenantById.get(p.tenantId);
      if (!tenant) continue;
      const depts = departments.filter(
        (d) =>
          d.tenantId === p.tenantId &&
          (p.locationId ? d.locationId === p.locationId : true),
      );
      const phone = (dep: Department) => {
        const d = depts.find((x) => x.department === dep);
        return d && d.enabled && d.verified && d.phone ? d.phone : '';
      };
      const rawLinks = (p.links ?? {}) as Record<string, unknown>;
      const links: Partial<Record<DealerLinkKey, string>> = {};
      for (const [k, v] of Object.entries(rawLinks)) {
        if ((DEALER_LINK_KEYS as readonly string[]).includes(k) && httpsUrl(v))
          links[k as DealerLinkKey] = v;
      }
      const store: DealerStore = {
        sourceRecordId: p.sourceRecordId,
        tenantSlug: tenant.slug,
        name: p.displayName,
        sideOfTown: p.sideOfTown,
        brands: [...p.brands],
        address: p.address,
        phones: {
          sales: phone('SALES'),
          service: phone('SERVICE'),
          parts: phone('PARTS'),
        },
        websitePlatform: p.websitePlatform,
        links,
        ...(p.aliases.length ? { aliases: [...p.aliases] } : {}),
        source: p.source,
        asOf: p.asOf,
        verified: true,
      };
      const group = tenant.dealerGroupId
        ? groups.find((g) => g.id === tenant.dealerGroupId)
        : undefined;
      if (!group) {
        directory.push({ groupKeys: [], stores: [store] });
        continue;
      }
      let entry = byGroup.get(group.id);
      if (!entry) {
        entry = {
          groupKeys: [
            ...new Set(
              [group.slug, group.groupSiteTenant?.slug].filter(
                (s): s is string => !!s,
              ),
            ),
          ],
          stores: [],
        };
        byGroup.set(group.id, entry);
        directory.push(entry);
      }
      entry.stores.push(store);
    }

    // ── feed map
    const feeds: DialDifferenceFeedSource[] = [];
    const disabledFeedKeys: string[] = [];
    for (const f of feedRows) {
      const tenant = tenantById.get(f.tenantId);
      const location = locationById.get(f.locationId);
      // A row whose location is not the tenant's own is ignored, never guessed around.
      if (!tenant || !location || location.tenantId !== f.tenantId) {
        disabledFeedKeys.push(f.sourceKey);
        continue;
      }
      if (!f.enabled || (f.condition !== 'new' && f.condition !== 'used')) {
        disabledFeedKeys.push(f.sourceKey);
        continue;
      }
      feeds.push({
        feedSourceKey: f.sourceKey,
        dealerId: f.dealerId,
        remoteDir: f.remoteDir,
        tenantSlug: tenant.slug,
        locationSlug: location.slug,
        condition: f.condition,
        displayName: f.displayName,
      });
    }
    return { loadedAt: Date.now(), directory, feeds, disabledFeedKeys };
  }

  /** The dealer directory as seen from one tenant (or a group key). */
  async directoryFor(tenantSlug: string): Promise<DealerDirectoryView | null> {
    await this.fresh();
    return dealerDirectoryFor(tenantSlug);
  }

  /** Every active inventory feed source → dealership mapping. */
  async feedSources(): Promise<readonly DialDifferenceFeedSource[]> {
    await this.fresh();
    return activeFeedSources();
  }

  async feedSource(key: string): Promise<DialDifferenceFeedSource | undefined> {
    await this.fresh();
    return feedSourceByKey(key);
  }

  /**
   * Would the widget be allowed from this origin? Reads the same column the widget token
   * endpoint enforces (Tenant.allowedOrigins, re-projected from WebsiteOrigin on every write).
   * Unknown tenant, empty allowlist and empty origin are all "no".
   */
  async isWidgetOriginAllowed(
    tenantSlug: string,
    requestOrigin: string | null | undefined,
  ): Promise<boolean> {
    const now = Date.now();
    let hit = this.originCache.get(tenantSlug);
    if (!hit || hit.until <= now) {
      const t = await this.prisma.tenant.findUnique({
        where: { slug: tenantSlug },
        select: { allowedOrigins: true },
      });
      if (this.originCache.size > 1000) this.originCache.clear();
      hit = { csv: t?.allowedOrigins ?? null, until: now + 30_000 };
      this.originCache.set(tenantSlug, hit);
    }
    return originAllowed(hit.csv, requestOrigin);
  }

  /** Department phone / on-off for one rooftop, always scoped to the tenant. */
  async departments(
    tenantId: string,
    locationId: string,
  ): Promise<ResolvedDepartment[]> {
    const rows = await this.prisma.departmentConfig.findMany({
      where: { tenantId, locationId },
    });
    return DEPARTMENTS.flatMap((department) => {
      const r = rows.find((x) => x.department === department);
      if (!r) return [];
      return [
        {
          department,
          phone: r.phone,
          enabled: r.enabled,
          sourceRecordId: r.sourceRecordId ?? '',
          rooftopId: r.rooftopId ?? '',
          source: r.source ?? '',
          asOf: r.asOf ?? '',
          verified: r.verified,
        },
      ];
    });
  }

  /**
   * The ONLY lookup a sender may use for escalation / handoff recipients. Returns decrypted
   * addresses of recipients that are enabled AND verified for this tenant + rooftop, for the
   * department or for ALL. An unverified recipient is never returned. No fallback of any kind.
   */
  async handoffRecipientsForSending(
    tenantId: string,
    locationId: string | null | undefined,
    department: Department,
  ): Promise<string[]> {
    if (!locationId || !this.vault?.isReady()) return [];
    const rows = await this.prisma.handoffRecipient.findMany({
      where: {
        tenantId,
        locationId,
        enabled: true,
        verified: true,
        channel: 'EMAIL',
        department: { in: [department, 'ALL'] },
      },
      orderBy: { createdAt: 'asc' },
    });
    const out = new Set<string>();
    for (const r of rows) {
      // Defence in depth: the row itself is re-checked, not just the query.
      if (!r.verified || !r.enabled || r.tenantId !== tenantId) continue;
      try {
        const address = normalizeDestination(
          this.vault.decrypt({
            ciphertext: r.destinationCiphertext,
            iv: r.destinationIv,
            authTag: r.destinationAuthTag,
          }),
        );
        if (address) out.add(address);
      } catch {
        /* an undecryptable recipient is skipped */
      }
    }
    return [...out];
  }
}
