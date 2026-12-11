/**
 * Dial Difference SFTPGo layout → AMQUR rooftop mapping.
 *
 * Upload accounts (vauto_dd_*) are vendor-owned — AMQUR never uses them.
 * AMQUR connects only as the read-only `amqur_inventory_reader`.
 *
 * North (jeep_north) and South (cdjr_south) must never be conflated.
 */

import { Logger } from '@nestjs/common';

export type DialDifferenceCondition = 'new' | 'used';

export type DialDifferenceFeedSource = {
  /** Stable key used for lifecycle isolation (e.g. chevy/new). */
  feedSourceKey: string;
  dealerId: string;
  /** Absolute remote directory under the reader virtual root. */
  remoteDir: string;
  /** Expected AMQUR tenant slug (rooftop). */
  tenantSlug: string;
  /** Expected location slug within that tenant. */
  locationSlug: string;
  /** Merchandising bucket for this directory. */
  condition: DialDifferenceCondition;
  displayName: string;
};

export const DIAL_DIFFERENCE_FEED_SOURCES: readonly DialDifferenceFeedSource[] =
  [
    {
      feedSourceKey: 'chevy/new',
      dealerId: 'dial_chevrolet_new',
      remoteDir: '/chevy/new',
      tenantSlug: 'dial-chevy-of-chicago',
      locationSlug: 'main',
      condition: 'new',
      displayName: 'Dial Chevy of Chicago — New',
    },
    {
      feedSourceKey: 'chevy/used',
      dealerId: 'dial_chevrolet_used',
      remoteDir: '/chevy/used',
      tenantSlug: 'dial-chevy-of-chicago',
      locationSlug: 'main',
      condition: 'used',
      displayName: 'Dial Chevy of Chicago — Used',
    },
    {
      feedSourceKey: 'nissan/new',
      dealerId: 'dial_nissan_new',
      remoteDir: '/nissan/new',
      tenantSlug: 'dial-nissan-of-chicago',
      locationSlug: 'main',
      condition: 'new',
      displayName: 'Dial Nissan of Chicago — New',
    },
    {
      feedSourceKey: 'nissan/used',
      dealerId: 'dial_nissan_used',
      remoteDir: '/nissan/used',
      tenantSlug: 'dial-nissan-of-chicago',
      locationSlug: 'main',
      condition: 'used',
      displayName: 'Dial Nissan of Chicago — Used',
    },
    {
      feedSourceKey: 'infiniti/new',
      dealerId: 'infiniti_chicago_new',
      remoteDir: '/infiniti/new',
      tenantSlug: 'infiniti-of-chicago',
      locationSlug: 'main',
      condition: 'new',
      displayName: 'INFINITI of Chicago — New',
    },
    {
      feedSourceKey: 'infiniti/used',
      dealerId: 'infiniti_chicago_used',
      remoteDir: '/infiniti/used',
      tenantSlug: 'infiniti-of-chicago',
      locationSlug: 'main',
      condition: 'used',
      displayName: 'INFINITI of Chicago — Used',
    },
    {
      feedSourceKey: 'cdjr_south/new',
      dealerId: 'dial_cdjr_new',
      remoteDir: '/cdjr_south/new',
      tenantSlug: 'dial-cdjr-of-chicago',
      locationSlug: 'main',
      condition: 'new',
      displayName: 'Dial CDJR South — New',
    },
    {
      feedSourceKey: 'cdjr_south/used',
      dealerId: 'dial_cdjr_used',
      remoteDir: '/cdjr_south/used',
      tenantSlug: 'dial-cdjr-of-chicago',
      locationSlug: 'main',
      condition: 'used',
      displayName: 'Dial CDJR South — Used',
    },
    {
      feedSourceKey: 'jeep_north/new',
      dealerId: 'jeep_of_chicago_new',
      remoteDir: '/jeep_north/new',
      tenantSlug: 'jeep-of-chicago',
      locationSlug: 'main',
      condition: 'new',
      displayName: 'Jeep of Chicago North — New',
    },
    {
      feedSourceKey: 'jeep_north/used',
      dealerId: 'jeep_of_chicago_used',
      remoteDir: '/jeep_north/used',
      tenantSlug: 'jeep-of-chicago',
      locationSlug: 'main',
      condition: 'used',
      displayName: 'Jeep of Chicago North — Used',
    },
  ] as const;

