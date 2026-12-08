import { InventoryEngine, vehicleHasFeature } from './inventory.engine';
import { PrismaService } from '../../prisma/prisma.service';

describe('InventoryEngine.searchVehicles', () => {
  const findMany = jest.fn();
  const engine = new InventoryEngine({
    vehicle: { findMany },
  } as unknown as PrismaService);

  beforeEach(() => {
    findMany.mockReset();
    findMany.mockResolvedValue([]);
  });

  const lastWhere = (): { AND: Record<string, unknown>[] } => {
    expect(findMany).toHaveBeenCalled();
    return findMany.mock.calls.at(-1)![0].where;
  };

  it('omits all vAuto SFTP rows without a configured source age', async () => {
    const env = { ...process.env };
    delete env.AMQUR_VAUTO_MAX_SOURCE_AGE_MINUTES;
    delete env.AMQUR_VAUTO_PUBLISH_AVAILABILITY;
    jest.replaceProperty(process, 'env', env);
    try {
      await engine.searchVehicles({ tenantId: 't1', includeInTransit: false });
      expect(lastWhere().AND).toEqual(
        expect.arrayContaining([
          {
            OR: [
              { source: null },
              { NOT: { source: { startsWith: 'vauto_sftp:' } } },
            ],
          },
          { status: { in: ['AVAILABLE'] } },
        ]),
      );
    } finally {
      jest.restoreAllMocks();
    }
  });

  it('never treats the freshness threshold as permission to publish vAuto availability', async () => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      AMQUR_VAUTO_MAX_SOURCE_AGE_MINUTES: '60',
      AMQUR_VAUTO_PUBLISH_AVAILABILITY: 'false',
    });
    try {
      await engine.searchVehicles({ tenantId: 't1' });
      expect(lastWhere().AND).toContainEqual({
        OR: [
          { source: null },
          { NOT: { source: { startsWith: 'vauto_sftp:' } } },
        ],
      });
    } finally {
      jest.restoreAllMocks();
    }
  });

  it('requires verified status and a recent source timestamp for vAuto search and exact lookups', async () => {
    const findFirst = jest.fn().mockResolvedValue(null);
    const exactEngine = new InventoryEngine({
      vehicle: { findMany, findFirst },
    } as unknown as PrismaService);
    const now = new Date('2026-12-05T19:15:00Z');
    jest.useFakeTimers().setSystemTime(now);
    jest.replaceProperty(process, 'env', {
      ...process.env,
      AMQUR_VAUTO_MAX_SOURCE_AGE_MINUTES: '60',
      AMQUR_VAUTO_PUBLISH_AVAILABILITY: 'true',
    });
    try {
      const vautoClause = {
        OR: expect.arrayContaining([
          {
            source: { startsWith: 'vauto_sftp:' },
            freshnessState: 'FRESH',
            status: { in: ['AVAILABLE', 'IN_TRANSIT'] },
            sourceTimestamp: {
              gte: new Date('2026-12-05T18:15:00Z'),
              lte: now,
            },
          },
        ]),
      };
      await exactEngine.searchVehicles({ tenantId: 't1' });
      expect(lastWhere().AND).toContainEqual(vautoClause);
      await exactEngine.getVehicleByVin('t1', '1C4RJFBG0MC100001');
      await exactEngine.getVehicleByStock('t1', 'S1');
      await exactEngine.getVehiclesByVin('t1', ['1C4RJFBG0MC100001']);
      expect(findFirst.mock.calls.map(([args]) => args.where.AND)).toEqual([
        [vautoClause],
        [vautoClause],
      ]);
      expect(lastWhere().AND).toContainEqual(vautoClause);
    } finally {
      jest.restoreAllMocks();
      jest.useRealTimers();
    }
  });

  it('applies maxPrice as price lte', async () => {
    await engine.searchVehicles({ tenantId: 't1', maxPrice: 40000 });
    const { AND } = lastWhere();
    expect(AND).toEqual(expect.arrayContaining([{ price: { lte: 40000 } }]));
  });

  it('applies color and model filters together', async () => {
    await engine.searchVehicles({
      tenantId: 't1',
      model: 'Grand Cherokee',
      color: 'red',
      maxPrice: 50000,
    });
    const { AND } = lastWhere();
    expect(AND).toEqual(
      expect.arrayContaining([
        {
          model: { contains: 'Grand Cherokee', mode: 'insensitive' },
        },
        { color: { contains: 'red', mode: 'insensitive' } },
        { price: { lte: 50000 } },
      ]),
    );
  });

  it('applies body type SUV with case-insensitive contains', async () => {
    await engine.searchVehicles({ tenantId: 't1', bodyType: 'SUV' });
    const { AND } = lastWhere();
    expect(AND).toEqual(
      expect.arrayContaining([
        {
          OR: [
            { bodyType: { contains: 'SUV', mode: 'insensitive' } },
            { bodyType: { contains: 'Sport Utility', mode: 'insensitive' } },
          ],
        },
      ]),
    );
  });

  it('fail-closed: empty DB result yields no vehicles (no fabricated VINs)', async () => {
    findMany.mockResolvedValue([]);
    const rows = await engine.searchVehicles({
      tenantId: 't1',
      make: 'Jeep',
      model: 'Wrangler',
      color: 'purple',
      maxPrice: 1,
    });
    expect(rows).toEqual([]);
  });

  it('returns only rows from the database (maps VINs faithfully)', async () => {
    findMany.mockResolvedValue([
      {
        id: 'v1',
        vin: '1C4RJFBG0MC100001',
        stock: 'S1',
        year: 2025,
        make: 'Jeep',
        model: 'Wrangler',
        trim: null,
        price: 41890,
        msrp: null,
        mileage: 12,
        color: 'Red',
        drivetrain: '4WD',
        bodyType: 'SUV',
        transmission: null,
        fuelType: null,
        photos: [],
        features: [],
        condition: 'new',
        status: 'AVAILABLE',
        locationId: 'loc1',
        lastSeenAt: new Date(),
        source: 'feed',
        freshnessState: 'FRESH',
        createdAt: new Date(),
      },
    ]);
    const rows = await engine.searchVehicles({
      tenantId: 't1',
      model: 'Wrangler',
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].vin).toBe('1C4RJFBG0MC100001');
  });
});

