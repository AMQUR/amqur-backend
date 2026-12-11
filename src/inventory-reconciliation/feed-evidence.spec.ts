import {
  extractFeedEvidence,
  hashPrice,
  headerColumnNames,
  parseLotStatus,
  readFeedObserved,
  type FeedObserved,
} from './feed-evidence';

const config = { priceMin: 500, priceMax: 500_000 };
const at = (runId: string, iso = '2026-12-10T18:00:00Z') => ({
  importRunId: runId,
  now: new Date(iso),
  config,
});

describe('extractFeedEvidence', () => {
  it('stores a hash and counts, never the price or a photo URL', () => {
    const { observed, publishable } = extractFeedEvidence(
      {
        'Internet Price': '$31,995',
        MSRP: '34000',
        Photos:
          'https://img.north-store.example/a.jpg|https://img.north-store.example/b.jpg',
        'VDP URL': 'https://www.north-store.example/inventory/unit-1',
        'New/Used': 'n',
        Availability: '',
      },
      null,
      at('run-1'),
    );
    expect(observed.priceHash).toBe(hashPrice(31995));
    expect(JSON.stringify(observed)).not.toContain('31995');
    expect(JSON.stringify(observed)).not.toContain('a.jpg');
    expect(observed).toMatchObject({
      priceInBounds: true,
      priceStableImports: 1,
      photoCount: 2,
      photosAllHttps: true,
      detailUrlPresent: true,
      detailUrlHttps: true,
      detailUrlHost: 'www.north-store.example',
      lotStatus: 'UNKNOWN',
      conditionCode: 'N',
      importRunId: 'run-1',
    });
    expect(publishable).toEqual({
      price: 31995,
      msrp: 34000,
      photos: [
        'https://img.north-store.example/a.jpg',
        'https://img.north-store.example/b.jpg',
      ],
    });
  });

  it('reports absent columns as absent, not as zero', () => {
    const { observed, publishable } = extractFeedEvidence(
      { VIN: 'x', Year: '2025' },
      null,
      at('run-1'),
    );
    expect(observed).toMatchObject({
      priceHash: null,
      priceInBounds: null,
      priceStableImports: 0,
      photoCount: 0,
      photosAllHttps: null,
      detailUrlPresent: false,
      detailUrlHttps: null,
      lotStatus: 'UNKNOWN',
    });
    expect(publishable).toEqual({});
  });

  it.each([
    ['0', false],
    ['-5', false],
    ['499', false],
    ['500', true],
    ['500000', true],
    ['500001', false],
  ])('price %s in bounds = %s', (price, ok) => {
    const { observed, publishable } = extractFeedEvidence(
      { Price: price },
      null,
      at('run-1'),
    );
    expect(observed.priceInBounds).toBe(ok);
    expect(publishable.price === undefined).toBe(!ok);
  });

  it('counts consecutive imports with the same price, once per import', () => {
    const first = extractFeedEvidence({ Price: '20000' }, null, at('run-1'));
    expect(first.observed.priceStableImports).toBe(1);
    const again = extractFeedEvidence(
      { Price: '20000' },
      first.observed,
      at('run-1'),
    );
    expect(again.observed.priceStableImports).toBe(1); // same import recounted
    const second = extractFeedEvidence(
      { Price: '20000' },
      first.observed,
      at('run-2'),
    );
    expect(second.observed.priceStableImports).toBe(2);
    const changed = extractFeedEvidence(
      { Price: '19500' },
      second.observed,
      at('run-3'),
    );
    expect(changed.observed).toMatchObject({
      priceStableImports: 1,
      priceChangedWithTimestamp: false,
    });
  });

  it('accepts a changed price at once only when the feed dates the change', () => {
    const before: FeedObserved = extractFeedEvidence(
      { Price: '20000', 'Price Modified': '2026-12-01T10:00:00Z' },
      null,
      at('run-1'),
    ).observed;
    const dated = extractFeedEvidence(
      { Price: '19500', 'Price Modified': '2026-12-09T10:00:00Z' },
      before,
      at('run-2'),
    ).observed;
    expect(dated.priceChangedWithTimestamp).toBe(true);
    const sameDate = extractFeedEvidence(
      { Price: '19000', 'Price Modified': '2026-12-01T10:00:00Z' },
      before,
      at('run-2'),
    ).observed;
    expect(sameDate.priceChangedWithTimestamp).toBe(false);
    // First sight of a price is not a dated change.
    expect(before.priceChangedWithTimestamp).toBe(false);
  });

  it('flags non-https photos and detail pages and publishes none of them', () => {
    const { observed, publishable } = extractFeedEvidence(
      {
        Photos: 'https://img.example/a.jpg,http://img.example/b.jpg',
        VDP: 'http://www.north-store.example/x',
      },
      null,
      at('run-1'),
    );
    expect(observed).toMatchObject({
      photoCount: 2,
      photosAllHttps: false,
      detailUrlPresent: true,
      detailUrlHttps: false,
      detailUrlHost: null,
    });
    expect(publishable.photos).toBeUndefined();
  });

  it('rejects a detail URL that carries credentials', () => {
    expect(
      extractFeedEvidence(
        { VDP: 'https://user:pw@www.north-store.example/x' },
        null,
        at('run-1'),
      ).observed.detailUrlHttps,
    ).toBe(false);
  });
});

describe('parseLotStatus', () => {
  it.each([
    ['In Transit', 'IN_TRANSIT'],
    ['in-transit', 'IN_TRANSIT'],
    ['INTRANSIT', 'IN_TRANSIT'],
    ['On Lot', 'ON_LOT'],
    ['in stock', 'ON_LOT'],
    ['', 'UNKNOWN'],
    ['R', 'UNKNOWN'],
    ['Y', 'UNKNOWN'],
    ['available', 'UNKNOWN'],
    [undefined, 'UNKNOWN'],
  ])('%j → %s', (raw, expected) => {
    expect(parseLotStatus(raw)).toBe(expected);
  });
});

describe('stored evidence', () => {
  it('round-trips and treats malformed JSON as nothing observed', () => {
    const { observed } = extractFeedEvidence(
      { Price: '20000', Availability: 'In Transit' },
      null,
      at('run-1'),
    );
    expect(readFeedObserved(JSON.parse(JSON.stringify(observed)))).toEqual(
      observed,
    );
    expect(readFeedObserved(null)).toBeNull();
    expect(readFeedObserved([])).toBeNull();
    expect(readFeedObserved({ priceHash: 'x' })).toBeNull();
    expect(
      readFeedObserved({ observedAt: 'x', lotStatus: 'SOLD' })?.lotStatus,
    ).toBe('UNKNOWN');
  });

  it('records header names only', () => {
    expect(
      headerColumnNames([{ ' VIN ': 'SECRETVIN', Price: '123' }]),
    ).toEqual(['VIN', 'Price']);
    expect(headerColumnNames([])).toEqual([]);
  });
});
