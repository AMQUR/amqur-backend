import { createHash } from 'crypto';

/**
 * What one export row carried for the fields that are not published today (price, photos,
 * detail page, lot status). Only hashes, counts, hosts and short status words are kept —
 * never a price value or a photo URL — so storing the evidence publishes nothing.
 */
export type FeedObserved = {
  /** sha256 prefix of the observed price; equality across imports is all that is needed. */
  priceHash: string | null;
  priceInBounds: boolean | null;
  /** Consecutive imports that carried this same price (1 on first sight). */
  priceStableImports: number;
  /** Feed-side "price last changed" timestamp, when the export has such a column. */
  priceTimestamp: string | null;
  /** True when the price differs from the previous import and the feed dated the change. */
  priceChangedWithTimestamp: boolean;
  photoCount: number;
  photosAllHttps: boolean | null;
  detailUrlPresent: boolean;
  detailUrlHttps: boolean | null;
  detailUrlHost: string | null;
  /** ON_LOT / IN_TRANSIT only when the row says so in words; otherwise UNKNOWN. */
  lotStatus: 'ON_LOT' | 'IN_TRANSIT' | 'UNKNOWN';
  /** Short raw status word as received (max 24 chars), for the vendor conversation. */
  lotStatusRaw: string | null;
  /** N / U as received in the New/Used column. */
  conditionCode: string | null;
  importRunId: string | null;
  observedAt: string;
};

/** The values of this import that may be published once verified and switched on. */
export type FeedPublishable = {
  price?: number;
  msrp?: number;
  photos?: string[];
};

export type FeedRowEvidence = {
  observed: FeedObserved;
  publishable: FeedPublishable;
};

export type FeedEvidenceConfig = {
  priceMin: number;
  priceMax: number;
};

const key = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, '');

const PRICE_COLUMNS = [
  'price',
  'sellingprice',
  'internetprice',
  'askingprice',
  'saleprice',
  'retailprice',
  'listprice',
];
const MSRP_COLUMNS = ['msrp'];
const PRICE_TIMESTAMP_COLUMNS = [
  'pricemodified',
  'pricelastmodified',
  'pricechangedate',
  'pricechanged',
  'pricedate',
  'lastpricechange',
  'priceupdated',
];
const PHOTO_COLUMNS = [
  'photos',
  'photourls',
  'photourl',
  'photourllist',
  'imagelist',
  'images',
  'imageurls',
  'imageurl',
];
const DETAIL_URL_COLUMNS = [
  'vdp',
  'vdpurl',
  'vdplink',
  'detailurl',
  'detailpageurl',
  'vehicleurl',
  'vehicledetailurl',
  'url',
  'link',
];
const LOT_STATUS_COLUMNS = [
  'availability',
  'lotstatus',
  'inventorystatus',
  'vehiclestatus',
  'status',
  'intransit',
];
const CONDITION_COLUMNS = ['newused'];

/** Which of the columns the reconciliation rules look for are present in an export header. */
export const EVIDENCE_COLUMN_GROUPS = {
  price: PRICE_COLUMNS,
  priceTimestamp: PRICE_TIMESTAMP_COLUMNS,
  photos: PHOTO_COLUMNS,
  detailUrl: DETAIL_URL_COLUMNS,
  lotStatus: LOT_STATUS_COLUMNS,
} as const;

function pick(row: Record<string, unknown>, names: readonly string[]) {
  for (const [column, value] of Object.entries(row)) {
    if (!names.includes(key(column))) continue;
    if (Array.isArray(value)) {
      if (value.length) return value;
      continue;
    }
    const s = value == null ? '' : String(value).trim();
    if (s) return s;
  }
  return undefined;
}

function money(value: unknown): number | undefined {
  if (value === undefined || Array.isArray(value)) return undefined;
  const n = Number(String(value).replace(/[$,\s]/g, ''));
  return Number.isFinite(n) ? Math.round(n) : undefined;
}

function urlList(value: unknown): string[] {
  const parts = Array.isArray(value)
    ? value.map((x) => String(x))
    : String(value ?? '').split(/[|;,\s]+/);
  return parts
    .map((p) => p.trim())
    .filter(Boolean)
    .slice(0, 60);
}

function isHttps(candidate: string): boolean {
  try {
    const u = new URL(candidate);
    return u.protocol === 'https:' && !u.username && !u.password;
  } catch {
    return false;
  }
}

/** Only an explicit word counts; an empty cell or an undefined vendor code stays UNKNOWN. */
export function parseLotStatus(raw: unknown): FeedObserved['lotStatus'] {
  const s = String(raw ?? '')
    .trim()
    .toLowerCase();
  if (/^(in[\s-]?transit|transit)$/.test(s)) return 'IN_TRANSIT';
  if (/^(on[\s-]?lot|in[\s-]?stock|on[\s-]?ground)$/.test(s)) return 'ON_LOT';
  return 'UNKNOWN';
}

export function hashPrice(price: number): string {
  return createHash('sha256')
    .update(`price:${price}`)
    .digest('hex')
    .slice(0, 16);
}

function parseTimestamp(value: unknown): string | null {
  if (value === undefined || Array.isArray(value)) return null;
  const at = new Date(String(value));
  return Number.isNaN(at.getTime()) ? null : at.toISOString();
}

