import type { FeedObserved } from './feed-evidence';
import {
  isNorthAmericanVin,
  isVinShape,
  makeConsistentWithWmi,
  normalizeVin,
  vinCheckDigitValid,
  vinModelYearCandidates,
} from './vin-rules';

/**
 * Field-level verification of one inventory unit. Each field stands on its own: a unit whose
 * identity verifies can be shown as a listed unit while its price or photos stay withheld.
 * Pure functions — the service supplies the cross-row and import facts.
 */

export const VERIFICATION_FIELDS = [
  'identity',
  'description',
  'stockNumber',
  'storeMapping',
  'condition',
  'price',
  'photos',
  'detailUrl',
  'freshness',
  'lifecycle',
] as const;
export type VerificationField = (typeof VERIFICATION_FIELDS)[number];

/** Fields that must all verify for the derived status RECONCILED_BASIC. */
export const BASIC_FIELDS: readonly VerificationField[] = [
  'identity',
  'description',
  'stockNumber',
  'storeMapping',
  'condition',
  'freshness',
];

export type EvidenceValue = string | number | boolean | null;

export type FieldVerificationRecord = {
  verified: boolean;
  /** Rule set that produced this record, e.g. "identity.v1". */
  rule: string;
  /** When the rule was evaluated (ISO). */
  asOf: string;
  /** Import run / receipt id the evidence came from. */
  sourceRecordId: string | null;
  /** Location (rooftop) the unit belongs to. */
  rooftopId: string | null;
  /** Failing checks; empty when verified. */
  reasons: string[];
  evidence: Record<string, EvidenceValue>;
};

export type VehicleFieldVerification = {
  version: 1;
  computedAt: string;
  fields: Record<VerificationField, FieldVerificationRecord>;
};

export type ReconciliationStatus =
  | 'RECONCILED_BASIC'
  | 'PENDING_RECONCILIATION';
export type LifecycleState =
  | 'ON_LOT'
  | 'IN_TRANSIT'
  | 'UNKNOWN'
  | 'MISSING'
  | 'SOLD_OR_REMOVED';

export type ReconciliationConfig = {
  priceMin: number;
  priceMax: number;
  /** Consecutive imports a price must be unchanged for before it verifies. */
  priceStableImports: number;
  /** A "new" unit above this mileage is flagged. */
  newMaxMileage: number;
  /** A "used" unit above this mileage is flagged as implausible. */
  usedMaxMileage: number;
  /** Consecutive complete imports without the unit before MISSING becomes SOLD_OR_REMOVED. */
  removedAfterAbsences: number;
  /** Export age limit in ms; null = no limit configured, so freshness cannot verify. */
  sourceAgeLimitMs: number | null;
};

function positiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

/** Thresholds from the environment, with conservative defaults. No publishing flag lives here. */
export function reconciliationConfig(
  env: Record<string, string | undefined> = process.env,
): ReconciliationConfig {
  const age = Number(env.AMQUR_VAUTO_MAX_SOURCE_AGE_MINUTES);
  return {
    priceMin: positiveInt(env.AMQUR_VAUTO_PRICE_MIN, 500),
    priceMax: positiveInt(env.AMQUR_VAUTO_PRICE_MAX, 500_000),
    priceStableImports: positiveInt(env.AMQUR_VAUTO_PRICE_STABLE_IMPORTS, 2),
    newMaxMileage: positiveInt(env.AMQUR_VAUTO_NEW_MAX_MILEAGE, 5_000),
    usedMaxMileage: positiveInt(env.AMQUR_VAUTO_USED_MAX_MILEAGE, 500_000),
    removedAfterAbsences: positiveInt(
      env.AMQUR_VAUTO_REMOVED_AFTER_ABSENCES,
      3,
    ),
    sourceAgeLimitMs:
      Number.isSafeInteger(age) && age > 0 && age <= 525_600
        ? age * 60_000
        : null,
  };
}

/** A store a feed source key resolves to. */
export type FeedStore = { tenantSlug: string; locationSlug: string };

/** Everything the rules read about one unit. */
export type VehicleFacts = {
  vin: string;
  stock: string | null;
  year: number | null;
  make: string | null;
  model: string | null;
  trim: string | null;
  mileage: number | null;
  /** Condition stored on the row (new | used | certified). */
  condition: string | null;
  locationId: string | null;
  feedSourceKey: string | null;
  importRunId: string | null;
  sourceTimestamp: Date | null;
  consecutiveAbsences: number;
  feedObserved: FeedObserved | null;
};