describe('InventoryEngine.getVehiclesByVin', () => {
  const findMany = jest.fn();
  const engine = new InventoryEngine({
    vehicle: { findMany },
  } as unknown as PrismaService);

  beforeEach(() => {
    findMany.mockReset();
  });

  it('omits VINs not in inventory instead of inventing placeholders', async () => {
    findMany.mockResolvedValue([
      {
        id: 'v1',
        vin: '1C4RJFBG0MC100001',
        stock: 'S1',
        year: 2025,
        make: 'Jeep',
        model: 'Wrangler',
        trim: null,
        price: 41890,
        msrp: null,
        mileage: 12,
        color: 'Red',
        drivetrain: '4WD',
        bodyType: 'SUV',
        transmission: null,
        fuelType: null,
        photos: [],
        features: null,
        condition: 'new',
        status: 'AVAILABLE',
        locationId: 'loc1',
        lastSeenAt: new Date(),
        source: 'feed',
        freshnessState: 'FRESH',
        createdAt: new Date(),
      },
    ]);
    const rows = await engine.getVehiclesByVin('t1', [
      '1C4RJFBG0MC100001',
      '1C4RJFBG0MC999999',
    ]);
    expect(rows.map((v) => v.vin)).toEqual(['1C4RJFBG0MC100001']);
  });
});

describe('vehicleHasFeature', () => {
  it('returns null when feature list is unknown', () => {
    expect(vehicleHasFeature(undefined, 'heated seats')).toBeNull();
    expect(vehicleHasFeature([], 'heated seats')).toBeNull();
  });
});

