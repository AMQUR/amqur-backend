/**
 * VIN structure checks (ISO 3779 / 49 CFR 565). Pure functions, no network, no decoding service.
 * Nothing here invents a vehicle fact: each check only says whether what the feed stated is
 * consistent with the VIN it stated it for.
 */

const VIN_SHAPE = /^[A-HJ-NPR-Z0-9]{17}$/;

const TRANSLITERATION: Record<string, number> = {
  A: 1,
  B: 2,
  C: 3,
  D: 4,
  E: 5,
  F: 6,
  G: 7,
  H: 8,
  J: 1,
  K: 2,
  L: 3,
  M: 4,
  N: 5,
  P: 7,
  R: 9,
  S: 2,
  T: 3,
  U: 4,
  V: 5,
  W: 6,
  X: 7,
  Y: 8,
  Z: 9,
};
const WEIGHTS = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2];

export function normalizeVin(vin: string | null | undefined): string {
  return String(vin ?? '')
    .toUpperCase()
    .trim();
}

export function isVinShape(vin: string): boolean {
  return VIN_SHAPE.test(vin);
}

/** The check character position 9 must carry, or null when the VIN is not 17 valid characters. */
export function expectedVinCheckDigit(vin: string): string | null {
  const v = normalizeVin(vin);
  if (!isVinShape(v)) return null;
  let sum = 0;
  for (let i = 0; i < 17; i++) {
    const c = v[i];
    const value = c >= '0' && c <= '9' ? Number(c) : TRANSLITERATION[c];
    sum += value * WEIGHTS[i];
  }
  const r = sum % 11;
  return r === 10 ? 'X' : String(r);
}

export function vinCheckDigitValid(vin: string): boolean {
  const v = normalizeVin(vin);
  const expected = expectedVinCheckDigit(v);
  return expected !== null && v[8] === expected;
}

/**
 * World-manufacturer region 1–5 is North America (US, Canada, Mexico), where the check digit
 * is mandatory. Elsewhere position 9 may be a free character, so it is not enforced.
 */
export function isNorthAmericanVin(vin: string): boolean {
  return /^[1-5]/.test(normalizeVin(vin));
}

const YEAR_CODES = 'ABCDEFGHJKLMNPRSTVWXY123456789';

/**
 * Model years the 10th character can stand for. The code repeats every 30 years (A = 1980 and
 * 2010), so both candidates in the supported window are returned; empty when the character is
 * not a model-year code (I, O, Q, U, Z, 0).
 */
export function vinModelYearCandidates(vin: string): number[] {
  const v = normalizeVin(vin);
  if (!isVinShape(v)) return [];
  const i = YEAR_CODES.indexOf(v[9]);
  if (i < 0) return [];
  return [1980 + i, 2010 + i];
}

const CHRYSLER_GROUP = ['jeep', 'dodge', 'chrysler', 'ram'];
const NISSAN_GROUP = ['nissan', 'infiniti'];

/**
 * Small built-in WMI table: the brands a world-manufacturer identifier is assigned to. Kept to
 * prefixes of the franchises these rooftops sell plus a few common trade-in makes. A WMI that
 * is not listed is "not determinable" and never fails a unit.
 */
const WMI_MAKES: Record<string, readonly string[]> = {
  '1C3': CHRYSLER_GROUP,
  '1C4': CHRYSLER_GROUP,
  '1C6': CHRYSLER_GROUP,
  '2C3': CHRYSLER_GROUP,
  '2C4': CHRYSLER_GROUP,
  '3C4': CHRYSLER_GROUP,
  '3C6': CHRYSLER_GROUP,
  '3C7': CHRYSLER_GROUP,
  '1G1': ['chevrolet'],
  '1GC': ['chevrolet'],
  '1GN': ['chevrolet'],
  '2G1': ['chevrolet'],
  '3G1': ['chevrolet'],
  '3GN': ['chevrolet'],
  '1GT': ['gmc'],
  '1GK': ['gmc'],
  '1N4': NISSAN_GROUP,
  '1N6': NISSAN_GROUP,
  '3N1': NISSAN_GROUP,
  '5N1': NISSAN_GROUP,
  JN1: NISSAN_GROUP,
  JN8: NISSAN_GROUP,
  '1FA': ['ford'],
  '1FM': ['ford'],
  '1FT': ['ford'],
  '1HG': ['honda'],
  '4T1': ['toyota'],
  '5TD': ['toyota'],
  WBA: ['bmw'],
};

export function normalizeMake(make: string | null | undefined): string {
  const m = String(make ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
  if (m === 'chevy') return 'chevrolet';
  if (m === 'ramtrucks') return 'ram';
  return m;
}

/**
 * true/false when the WMI is in the built-in table; null when it is not determinable.
 */
export function makeConsistentWithWmi(
  vin: string,
  make: string | null | undefined,
): boolean | null {
  const v = normalizeVin(vin);
  if (!isVinShape(v)) return null;
  const allowed = WMI_MAKES[v.slice(0, 3)];
  if (!allowed) return null;
  return allowed.includes(normalizeMake(make));
}