/** Facts about the unit's surroundings that one row cannot know by itself. */
export type VerificationContext = {
  now: Date;
  config: ReconciliationConfig;
  /** Rows in the same store carrying this VIN (1 = unique). */
  vinCountInStore: number;
  /** Other VINs in the same store carrying this stock number. */
  stockSharedWithOtherVins: number;
  /** Other stores whose current feed also lists this VIN. */
  otherStoresListingVin: number;
  /** What the unit's source key resolves to (given function; exactly one store expected). */
  resolvedStores: FeedStore[];
  /** The store the row is filed under. */
  rowStore: FeedStore | null;
  /** Condition of the feed the unit arrived in (from that feed's import receipts). */
  feedCondition: string | null;
  /** Latest complete successful import of the unit's feed. */
  latestSuccessfulRunId: string | null;
  /** Hosts of the store's own website origins. */
  allowedDetailHosts: string[];
};

function record(
  rule: string,
  reasons: string[],
  evidence: Record<string, EvidenceValue>,
  facts: VehicleFacts,
  ctx: VerificationContext,
): FieldVerificationRecord {
  return {
    verified: reasons.length === 0,
    rule,
    asOf: ctx.now.toISOString(),
    sourceRecordId: facts.importRunId,
    rooftopId: facts.locationId,
    reasons,
    evidence,
  };
}

const blank = (s: string | null | undefined) => !s || !s.trim();
const placeholder = (s: string | null | undefined) =>
  blank(s) || /^(unknown|n\/?a|none|tbd|null)$/i.test(s!.trim());

export function verifyIdentity(
  facts: VehicleFacts,
  ctx: VerificationContext,
): FieldVerificationRecord {
  const vin = normalizeVin(facts.vin);
  const reasons: string[] = [];
  const shape = isVinShape(vin);
  const northAmerican = shape && isNorthAmericanVin(vin);
  const checkDigit = shape ? vinCheckDigitValid(vin) : false;
  if (!shape) reasons.push('vin_not_17_valid_characters');
  else if (northAmerican && !checkDigit)
    reasons.push('vin_check_digit_invalid');
  if (ctx.vinCountInStore !== 1) reasons.push('vin_not_unique_in_store');
  const years = shape ? vinModelYearCandidates(vin) : [];
  const yearConsistent =
    facts.year != null && years.length > 0 && years.includes(facts.year);
  if (shape && !yearConsistent)
    reasons.push('year_disagrees_with_vin_model_year');
  const wmi = shape ? makeConsistentWithWmi(vin, facts.make) : null;
  if (wmi === false) reasons.push('make_disagrees_with_wmi');
  return record(
    'identity.v1',
    reasons,
    {
      northAmerican,
      checkDigitValid: shape ? checkDigit : null,
      checkDigitEnforced: northAmerican,
      vinCountInStore: ctx.vinCountInStore,
      vinModelYears: years.join('/') || null,
      statedYear: facts.year,
      wmi: shape ? vin.slice(0, 3) : null,
      wmiMakeCheck:
        wmi === null ? 'not_determinable' : wmi ? 'consistent' : 'mismatch',
    },
    facts,
    ctx,
  );
}

export function verifyDescription(
  facts: VehicleFacts,
  ctx: VerificationContext,
): FieldVerificationRecord {
  const reasons: string[] = [];
  const maxYear = ctx.now.getUTCFullYear() + 2;
  if (facts.year == null || !Number.isInteger(facts.year))
    reasons.push('year_missing');
  else if (facts.year < 1981 || facts.year > maxYear)
    reasons.push('year_out_of_range');
  if (placeholder(facts.make)) reasons.push('make_missing');
  if (placeholder(facts.model)) reasons.push('model_missing');
  if (placeholder(facts.trim)) reasons.push('trim_missing');
  if (
    !blank(facts.make) &&
    !blank(facts.model) &&
    facts.make!.trim().toLowerCase() === facts.model!.trim().toLowerCase()
  )
    reasons.push('make_equals_model');
  return record(
    'description.v1',
    reasons,
    {
      yearPresent: facts.year != null,
      makePresent: !placeholder(facts.make),
      modelPresent: !placeholder(facts.model),
      trimPresent: !placeholder(facts.trim),
    },
    facts,
    ctx,
  );
}

const STOCK_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,39}$/;