describe('InventoryEngine.browseForStaff', () => {
  const count = jest.fn();
  const findMany = jest.fn();
  const findFirst = jest.fn();
  const engine = new InventoryEngine({
    vehicle: { count, findMany, findFirst },
  } as unknown as PrismaService);

  const dbRow = {
    id: 'v1',
    vin: '1C4RJFBG0MC100001',
    stock: 'S1',
    year: 2025,
    make: 'Jeep',
    model: 'Wrangler',
    trim: null,
    price: 41890,
    msrp: null,
    mileage: 12,
    color: 'Red',
    drivetrain: '4WD',
    bodyType: 'SUV',
    transmission: null,
    fuelType: null,
    photos: [],
    features: [],
    condition: 'new',
    status: 'SOLD',
    locationId: 'loc1',
    lastSeenAt: new Date('2026-01-02T12:00:00.000Z'),
    source: 'feed',
    freshnessState: 'FRESH',
    createdAt: new Date(),
  };

  beforeEach(() => {
    findMany.mockReset();
    findFirst.mockReset();
    count.mockReset();
    count.mockResolvedValue(0);
    findMany.mockResolvedValue([]);
    findFirst.mockResolvedValue(null);
  });

  it('pages a rooftop-scoped catalog and counts all matching pending inventory', async () => {
    const sourceTimestamp = new Date('2026-12-05T18:00:00Z');
    const pendingRow = {
      ...dbRow,
      source: 'vauto_sftp:jeep_north/used',
      sourceTimestamp,
      status: 'PENDING_RECONCILIATION',
      photos: ['https://example.com/unapproved.jpg'],
      msrp: 59000,
    };
    const now = new Date('2026-12-05T20:00:00Z');
    jest.useFakeTimers().setSystemTime(now);
    jest.replaceProperty(process, 'env', {
      ...process.env,
      AMQUR_VAUTO_MAX_SOURCE_AGE_MINUTES: '60',
      AMQUR_VAUTO_PUBLISH_AVAILABILITY: 'true',
      AMQUR_VAUTO_PUBLISH_PRICES: 'false',
      AMQUR_VAUTO_PUBLISH_PHOTOS: 'false',
    });
    try {
      findMany.mockResolvedValue([pendingRow, { ...pendingRow, id: 'v2' }]);
      count.mockResolvedValue(10);
      const result = await engine.searchForStaff({
        tenantId: 't1',
        locationId: 'loc1',
        cursor: 'v0',
        limit: 1,
        condition: 'used',
        year: 2025,
        trim: 'Sport',
        status: 'PENDING_RECONCILIATION',
      });
      const filters = expect.arrayContaining([
        { tenantId: 't1' },
        { locationId: 'loc1' },
        { condition: { in: ['used', 'Used', 'certified', 'Certified'] } },
        { year: 2025 },
        { trim: { contains: 'Sport', mode: 'insensitive' } },
        { status: 'PENDING_RECONCILIATION' },
      ]);
      expect(count).toHaveBeenCalledWith({ where: { AND: filters } });
      expect(findMany).toHaveBeenCalledWith({
        where: { AND: filters, id: { gt: 'v0' } },
        orderBy: { id: 'asc' },
        take: 2,
      });
      expect(result).toEqual({
        total: 10,
        nextCursor: 'v1',
        items: [
          expect.objectContaining({
            id: 'v1',
            status: 'PENDING_RECONCILIATION',
            lastSeenAt: sourceTimestamp.toISOString(),
            freshnessState: 'STALE',
            photos: [],
            price: undefined,
            msrp: undefined,
          }),
        ],
      });
    } finally {
      jest.restoreAllMocks();
      jest.useRealTimers();
    }
  });

  it('scopes exact legacy staff queries to the selected location', async () => {
    await engine.browseForStaff({
      tenantId: 't1',
      locationId: 'loc1',
      stock: 'S1',
    });
    expect(findFirst).toHaveBeenCalledWith({
      where: expect.objectContaining({
        tenantId: 't1',
        locationId: 'loc1',
        stock: { equals: 'S1', mode: 'insensitive' },
      }),
    });
  });

  it('looks up a single VIN and does not run a broad search', async () => {
    findFirst.mockResolvedValue(dbRow);
    const rows = await engine.browseForStaff({
      tenantId: 't1',
      vin: '1c4rjfbg0mc100001',
    });
    expect(findMany).not.toHaveBeenCalled();
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          tenantId: 't1',
          vin: '1C4RJFBG0MC100001',
        }),
      }),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('SOLD');
  });

  it('returns empty when VIN is not in inventory (no placeholder vehicle)', async () => {
    findFirst.mockResolvedValue(null);
    const rows = await engine.browseForStaff({
      tenantId: 't1',
      vin: 'MISSING',
    });
    expect(rows).toEqual([]);
  });

  it('looks up stock before listing when stock is provided', async () => {
    findFirst.mockResolvedValue(dbRow);
    const rows = await engine.browseForStaff({
      tenantId: 't1',
      stock: 's1',
    });
    expect(findMany).not.toHaveBeenCalled();
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          stock: { equals: 's1', mode: 'insensitive' },
        }),
      }),
    );
    expect(rows[0].stock).toBe('S1');
  });

  it('scopes browse to rooftop plus tenant-wide rows', async () => {
    findMany.mockResolvedValue([dbRow]);
    await engine.browseForStaff({
      tenantId: 't1',
      locationId: 'loc1',
      make: 'Jeep',
    });
    const { where } = findMany.mock.calls[0][0];
    expect(where.AND).toEqual(
      expect.arrayContaining([
        { tenantId: 't1' },
        { OR: [{ locationId: 'loc1' }, { locationId: null }] },
        { make: { contains: 'Jeep', mode: 'insensitive' } },
      ]),
    );
  });

  it('list browse uses only the requested tenantId (wrong tenant → empty)', async () => {
    findMany.mockResolvedValue([]);
    const rows = await engine.browseForStaff({
      tenantId: 'tenant-b',
      make: 'Jeep',
    });
    expect(rows).toEqual([]);
    expect(findMany).toHaveBeenCalledTimes(1);
    const { where } = findMany.mock.calls[0][0];
    expect(where.AND).toEqual(
      expect.arrayContaining([{ tenantId: 'tenant-b' }]),
    );
  });

  it('VIN lookup is tenant-scoped (other tenant’s VIN → empty)', async () => {
    findFirst.mockResolvedValue(null);
    const rows = await engine.browseForStaff({
      tenantId: 'tenant-b',
      vin: '1C4RJFBG0MC100001',
    });
    expect(rows).toEqual([]);
    expect(findMany).not.toHaveBeenCalled();
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          tenantId: 'tenant-b',
          vin: '1C4RJFBG0MC100001',
        }),
      }),
    );
  });

  it('applies free-text q across make, model, trim, vin, and stock', async () => {
    await engine.browseForStaff({ tenantId: 't1', q: 'wrangler' });
    const { where } = findMany.mock.calls[0][0];
    expect(where.AND).toEqual(
      expect.arrayContaining([
        {
          OR: [
            { make: { contains: 'wrangler', mode: 'insensitive' } },
            { model: { contains: 'wrangler', mode: 'insensitive' } },
            { trim: { contains: 'wrangler', mode: 'insensitive' } },
            { vin: { contains: 'WRANGLER' } },
            { stock: { contains: 'wrangler', mode: 'insensitive' } },
          ],
        },
      ]),
    );
  });
});
