import { ConfigService } from '@nestjs/config';
import * as path from 'path';
import { VehicleNormalizer } from '../../inventory-feed/normalizer/vehicle.normalizer';
import { VAutoSftpIngestionService } from './vauto-sftp-ingestion.service';
import { FixtureSftpTransport } from './sftp/fixture-sftp-transport';

const FIXTURE_ROOT = path.join(
  __dirname,
  '../../../fixtures/vauto/dial-difference-sftp',
);

describe('VAutoSftpIngestionService', () => {
  const parseFeed = jest.fn();
  const upsertVehicles = jest.fn();
  const updateVehicleLifecycle = jest.fn();
  const importCreate = jest.fn();
  const importUpdate = jest.fn();
  const importFindFirst = jest.fn();
  const findManyVehicles = jest.fn();
  const tenantFindFirst = jest.fn();
  const locationFindFirst = jest.fn();

  const configMap: Record<string, string> = {
    AMQUR_VAUTO_SFTP_ENABLED: 'true',
    AMQUR_VAUTO_PUBLISH_PRICES: 'false',
    AMQUR_VAUTO_PUBLISH_PHOTOS: 'false',
  };

  const prismaMock = {
    tenant: { findFirst: tenantFindFirst },
    location: { findFirst: locationFindFirst },
    vehicle: { findMany: findManyVehicles },
    inventoryImportRun: {
      create: importCreate,
      update: importUpdate,
      findFirst: importFindFirst,
    },
    $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        inventoryImportRun: {
          create: importCreate,
          update: importUpdate,
          findFirst: importFindFirst,
        },
        vehicle: { findMany: findManyVehicles },
        $queryRaw: async () => [{ acquired: true }],
      }),
    ),
  };

  const opsAlerts = {
    notify: jest.fn().mockResolvedValue({ delivered: false }),
  };

  const service = new VAutoSftpIngestionService(
    prismaMock as never,
    {
      get: (k: string) => configMap[k],
    } as unknown as ConfigService,
    { parseFeed } as never,
    {
      upsertVehicles,
      updateVehicleLifecycle,
    } as never,
    { increment: jest.fn() } as never,
    opsAlerts as never,
  );

  beforeEach(() => {
    delete configMap.AMQUR_VAUTO_MAX_SOURCE_AGE_MINUTES;
    jest.restoreAllMocks();
    jest.clearAllMocks();
    importCreate.mockResolvedValue({
      id: 'run-1',
      startedAt: new Date('2026-11-20T12:00:00Z'),
    });
    importUpdate.mockResolvedValue({});
    importFindFirst.mockResolvedValue(null);
    findManyVehicles.mockResolvedValue([]);
    parseFeed.mockReturnValue([
      {
        vin: '1C4HJXDG0FW000001',
        year: 2025,
        make: 'Jeep',
        model: 'Wrangler',
      },
    ]);
    // VehicleNormalizer.normalize is used — return shape that normalizer accepts via parseFeed records
  });

  it('is disabled by default flag', () => {
    const off = new VAutoSftpIngestionService(
      {} as never,
      { get: () => 'false' } as unknown as ConfigService,
      {} as never,
      {} as never,
      { increment: jest.fn() } as never,
      { notify: jest.fn() } as never,
    );
    expect(off.isEnabled()).toBe(false);
  });

  it('rejects duplicate VINs in one snapshot and preserves inventory', async () => {
    tenantFindFirst.mockResolvedValue({
      id: 'tenant-jeep',
      slug: 'jeep-of-chicago',
    });
    locationFindFirst.mockResolvedValue({
      id: 'loc-jeep',
      inventoryMinRecords: 1,
    });
    parseFeed.mockReturnValue([
      { vin: '1C4HJXDG0FW000001', year: 2025, make: 'Jeep', model: 'A' },
      { vin: '1C4HJXDG0FW000001', year: 2025, make: 'Jeep', model: 'B' },
    ]);
    jest
      .spyOn(VehicleNormalizer, 'normalize')
      .mockImplementation((raw: { vin: string; model: string }) => ({
        vin: raw.vin,
        year: 2025,
        make: 'Jeep',
        model: raw.model,
      }));

    const transport = new FixtureSftpTransport(FIXTURE_ROOT);
    const result = await service.runOneSource(
      service.source('jeep_north/new')!,
      transport,
    );
    expect(result.status).toBe('REJECTED_ANOMALY');
    expect(result.preservedInventory).toBe(true);
    expect(
      result.anomalies?.some((a) => a.startsWith('duplicate_vin_in_feed')),
    ).toBe(true);
    expect(upsertVehicles).not.toHaveBeenCalled();
    expect(opsAlerts.notify).toHaveBeenCalled();
    await transport.dispose();
  });

  function csvTransport(csv: string) {
    const body = Buffer.from(csv);
    const file = {
      name: 'inventory.csv',
      remotePath: '/jeep_north/new/inventory.csv',
      size: body.length,
      modifyTimeMs: Date.now() - 1000,
    };
    return {
      list: async () => [file],
      download: async () => ({
        ...file,
        body,
        checksumSha256: VAutoSftpIngestionService.checksum(body),
      }),
      dispose: async () => undefined,
    };
  }

  const header =
    'DealerId,VIN,Stock #,New/Used,Year,Make,Model,Series,Colour,Availability\n';
  const validCsv =
    header +
    'jeep_of_chicago_new,1C4HJXDG0FW000001,ST-001,N,2025,Jeep,Wrangler,Sport,Black,\n';

  it('normalizes actual CSV headers and stages an unconfirmed vehicle without exposing stock availability', async () => {
    tenantFindFirst.mockResolvedValue({ id: 'tenant-jeep' });
    locationFindFirst.mockResolvedValue({ id: 'loc-jeep' });
    const source = service.source('jeep_north/new')!;
    const result = await service.runOneSource(source, csvTransport(validCsv));
    expect(result).toMatchObject({
      status: 'SUCCEEDED',
      inserts: 1,
      updates: 0,
      validCount: 1,
    });
    expect(upsertVehicles).toHaveBeenCalledWith(
      'tenant-jeep',
      'loc-jeep',
      [
        expect.objectContaining({
          stock: 'ST-001',
          trim: 'Sport',
          color: 'Black',
        }),
      ],
      expect.objectContaining({
        status: 'PENDING_RECONCILIATION',
        sourceTimestamp: expect.any(Date),
      }),
    );
  });

  it.each([
    ['wrong_rooftop', validCsv.replace('jeep_of_chicago_new', 'dial_cdjr_new')],
    ['wrong_condition', validCsv.replace(',N,', ',U,')],
    ['existing_vin_owned_by_another_source', validCsv],
    ['below_min_records', header],
  ])('rejects %s without changing vehicles', async (anomaly, csv) => {
    tenantFindFirst.mockResolvedValue({ id: 'tenant-jeep' });
    locationFindFirst.mockResolvedValue({ id: 'loc-jeep' });
    if (anomaly === 'existing_vin_owned_by_another_source') {
      findManyVehicles.mockResolvedValue([
        {
          vin: '1C4HJXDG0FW000001',
          locationId: 'loc-jeep',
          feedSourceKey: 'jeep_north/used',
        },
      ]);
    }
    const result = await service.runOneSource(
      service.source('jeep_north/new')!,
      csvTransport(csv),
    );
    expect(result).toMatchObject({
      status: 'REJECTED_ANOMALY',
      anomalies: expect.arrayContaining([anomaly]),
    });
    expect(upsertVehicles).not.toHaveBeenCalled();
  });

  it('holds a source older than the configured freshness threshold', async () => {
    configMap.AMQUR_VAUTO_MAX_SOURCE_AGE_MINUTES = '0.001';
    tenantFindFirst.mockResolvedValue({ id: 'tenant-jeep' });
    locationFindFirst.mockResolvedValue({ id: 'loc-jeep' });
    const source = service.source('jeep_north/new')!;
    expect(
      await service.runOneSource(source, csvTransport(validCsv)),
    ).toMatchObject({
      status: 'REJECTED_ANOMALY',
      detail: 'source_export_stale',
    });
    expect(upsertVehicles).not.toHaveBeenCalled();
    expect(opsAlerts.notify).toHaveBeenCalled();
  });

  it('does not write receipts or vehicles for dry runs and checksum retries', async () => {
    tenantFindFirst.mockResolvedValue({ id: 'tenant-jeep' });
    locationFindFirst.mockResolvedValue({ id: 'loc-jeep' });
    const source = service.source('jeep_north/new')!;
    const transport = csvTransport(validCsv);
    const file = await transport.download();
    expect(await service.runOneSource(source, transport, true)).toMatchObject({
      status: 'DRY_RUN',
      inserts: 1,
    });
    importFindFirst.mockResolvedValue({
      id: 'previous-run',
      sourceModifiedAt: new Date(file.modifyTimeMs),
      checksum: file.checksumSha256,
      validCount: 1,
    });
    expect(await service.runOneSource(source, transport)).toMatchObject({
      status: 'SUCCEEDED',
      runId: 'previous-run',
      duplicates: 1,
    });
    expect(importCreate).not.toHaveBeenCalled();
    expect(upsertVehicles).not.toHaveBeenCalled();
  });

  it('detects XML/JSON/CSV formats without guessing unsupported bodies', () => {
    expect(service.detectFormat('inv.xml', Buffer.from('<adf></adf>'))).toBe(
      'XML',
    );
    expect(
      service.detectFormat('inv.json', Buffer.from('{"vehicles":[]}')),
    ).toBe('JSON');
    expect(
      service.detectFormat('inv.csv', Buffer.from('vin,year,make\n')),
    ).toBe('CSV');
    expect(service.detectFormat('inv.bin', Buffer.from([0, 1, 2]))).toBeNull();
  });

  it('ingests jeep_north/new via fixture transport and scopes lifecycle', async () => {
    tenantFindFirst.mockResolvedValue({
      id: 'tenant-jeep',
      slug: 'jeep-of-chicago',
    });
    locationFindFirst.mockResolvedValue({
      id: 'loc-jeep',
      inventoryMinRecords: 1,
    });
    jest.spyOn(VehicleNormalizer, 'normalize').mockReturnValue({
      vin: '1C4HJXDG0FW000001',
      year: 2025,
      make: 'Jeep',
      model: 'Wrangler',
      price: 44995,
      photos: ['https://cdn.example/x.jpg'],
    } as never);

    const transport = new FixtureSftpTransport(FIXTURE_ROOT);
    const source = service.source('jeep_north/new')!;
    const result = await service.runOneSource(source, transport);

    expect(result.status).toBe('SUCCEEDED');
    expect(upsertVehicles).toHaveBeenCalledWith(
      'tenant-jeep',
      'loc-jeep',
      expect.arrayContaining([
        expect.objectContaining({
          vin: '1C4HJXDG0FW000001',
          condition: 'new',
        }),
      ]),
      expect.objectContaining({
        feedSourceKey: 'jeep_north/new',
        publishPrices: false,
        publishPhotos: false,
      }),
    );
    expect(updateVehicleLifecycle).toHaveBeenCalledWith(
      'loc-jeep',
      expect.objectContaining({ feedSourceKey: 'jeep_north/new' }),
    );
    await transport.dispose();
  });

  it('skips unmapped tenants without writing inventory', async () => {
    tenantFindFirst.mockResolvedValue(null);
    const transport = new FixtureSftpTransport(FIXTURE_ROOT);
    const result = await service.runOneSource(
      service.source('cdjr_south/used')!,
      transport,
    );
    expect(result.status).toBe('SKIPPED_UNMAPPED_TENANT');
    expect(upsertVehicles).not.toHaveBeenCalled();
    await transport.dispose();
  });

  it('rejects size-drop anomalies and preserves last-known-good inventory', async () => {
    tenantFindFirst.mockResolvedValue({
      id: 'tenant-jeep',
      slug: 'jeep-of-chicago',
    });
    locationFindFirst.mockResolvedValue({
      id: 'loc-jeep',
      inventoryMinRecords: 1,
    });
    importFindFirst.mockResolvedValue({ validCount: 50 });
    parseFeed.mockReturnValue([
      {
        vin: '1C4HJXDG0FW000001',
        year: 2025,
        make: 'Jeep',
        model: 'Wrangler',
      },
    ]);
    jest.spyOn(VehicleNormalizer, 'normalize').mockReturnValue({
      vin: '1C4HJXDG0FW000001',
      year: 2025,
      make: 'Jeep',
      model: 'Wrangler',
    } as never);

    const transport = new FixtureSftpTransport(FIXTURE_ROOT);
    const result = await service.runOneSource(
      service.source('jeep_north/new')!,
      transport,
    );

    expect(result.status).toBe('REJECTED_ANOMALY');
    expect(result.preservedInventory).toBe(true);
    expect(
      result.anomalies?.some((a) => a.startsWith('size_drop_anomaly')),
    ).toBe(true);
    expect(upsertVehicles).not.toHaveBeenCalled();
    expect(updateVehicleLifecycle).not.toHaveBeenCalled();
    expect(importCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'REJECTED_ANOMALY',
        }),
      }),
    );
    await transport.dispose();
  });
});
