/**
 * The values that were hard-coded for Dial Auto Group before configuration moved to the
 * database, expressed as rows. ONE builder feeds three things so they cannot drift apart:
 *   - the SQL seed inside migration 20261210100000_client_config (asserted by a unit test),
 *   - the idempotent TypeScript seed (ClientConfigSeedService / scripts/seed-client-config.ts),
 *   - the parity test (resolver output == the old constants).
 * Nothing here is new information: every value is read from the existing constants.
 */
import { STATIC_DEALER_GROUPS } from '../dealer-directory/dealer-directory';
import { DIAL_DIFFERENCE_FEED_SOURCES } from '../integrations/vauto/dial-difference-feed-map';
import type {
  DealershipProfileSeed,
  DepartmentSeed,
  FeedAssignmentSeed,
} from './client-config.types';

export type DialSeed = {
  profiles: DealershipProfileSeed[];
  departments: DepartmentSeed[];
  feeds: FeedAssignmentSeed[];
};

export function buildDialSeed(): DialSeed {
  const stores = STATIC_DEALER_GROUPS.flatMap((g) => [...g.stores]);
  const profiles: DealershipProfileSeed[] = stores.map((s, i) => ({
    tenantSlug: s.tenantSlug,
    rooftopId: s.sourceRecordId,
    sourceRecordId: s.sourceRecordId,
    displayName: s.name,
    sideOfTown: s.sideOfTown,
    brands: [...s.brands],
    address: s.address,
    websitePlatform: s.websitePlatform,
    links: { ...s.links } as Record<string, string>,
    aliases: [],
    sortOrder: i,
    source: s.source,
    asOf: s.asOf,
    verified: true,
  }));
  const departments: DepartmentSeed[] = stores.flatMap((s) =>
    (
      [
        ['SALES', s.phones.sales],
        ['SERVICE', s.phones.service],
        ['PARTS', s.phones.parts],
      ] as const
    ).map(([department, phone]) => ({
      tenantSlug: s.tenantSlug,
      department,
      phone,
      enabled: true,
      rooftopId: s.sourceRecordId,
      sourceRecordId: s.sourceRecordId,
      source: s.source,
      asOf: s.asOf,
      verified: true,
    })),
  );
  const feeds: FeedAssignmentSeed[] = DIAL_DIFFERENCE_FEED_SOURCES.map((f) => ({
    tenantSlug: f.tenantSlug,
    locationSlug: f.locationSlug,
    provider: 'VAUTO_SFTP',
    sourceKey: f.feedSourceKey,
    dealerId: f.dealerId,
    remoteDir: f.remoteDir,
    condition: f.condition,
    displayName: f.displayName,
  }));
  return { profiles, departments, feeds };
}

const q = (v: string) => `'${v.replace(/'/g, "''")}'`;
const arr = (v: string[]) =>
  v.length ? `ARRAY[${v.map(q).join(', ')}]::TEXT[]` : `ARRAY[]::TEXT[]`;

/** The location a tenant-level fact describes: `main` when present, else the oldest. */
const PRIMARY_LOCATION = `(SELECT l."id" FROM "Location" l WHERE l."tenantId" = t."id" ORDER BY (l."slug" = 'main') DESC, l."createdAt" ASC LIMIT 1)`;

/**
 * Idempotent seed SQL: inserts only for tenants that already exist, never overwrites a row.
 * Must appear verbatim in the migration (client-config.migration.spec.ts).
 */
export function buildDialSeedSql(seed: DialSeed = buildDialSeed()): string {
  const out: string[] = [];
  for (const p of seed.profiles) {
    out.push(
      `INSERT INTO "DealershipProfile" ("id", "tenantId", "locationId", "rooftopId", "sourceRecordId", "displayName", "sideOfTown", "brands", "address", "websitePlatform", "links", "aliases", "sortOrder", "source", "asOf", "verified", "verifiedAt", "createdAt", "updatedAt")`,
      `SELECT 'dprof_' || md5(t."id"), t."id", ${PRIMARY_LOCATION}, ${q(p.rooftopId)}, ${q(p.sourceRecordId)}, ${q(p.displayName)}, ${q(p.sideOfTown)}, ${arr(p.brands)}, ${q(p.address)}, ${q(p.websitePlatform)}, ${q(JSON.stringify(p.links))}::jsonb, ${arr(p.aliases)}, ${p.sortOrder}, ${q(p.source)}, ${q(p.asOf)}, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP`,
      `FROM "Tenant" t WHERE t."slug" = ${q(p.tenantSlug)}`,
      `ON CONFLICT ("tenantId") DO NOTHING;`,
    );
  }
  for (const d of seed.departments) {
    out.push(
      `INSERT INTO "DepartmentConfig" ("id", "tenantId", "locationId", "department", "phone", "enabled", "rooftopId", "sourceRecordId", "source", "asOf", "verified", "createdAt", "updatedAt")`,
      `SELECT 'dcfg_' || md5(t."id" || ':' || loc."id" || ':' || ${q(d.department)}), t."id", loc."id", ${q(d.department)}, ${q(d.phone)}, true, ${q(d.rooftopId)}, ${q(d.sourceRecordId)}, ${q(d.source)}, ${q(d.asOf)}, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP`,
      `FROM "Tenant" t JOIN "Location" loc ON loc."id" = ${PRIMARY_LOCATION} WHERE t."slug" = ${q(d.tenantSlug)}`,
      `ON CONFLICT ("tenantId", "locationId", "department") DO NOTHING;`,
    );
  }
  for (const f of seed.feeds) {
    out.push(
      `INSERT INTO "InventoryFeedAssignment" ("id", "tenantId", "locationId", "provider", "sourceKey", "dealerId", "remoteDir", "condition", "displayName", "enabled", "createdAt", "updatedAt")`,
      `SELECT 'feed_' || md5(${q(`${f.provider}:${f.sourceKey}`)}), t."id", loc."id", ${q(f.provider)}, ${q(f.sourceKey)}, ${q(f.dealerId)}, ${q(f.remoteDir)}, ${q(f.condition)}, ${q(f.displayName)}, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP`,
      `FROM "Tenant" t JOIN "Location" loc ON loc."tenantId" = t."id" AND loc."slug" = ${q(f.locationSlug)} WHERE t."slug" = ${q(f.tenantSlug)}`,
      `ON CONFLICT DO NOTHING;`,
    );
  }
  return out.join('\n');
}
