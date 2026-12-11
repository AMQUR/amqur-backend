import { expectedVinCheckDigit } from './vin-rules';
import type {
  ReconciliationConfig,
  VehicleFacts,
  VerificationContext,
} from './field-verification';

/** Test helpers only: synthetic, real-format VINs. No real vehicle is described. */

/** `stem` = 8 chars (WMI + descriptor), `tail` = 8 chars (year code, plant, serial). */
export function syntheticVin(stem: string, tail: string): string {
  const draft = `${stem}0${tail}`;
  return `${stem}${expectedVinCheckDigit(draft)}${tail}`;
}

/** 2025 Jeep-pattern VIN (year code S), serial n. */
export const jeepVin = (n: number) =>
  syntheticVin('1C4HJXDG', `SW${String(n).padStart(6, '0')}`);

export const TEST_CONFIG: ReconciliationConfig = {
  priceMin: 500,
  priceMax: 500_000,
  priceStableImports: 2,
  newMaxMileage: 5_000,
  usedMaxMileage: 500_000,
  removedAfterAbsences: 3,
  sourceAgeLimitMs: 1_500 * 60_000,
};

export const NOW = new Date('2026-12-10T18:00:00Z');

export function facts(over: Partial<VehicleFacts> = {}): VehicleFacts {
  return {
    vin: jeepVin(1),
    stock: 'ST-001',
    year: 2025,
    make: 'Jeep',
    model: 'Wrangler',
    trim: 'Sport',
    mileage: 12,
    condition: 'new',
    locationId: 'loc-north',
    feedSourceKey: 'jeep_north/new',
    importRunId: 'run-1',
    sourceTimestamp: new Date('2026-12-10T17:30:00Z'),
    consecutiveAbsences: 0,
    feedObserved: null,
    ...over,
  };
}

export function context(
  over: Partial<VerificationContext> = {},
): VerificationContext {
  return {
    now: NOW,
    config: TEST_CONFIG,
    vinCountInStore: 1,
    stockSharedWithOtherVins: 0,
    otherStoresListingVin: 0,
    resolvedStores: [{ tenantSlug: 'jeep-of-chicago', locationSlug: 'main' }],
    rowStore: { tenantSlug: 'jeep-of-chicago', locationSlug: 'main' },
    feedCondition: 'new',
    latestSuccessfulRunId: 'run-1',
    allowedDetailHosts: ['www.north-store.example'],
    ...over,
  };
}