export function verifyStockNumber(
  facts: VehicleFacts,
  ctx: VerificationContext,
): FieldVerificationRecord {
  const reasons: string[] = [];
  if (blank(facts.stock)) reasons.push('stock_missing');
  else if (!STOCK_SHAPE.test(facts.stock!.trim()))
    reasons.push('stock_malformed');
  if (ctx.stockSharedWithOtherVins > 0)
    reasons.push('stock_not_unique_in_store');
  return record(
    'stockNumber.v1',
    reasons,
    {
      present: !blank(facts.stock),
      otherVinsWithSameStock: ctx.stockSharedWithOtherVins,
    },
    facts,
    ctx,
  );
}

export function verifyStoreMapping(
  facts: VehicleFacts,
  ctx: VerificationContext,
): FieldVerificationRecord {
  const reasons: string[] = [];
  if (blank(facts.feedSourceKey)) reasons.push('source_key_missing');
  else if (ctx.resolvedStores.length === 0)
    reasons.push('source_key_resolves_to_no_store');
  else if (ctx.resolvedStores.length > 1)
    reasons.push('source_key_resolves_to_multiple_stores');
  else if (
    !ctx.rowStore ||
    ctx.resolvedStores[0].tenantSlug !== ctx.rowStore.tenantSlug ||
    ctx.resolvedStores[0].locationSlug !== ctx.rowStore.locationSlug
  )
    reasons.push('filed_under_a_different_store_than_its_source');
  if (ctx.otherStoresListingVin > 0)
    reasons.push('vin_listed_by_another_store_feed');
  return record(
    'storeMapping.v1',
    reasons,
    {
      sourceKey: facts.feedSourceKey,
      resolvedStoreCount: ctx.resolvedStores.length,
      otherStoresListingVin: ctx.otherStoresListingVin,
    },
    facts,
    ctx,
  );
}

const conditionOf = (s: string | null | undefined) => {
  const c = String(s ?? '')
    .trim()
    .toLowerCase();
  if (c === 'n' || c === 'new') return 'new';
  if (c === 'u' || c === 'used' || c === 'certified' || c === 'cpo')
    return 'used';
  return null;
};

export function verifyCondition(
  facts: VehicleFacts,
  ctx: VerificationContext,
): FieldVerificationRecord {
  const reasons: string[] = [];
  const stored = conditionOf(facts.condition);
  const feed = conditionOf(ctx.feedCondition);
  const rowCode = conditionOf(facts.feedObserved?.conditionCode);
  if (!stored) reasons.push('condition_missing');
  if (!feed) reasons.push('feed_condition_unknown');
  if (stored && feed && stored !== feed)
    reasons.push('condition_disagrees_with_feed');
  if (rowCode && feed && rowCode !== feed)
    reasons.push('row_condition_code_disagrees_with_feed');
  if (stored === 'new') {
    if (facts.mileage != null && facts.mileage > ctx.config.newMaxMileage)
      reasons.push('new_unit_mileage_too_high');
  } else if (stored === 'used') {
    if (facts.mileage == null) reasons.push('used_unit_mileage_missing');
    else if (facts.mileage > ctx.config.usedMaxMileage)
      reasons.push('used_unit_mileage_implausible');
  }
  if (facts.mileage != null && facts.mileage < 0)
    reasons.push('mileage_negative');
  return record(
    'condition.v1',
    reasons,
    {
      storedCondition: stored,
      feedCondition: feed,
      rowConditionCode: facts.feedObserved?.conditionCode ?? null,
      mileagePresent: facts.mileage != null,
      newMaxMileage: ctx.config.newMaxMileage,
    },
    facts,
    ctx,
  );
}

/**
 * A verified price is necessary for publication, never sufficient: the tenant's
 * publish-prices switch is a separate hard gate (see customer-inventory-policy).
 */
export function verifyPrice(
  facts: VehicleFacts,
  ctx: VerificationContext,
): FieldVerificationRecord {
  const o = facts.feedObserved;
  const reasons: string[] = [];
  if (!o || o.priceHash === null) reasons.push('price_absent_from_feed');
  else {
    if (o.priceInBounds !== true) reasons.push('price_out_of_bounds');
    if (
      o.priceStableImports < ctx.config.priceStableImports &&
      !o.priceChangedWithTimestamp
    )
      reasons.push('price_not_yet_stable');
  }
  return record(
    'price.v1',
    reasons,
    {
      present: Boolean(o && o.priceHash !== null),
      inBounds: o?.priceInBounds ?? null,
      stableImports: o?.priceStableImports ?? 0,
      requiredStableImports: ctx.config.priceStableImports,
      feedPriceTimestamp: o?.priceTimestamp ?? null,
      changedWithFeedTimestamp: o?.priceChangedWithTimestamp ?? false,
    },
    { ...facts, importRunId: o?.importRunId ?? facts.importRunId },
    ctx,
  );
}

