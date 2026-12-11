import { EVIDENCE_COLUMN_GROUPS } from './feed-evidence';
import {
  readFieldVerification,
  VERIFICATION_FIELDS,
  type VerificationField,
} from './field-verification';

/** Pure aggregation shared by the staff endpoint and the read-only operator CLI. Counts only. */

export type ReportVehicleRow = {
  tenantId: string;
  locationId: string | null;
  feedSourceKey: string | null;
  status: string;
  reconciliationStatus: string | null;
  lifecycleState: string | null;
  fieldVerification: unknown;
};

export type ReportRunRow = {
  id: string;
  tenantId: string;
  locationId: string | null;
  feedSourceKey: string | null;
  status: string;
  startedAt: Date;
  completedAt: Date | null;
  sourceModifiedAt: Date | null;
  anomalyFlags: unknown;
  errorMessage: string | null;
  headerColumns: unknown;
};

export type FieldCounts = Record<
  VerificationField,
  { pass: number; fail: number }
>;

export type FeedReconciliation = {
  tenantId: string;
  locationId: string | null;
  feedSourceKey: string;
  vehicles: number;
  byDerivedStatus: {
    RECONCILED_BASIC: number;
    PENDING_RECONCILIATION: number;
    NOT_COMPUTED: number;
  };
  byRowStatus: Record<string, number>;
  fields: FieldCounts;
  topFailureReasons: Array<{
    field: VerificationField;
    reason: string;
    count: number;
  }>;
  duplicates: {
    /** Units whose stock number is carried by another VIN in the store. */
    stockSharedAcrossVins: number;
    /** Units whose VIN another store's current feed also lists. */
    vinListedByAnotherStore: number;
    /** Imports in the window rejected for a VIN repeated inside one export. */
    importsRejectedDuplicateVin: number;
    /** Imports in the window rejected for a stock number repeated inside one export. */
    importsRejectedDuplicateStock: number;
    /** Imports in the window rejected because the store's other feed still lists a VIN. */
    importsRejectedVinInOtherFeed: number;
  };
  withheldFromCustomers: number;
  inTransit: number;
  missing: number;
  removed: number;
  lastSuccessfulImport: {
    runId: string;
    completedAt: string | null;
    exportModifiedAt: string | null;
    ageMinutes: number | null;
  } | null;
  lastImport: { status: string; at: string; detail: string | null } | null;
  /** Which evidence columns the latest recorded export header carries; null = not recorded yet. */
  evidenceColumns: Record<keyof typeof EVIDENCE_COLUMN_GROUPS, boolean> | null;
};

export type StoreReconciliation = {
  tenantId: string;
  locationId: string | null;
  vehicles: number;
  reconciledBasic: number;
  pending: number;
  notComputed: number;
  withheldFromCustomers: number;
  missing: number;
  removed: number;
  feeds: FeedReconciliation[];
};

function emptyFields(): FieldCounts {
  return Object.fromEntries(
    VERIFICATION_FIELDS.map((f) => [f, { pass: 0, fail: 0 }]),
  ) as FieldCounts;
}

function flags(run: ReportRunRow): string[] {
  const list = Array.isArray(run.anomalyFlags)
    ? run.anomalyFlags.map((x) => String(x))
    : [];
  return [...list, ...(run.errorMessage ?? '').split(',')].filter(Boolean);
}

const normalizeHeader = (name: string) =>
  name.toLowerCase().replace(/[^a-z0-9]/g, '');

export function evidenceColumnsPresent(
  headerColumns: unknown,
): FeedReconciliation['evidenceColumns'] {
  if (!Array.isArray(headerColumns) || !headerColumns.length) return null;
  const names = headerColumns.map((h) => normalizeHeader(String(h)));
  return Object.fromEntries(
    Object.entries(EVIDENCE_COLUMN_GROUPS).map(([group, aliases]) => [
      group,
      names.some((n) => (aliases as readonly string[]).includes(n)),
    ]),
  ) as FeedReconciliation['evidenceColumns'];
}