const fallbackLogger = new Logger('VAutoFeedMap');
const warned = new Set<string>();

let overlay: {
  sources: DialDifferenceFeedSource[];
  disabledKeys: ReadonlySet<string>;
} | null = null;

/**
 * Publish the database feed assignments (ConfigResolverService). `disabledKeys` are
 * assignments an operator switched off: they are known keys but never active, and the built-in
 * entry does not come back for them. Null restores the built-in map.
 */
export function setFeedSourceOverlay(
  next: {
    sources: DialDifferenceFeedSource[];
    disabledKeys?: Iterable<string>;
  } | null,
): void {
  overlay = next
    ? { sources: next.sources, disabledKeys: new Set(next.disabledKeys ?? []) }
    : null;
}

/**
 * The feed map the runtime uses: database assignments first; a built-in source with no
 * database row stays active as a fallback (WARN once), so a deploy cannot stop a live feed.
 */
export function activeFeedSources(): readonly DialDifferenceFeedSource[] {
  const db = new Map((overlay?.sources ?? []).map((s) => [s.feedSourceKey, s]));
  const out: DialDifferenceFeedSource[] = [];
  for (const s of DIAL_DIFFERENCE_FEED_SOURCES) {
    const row = db.get(s.feedSourceKey);
    if (row) {
      out.push(row);
      db.delete(s.feedSourceKey);
      continue;
    }
    if (overlay?.disabledKeys.has(s.feedSourceKey)) continue;
    if (!warned.has(s.feedSourceKey)) {
      warned.add(s.feedSourceKey);
      fallbackLogger.warn(
        `No database feed assignment for '${s.feedSourceKey}': using the built-in feed map fallback`,
      );
    }
    out.push(s);
  }
  return [...out, ...db.values()];
}

/** Every key an operator may name in env scope, including switched-off assignments. */
function isKnownFeedKey(key: string): boolean {
  return (
    !!overlay?.disabledKeys.has(key) ||
    activeFeedSources().some((s) => s.feedSourceKey === key)
  );
}

export function feedSourceByKey(
  key: string,
): DialDifferenceFeedSource | undefined {
  return activeFeedSources().find((s) => s.feedSourceKey === key);
}

/** Reject path traversal and anything outside the allowlisted feed directories. */
export function assertAllowedRemotePath(remotePath: string): string {
  const normalized = remotePath.replace(/\\/g, '/');
  if (
    normalized.includes('..') ||
    normalized.includes('\0') ||
    !normalized.startsWith('/')
  ) {
    throw new Error('sftp_path_rejected');
  }
  const allowed = activeFeedSources().some(
    (s) =>
      normalized === s.remoteDir || normalized.startsWith(`${s.remoteDir}/`),
  );
  if (!allowed) throw new Error('sftp_path_not_in_allowlist');
  return normalized;
}

export function selectDialDifferenceSources(
  configured: string | undefined,
  requested: readonly string[] | undefined,
  requireScope: boolean,
): DialDifferenceFeedSource[] {
  const scope = configured?.split(',').map((key) => key.trim());
  if (!scope && requireScope) throw new Error('vauto_source_scope_required');
  if (scope?.some((key) => !isKnownFeedKey(key))) {
    throw new Error('vauto_source_scope_invalid');
  }
  if (requested?.some((key) => !isKnownFeedKey(key))) {
    throw new Error('vauto_requested_source_invalid');
  }
  return activeFeedSources().filter(
    ({ feedSourceKey }) =>
      (!scope || scope.includes(feedSourceKey)) &&
      (!requested || requested.includes(feedSourceKey)),
  );
}