/** Structure only: the URLs are never fetched. */
export function verifyPhotos(
  facts: VehicleFacts,
  ctx: VerificationContext,
): FieldVerificationRecord {
  const o = facts.feedObserved;
  const reasons: string[] = [];
  if (!o || o.photoCount === 0) reasons.push('photos_absent_from_feed');
  else if (o.photosAllHttps !== true) reasons.push('photo_url_not_https');
  return record(
    'photos.v1',
    reasons,
    { count: o?.photoCount ?? 0, allHttps: o?.photosAllHttps ?? null },
    { ...facts, importRunId: o?.importRunId ?? facts.importRunId },
    ctx,
  );
}

export function hostAllowed(host: string, allowedHosts: string[]): boolean {
  const h = host.toLowerCase();
  return allowedHosts.some((raw) => {
    const a = raw.toLowerCase().replace(/^www\./, '');
    return a.length > 0 && (h === a || h.endsWith(`.${a}`));
  });
}

export function verifyDetailUrl(
  facts: VehicleFacts,
  ctx: VerificationContext,
): FieldVerificationRecord {
  const o = facts.feedObserved;
  const reasons: string[] = [];
  if (!o || !o.detailUrlPresent) reasons.push('detail_url_absent_from_feed');
  else if (o.detailUrlHttps !== true || !o.detailUrlHost)
    reasons.push('detail_url_not_https');
  else if (!ctx.allowedDetailHosts.length)
    reasons.push('store_website_origins_not_configured');
  else if (!hostAllowed(o.detailUrlHost, ctx.allowedDetailHosts))
    reasons.push('detail_url_host_not_this_stores_website');
  return record(
    'detailUrl.v1',
    reasons,
    {
      present: o?.detailUrlPresent ?? false,
      https: o?.detailUrlHttps ?? null,
      host: o?.detailUrlHost ?? null,
      allowedHostCount: ctx.allowedDetailHosts.length,
    },
    { ...facts, importRunId: o?.importRunId ?? facts.importRunId },
    ctx,
  );
}

export function verifyFreshness(
  facts: VehicleFacts,
  ctx: VerificationContext,
): FieldVerificationRecord {
  const reasons: string[] = [];
  const ageMs = facts.sourceTimestamp
    ? ctx.now.getTime() - facts.sourceTimestamp.getTime()
    : null;
  if (!ctx.latestSuccessfulRunId) reasons.push('no_successful_import_for_feed');
  else if (
    facts.consecutiveAbsences > 0 ||
    facts.importRunId !== ctx.latestSuccessfulRunId
  )
    reasons.push('not_in_latest_successful_import');
  if (ageMs === null) reasons.push('export_timestamp_missing');
  else if (ageMs < 0) reasons.push('export_timestamp_in_future');
  else if (ctx.config.sourceAgeLimitMs === null)
    reasons.push('source_age_limit_not_configured');
  else if (ageMs > ctx.config.sourceAgeLimitMs) reasons.push('export_too_old');
  return record(
    'freshness.v1',
    reasons,
    {
      latestSuccessfulRunId: ctx.latestSuccessfulRunId,
      exportTimestamp: facts.sourceTimestamp?.toISOString() ?? null,
      ageMinutes: ageMs === null ? null : Math.round(ageMs / 60_000),
      ageLimitMinutes:
        ctx.config.sourceAgeLimitMs === null
          ? null
          : ctx.config.sourceAgeLimitMs / 60_000,
    },
    facts,
    ctx,
  );
}

export function lifecycleStateOf(
  facts: VehicleFacts,
  config: ReconciliationConfig,
): LifecycleState {
  if (facts.consecutiveAbsences >= config.removedAfterAbsences)
    return 'SOLD_OR_REMOVED';
  if (facts.consecutiveAbsences > 0) return 'MISSING';
  return facts.feedObserved?.lotStatus ?? 'UNKNOWN';
}

/**
 * Verified only when the feed itself says where the unit is (on the lot or in transit).
 * A blank status cell proves nothing, and absence proves neither a sale nor a removal.
 */
export function verifyLifecycle(
  facts: VehicleFacts,
  ctx: VerificationContext,
): FieldVerificationRecord {
  const state = lifecycleStateOf(facts, ctx.config);
  const reasons: string[] = [];
  if (state === 'MISSING') reasons.push('absent_from_latest_complete_import');
  else if (state === 'SOLD_OR_REMOVED')
    reasons.push('absent_for_configured_consecutive_imports');
  else if (state === 'UNKNOWN') reasons.push('feed_states_no_lot_status');
  return record(
    'lifecycle.v1',
    reasons,
    {
      state,
      consecutiveAbsences: facts.consecutiveAbsences,
      removedAfterAbsences: ctx.config.removedAfterAbsences,
      feedLotStatus: facts.feedObserved?.lotStatusRaw ?? null,
    },
    facts,
    ctx,
  );
}