export function aggregateReconciliation(
  vehicles: ReportVehicleRow[],
  runs: ReportRunRow[],
  now: Date,
): StoreReconciliation[] {
  const feeds = new Map<string, FeedReconciliation>();
  const reasons = new Map<string, Map<string, number>>();
  const feedKey = (tenantId: string, feedSourceKey: string) =>
    `${tenantId}\u0000${feedSourceKey}`;
  const feedFor = (
    tenantId: string,
    locationId: string | null,
    feedSourceKey: string,
  ) => {
    const k = feedKey(tenantId, feedSourceKey);
    let f = feeds.get(k);
    if (!f) {
      f = {
        tenantId,
        locationId,
        feedSourceKey,
        vehicles: 0,
        byDerivedStatus: {
          RECONCILED_BASIC: 0,
          PENDING_RECONCILIATION: 0,
          NOT_COMPUTED: 0,
        },
        byRowStatus: {},
        fields: emptyFields(),
        topFailureReasons: [],
        duplicates: {
          stockSharedAcrossVins: 0,
          vinListedByAnotherStore: 0,
          importsRejectedDuplicateVin: 0,
          importsRejectedDuplicateStock: 0,
          importsRejectedVinInOtherFeed: 0,
        },
        withheldFromCustomers: 0,
        inTransit: 0,
        missing: 0,
        removed: 0,
        lastSuccessfulImport: null,
        lastImport: null,
        evidenceColumns: null,
      };
      feeds.set(k, f);
      reasons.set(k, new Map());
    }
    if (f.locationId === null && locationId) f.locationId = locationId;
    return f;
  };

  for (const v of vehicles) {
    const f = feedFor(v.tenantId, v.locationId, v.feedSourceKey ?? '(none)');
    const tally = reasons.get(feedKey(v.tenantId, f.feedSourceKey))!;
    f.vehicles += 1;
    f.byRowStatus[v.status] = (f.byRowStatus[v.status] ?? 0) + 1;
    if (v.status === 'QUARANTINED') f.withheldFromCustomers += 1;
    if (v.status === 'MISSING') f.missing += 1;
    if (v.status === 'REMOVED_FROM_LISTING') f.removed += 1;
    if (v.lifecycleState === 'IN_TRANSIT') f.inTransit += 1;
    const fv = readFieldVerification(v.fieldVerification);
    if (!fv) {
      f.byDerivedStatus.NOT_COMPUTED += 1;
      continue;
    }
    if (v.reconciliationStatus === 'RECONCILED_BASIC')
      f.byDerivedStatus.RECONCILED_BASIC += 1;
    else f.byDerivedStatus.PENDING_RECONCILIATION += 1;
    for (const field of VERIFICATION_FIELDS) {
      const r = fv.fields[field];
      f.fields[field][r.verified ? 'pass' : 'fail'] += 1;
      for (const reason of r.reasons) {
        const k = `${field}\u0000${reason}`;
        tally.set(k, (tally.get(k) ?? 0) + 1);
      }
    }
    if (fv.fields.stockNumber.reasons.includes('stock_not_unique_in_store'))
      f.duplicates.stockSharedAcrossVins += 1;
    if (
      fv.fields.storeMapping.reasons.includes(
        'vin_listed_by_another_store_feed',
      )
    )
      f.duplicates.vinListedByAnotherStore += 1;
  }

  const ordered = [...runs].sort(
    (a, b) => b.startedAt.getTime() - a.startedAt.getTime(),
  );
  for (const run of ordered) {
    if (!run.feedSourceKey) continue;
    const f = feedFor(run.tenantId, run.locationId, run.feedSourceKey);
    const f2 = flags(run);
    if (!f.lastImport)
      f.lastImport = {
        status: run.status,
        at: (run.completedAt ?? run.startedAt).toISOString(),
        detail: f2.join(',').slice(0, 200) || null,
      };
    if (f.evidenceColumns === null)
      f.evidenceColumns = evidenceColumnsPresent(run.headerColumns);
    if (run.status === 'SUCCEEDED' && !f.lastSuccessfulImport) {
      const at = run.completedAt ?? run.startedAt;
      f.lastSuccessfulImport = {
        runId: run.id,
        completedAt: run.completedAt?.toISOString() ?? null,
        exportModifiedAt: run.sourceModifiedAt?.toISOString() ?? null,
        ageMinutes: Math.max(
          0,
          Math.round((now.getTime() - at.getTime()) / 60_000),
        ),
      };
    }
    if (run.status === 'REJECTED_ANOMALY') {
      if (f2.some((x) => x.startsWith('duplicate_vin_in_feed')))
        f.duplicates.importsRejectedDuplicateVin += 1;
      if (f2.includes('duplicate_stock_in_feed'))
        f.duplicates.importsRejectedDuplicateStock += 1;
      if (f2.includes('existing_vin_owned_by_another_source'))
        f.duplicates.importsRejectedVinInOtherFeed += 1;
    }
  }

  const stores = new Map<string, StoreReconciliation>();
  for (const [k, f] of feeds) {
    f.topFailureReasons = [...reasons.get(k)!.entries()]
      .map(([key, count]) => {
        const [field, reason] = key.split('\u0000');
        return { field: field as VerificationField, reason, count };
      })
      .sort(
        (a, b) =>
          b.count - a.count ||
          a.field.localeCompare(b.field) ||
          a.reason.localeCompare(b.reason),
      )
      .slice(0, 10);
    const sk = `${f.tenantId}\u0000${f.locationId ?? ''}`;
    let s = stores.get(sk);
    if (!s) {
      s = {
        tenantId: f.tenantId,
        locationId: f.locationId,
        vehicles: 0,
        reconciledBasic: 0,
        pending: 0,
        notComputed: 0,
        withheldFromCustomers: 0,
        missing: 0,
        removed: 0,
        feeds: [],
      };
      stores.set(sk, s);
    }
    s.vehicles += f.vehicles;
    s.reconciledBasic += f.byDerivedStatus.RECONCILED_BASIC;
    s.pending += f.byDerivedStatus.PENDING_RECONCILIATION;
    s.notComputed += f.byDerivedStatus.NOT_COMPUTED;
    s.withheldFromCustomers += f.withheldFromCustomers;
    s.missing += f.missing;
    s.removed += f.removed;
    s.feeds.push(f);
  }
  for (const s of stores.values())
    s.feeds.sort((a, b) => a.feedSourceKey.localeCompare(b.feedSourceKey));
  return [...stores.values()].sort(
    (a, b) =>
      a.tenantId.localeCompare(b.tenantId) ||
      (a.locationId ?? '').localeCompare(b.locationId ?? ''),
  );
}
