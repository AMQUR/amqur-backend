import type { PrismaService } from '../prisma/prisma.service';
import { feedStatusForStore } from './inventory-feeds';

describe('feedStatusForStore', () => {
  const prior = process.env.AMQUR_VAUTO_MAX_SOURCE_AGE_MINUTES;
  const exported = new Date('2026-12-05T17:00:00Z');
  const started = new Date('2026-12-05T17:45:00Z');
  const completed = new Date('2026-12-05T17:45:05Z');
  const now = new Date('2026-12-05T19:00:00Z');

  afterEach(() => {
    if (prior === undefined)
      delete process.env.AMQUR_VAUTO_MAX_SOURCE_AGE_MINUTES;
    else process.env.AMQUR_VAUTO_MAX_SOURCE_AGE_MINUTES = prior;
  });

  function setup() {
    const lastRun = jest.fn(async ({ where }) => {
      if (where.status === 'SUCCEEDED')
        return { startedAt: started, completedAt: completed };
      if (where.sourceModifiedAt) return { sourceModifiedAt: exported };
      if (where.downloadedAt) return { downloadedAt: started };
      if (where.validatedAt) {
        return {
          validatedAt: started,
          recordCount: 9,
          validCount: 8,
          rejectedCount: 1,
        };
      }
      return where.feedSourceKey === 'jeep_north/new'
        ? { status: 'FAILED', startedAt: now, errorMessage: 'sftp_auth_failed' }
        : { status: 'SUCCEEDED', startedAt: now, sourceModifiedAt: exported };
    });
    const prisma = {
      location: {
        findFirst: jest.fn(async () => ({
          slug: 'main',
          tenant: { slug: 'jeep-of-chicago' },
        })),
      },
      inventoryImportRun: { findFirst: lastRun },
      vehicle: {
        count: jest.fn(async () => 0),
        groupBy: jest.fn(async () => [
          { status: 'AVAILABLE', _count: { _all: 2 } },
          { status: 'PENDING_RECONCILIATION', _count: { _all: 6 } },
        ]),
      },
    };
    return { prisma: prisma as unknown as PrismaService, lastRun };
  }

  it('uses scoped worker receipts, excludes checksum replays from the latest import, and distinguishes recorded inventory from availability', async () => {
    delete process.env.AMQUR_VAUTO_MAX_SOURCE_AGE_MINUTES;
    const { prisma, lastRun } = setup();
    const result = await feedStatusForStore(prisma, 'tenant', 'location', now);
    expect(result.feeds).toHaveLength(2);
    expect(result.feeds[0]).toMatchObject({
      feedSourceKey: 'jeep_north/new',
      freshness: 'unknown',
      connected: false,
      state: 'FAILING',
      lastError: 'sftp_auth_failed',
      latestExportAt: exported,
      lastDownloadAt: started,
      lastValidationAt: started,
      lastSuccessAt: completed,
      importDurationMs: 5_000,
      rowCount: 9,
      validRowCount: 8,
      invalidRowCount: 1,
      currentInventoryCount: 8,
      vehiclesAvailable: 2,
    });
    expect(result.feeds[1]).toMatchObject({
      feedSourceKey: 'jeep_north/used',
      connected: true,
    });
    expect(
      lastRun.mock.calls.every(
        ([query]) =>
          query.where.tenantId === 'tenant' &&
          query.where.locationId === 'location',
      ),
    ).toBe(true);
    expect(lastRun).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: [
            { errorMessage: null },
            { errorMessage: { not: 'duplicate_checksum_skipped' } },
          ],
        }),
      }),
    );
  });

  it('only evaluates age against an explicit source age policy', async () => {
    process.env.AMQUR_VAUTO_MAX_SOURCE_AGE_MINUTES = '90';
    const { prisma } = setup();
    const result = await feedStatusForStore(prisma, 'tenant', 'location', now);
    expect(result.feeds[1]).toMatchObject({
      freshness: 'stale',
      state: 'STALE',
    });
  });
});