export function verifyVehicle(
  facts: VehicleFacts,
  ctx: VerificationContext,
): VehicleFieldVerification {
  return {
    version: 1,
    computedAt: ctx.now.toISOString(),
    fields: {
      identity: verifyIdentity(facts, ctx),
      description: verifyDescription(facts, ctx),
      stockNumber: verifyStockNumber(facts, ctx),
      storeMapping: verifyStoreMapping(facts, ctx),
      condition: verifyCondition(facts, ctx),
      price: verifyPrice(facts, ctx),
      photos: verifyPhotos(facts, ctx),
      detailUrl: verifyDetailUrl(facts, ctx),
      freshness: verifyFreshness(facts, ctx),
      lifecycle: verifyLifecycle(facts, ctx),
    },
  };
}

export function failingBasicFields(
  v: VehicleFieldVerification,
): VerificationField[] {
  return BASIC_FIELDS.filter((f) => !v.fields[f].verified);
}

export function deriveReconciliationStatus(v: VehicleFieldVerification): {
  status: ReconciliationStatus;
  failing: VerificationField[];
} {
  const failing = failingBasicFields(v);
  return {
    status: failing.length ? 'PENDING_RECONCILIATION' : 'RECONCILED_BASIC',
    failing,
  };
}

/** Row status values this module may set on a vAuto unit. */
export type DerivedRowStatus =
  | 'AVAILABLE'
  | 'IN_TRANSIT'
  | 'PENDING_RECONCILIATION'
  | 'QUARANTINED'
  | 'MISSING'
  | 'REMOVED_FROM_LISTING';

/**
 * The customer-treatment status of a vAuto unit, from its verification:
 *  - absent from the latest complete import → MISSING, then REMOVED_FROM_LISTING (never offered);
 *  - identity or store mapping fails → QUARANTINED (withheld from customers);
 *  - otherwise PENDING_RECONCILIATION — shown as "listed, confirm with the store" — unless the
 *    availability switch is on AND lifecycle + freshness verify AND the unit is
 *    RECONCILED_BASIC, in which case the feed's own word decides: IN_TRANSIT or AVAILABLE.
 * A feed-stated in-transit unit without that gate stays PENDING_RECONCILIATION and is labelled
 * in transit by the wording layer; it is never called available.
 */
export function deriveRowStatus(
  v: VehicleFieldVerification,
  flags: { publishAvailability: boolean },
): DerivedRowStatus {
  const state = v.fields.lifecycle.evidence.state as LifecycleState;
  if (state === 'SOLD_OR_REMOVED') return 'REMOVED_FROM_LISTING';
  if (state === 'MISSING') return 'MISSING';
  if (!v.fields.identity.verified || !v.fields.storeMapping.verified)
    return 'QUARANTINED';
  if (
    flags.publishAvailability &&
    v.fields.lifecycle.verified &&
    v.fields.freshness.verified &&
    deriveReconciliationStatus(v).status === 'RECONCILED_BASIC'
  )
    return state === 'IN_TRANSIT' ? 'IN_TRANSIT' : 'AVAILABLE';
  return 'PENDING_RECONCILIATION';
}

/** Narrow stored JSON; malformed or absent reads as "not computed yet". */
export function readFieldVerification(
  json: unknown,
): VehicleFieldVerification | null {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
  const o = json as Partial<VehicleFieldVerification>;
  if (o.version !== 1 || !o.fields || typeof o.fields !== 'object') return null;
  for (const f of VERIFICATION_FIELDS) {
    const r = (o.fields as Record<string, unknown>)[f] as
      | Partial<FieldVerificationRecord>
      | undefined;
    if (!r || typeof r.verified !== 'boolean' || !Array.isArray(r.reasons))
      return null;
  }
  return o as VehicleFieldVerification;
}

/** True only when a stored record says the field verified. Absent = not verified. */
export function fieldVerified(
  json: unknown,
  field: VerificationField,
): boolean {
  return readFieldVerification(json)?.fields[field].verified === true;
}

/** True when the stored record says another VIN in the store shares this stock number. */
export function stockNumberAmbiguous(json: unknown): boolean {
  return (
    readFieldVerification(json)?.fields.stockNumber.reasons.includes(
      'stock_not_unique_in_store',
    ) === true
  );
}