/**
 * Evidence for one export row, given what was stored for the same VIN on the previous import.
 * `sameImport` is true when this is a recount of the import already recorded (no new export),
 * so the stability counter is not advanced twice for one file.
 */
export function extractFeedEvidence(
  row: Record<string, unknown>,
  previous: FeedObserved | null,
  ctx: {
    importRunId: string | null;
    now: Date;
    config: FeedEvidenceConfig;
  },
): FeedRowEvidence {
  const price = money(pick(row, PRICE_COLUMNS));
  const msrp = money(pick(row, MSRP_COLUMNS));
  const priceTimestamp = parseTimestamp(pick(row, PRICE_TIMESTAMP_COLUMNS));
  const priceHash = price !== undefined ? hashPrice(price) : null;
  const sameImport =
    previous !== null &&
    ctx.importRunId !== null &&
    previous.importRunId === ctx.importRunId;
  const unchanged =
    previous?.priceHash != null && previous.priceHash === priceHash;
  const priceStableImports =
    priceHash === null
      ? 0
      : unchanged
        ? previous.priceStableImports + (sameImport ? 0 : 1)
        : 1;
  const priceChangedWithTimestamp =
    priceHash !== null && !unchanged
      ? previous?.priceHash != null &&
        priceTimestamp !== null &&
        (previous.priceTimestamp === null ||
          priceTimestamp > previous.priceTimestamp)
      : unchanged
        ? (previous?.priceChangedWithTimestamp ?? false)
        : false;

  const photosRaw = pick(row, PHOTO_COLUMNS);
  const photos = photosRaw === undefined ? [] : urlList(photosRaw);
  const detailRaw = pick(row, DETAIL_URL_COLUMNS);
  const detail = typeof detailRaw === 'string' ? detailRaw : undefined;
  let detailHost: string | null = null;
  if (detail && isHttps(detail))
    detailHost = new URL(detail).hostname.toLowerCase();

  const lotRaw = pick(row, LOT_STATUS_COLUMNS);
  const conditionRaw = pick(row, CONDITION_COLUMNS);

  const priceInBounds =
    price === undefined
      ? null
      : price > 0 &&
        price >= ctx.config.priceMin &&
        price <= ctx.config.priceMax;

  return {
    observed: {
      priceHash,
      priceInBounds,
      priceStableImports,
      priceTimestamp,
      priceChangedWithTimestamp,
      photoCount: photos.length,
      photosAllHttps: photos.length ? photos.every(isHttps) : null,
      detailUrlPresent: Boolean(detail),
      detailUrlHttps: detail ? isHttps(detail) : null,
      detailUrlHost: detailHost,
      lotStatus: parseLotStatus(lotRaw),
      lotStatusRaw: typeof lotRaw === 'string' ? lotRaw.slice(0, 24) : null,
      conditionCode:
        typeof conditionRaw === 'string'
          ? conditionRaw.toUpperCase().slice(0, 4)
          : null,
      importRunId: ctx.importRunId,
      observedAt: ctx.now.toISOString(),
    },
    publishable: {
      price: priceInBounds ? price : undefined,
      msrp: msrp !== undefined && msrp > 0 ? msrp : undefined,
      photos: photos.length && photos.every(isHttps) ? photos : undefined,
    },
  };
}

/** Narrow stored JSON back to FeedObserved; anything malformed reads as "nothing observed". */
export function readFeedObserved(json: unknown): FeedObserved | null {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
  const o = json as Partial<FeedObserved>;
  if (typeof o.observedAt !== 'string') return null;
  return {
    priceHash: typeof o.priceHash === 'string' ? o.priceHash : null,
    priceInBounds:
      typeof o.priceInBounds === 'boolean' ? o.priceInBounds : null,
    priceStableImports:
      typeof o.priceStableImports === 'number' ? o.priceStableImports : 0,
    priceTimestamp:
      typeof o.priceTimestamp === 'string' ? o.priceTimestamp : null,
    priceChangedWithTimestamp: o.priceChangedWithTimestamp === true,
    photoCount: typeof o.photoCount === 'number' ? o.photoCount : 0,
    photosAllHttps:
      typeof o.photosAllHttps === 'boolean' ? o.photosAllHttps : null,
    detailUrlPresent: o.detailUrlPresent === true,
    detailUrlHttps:
      typeof o.detailUrlHttps === 'boolean' ? o.detailUrlHttps : null,
    detailUrlHost: typeof o.detailUrlHost === 'string' ? o.detailUrlHost : null,
    lotStatus:
      o.lotStatus === 'ON_LOT' || o.lotStatus === 'IN_TRANSIT'
        ? o.lotStatus
        : 'UNKNOWN',
    lotStatusRaw: typeof o.lotStatusRaw === 'string' ? o.lotStatusRaw : null,
    conditionCode: typeof o.conditionCode === 'string' ? o.conditionCode : null,
    importRunId: typeof o.importRunId === 'string' ? o.importRunId : null,
    observedAt: o.observedAt,
  };
}

/** Header names of an export, trimmed and bounded — names only, never a row value. */
export function headerColumnNames(
  rows: Array<Record<string, unknown>>,
): string[] {
  return Object.keys(rows[0] ?? {})
    .map((name) => name.trim().slice(0, 60))
    .slice(0, 200);
}
