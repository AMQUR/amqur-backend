import { InventoryEngine } from './inventory.engine';
import { PrismaService } from '../../prisma/prisma.service';

describe('InventoryEngine.countVehicles', () => {
  const findMany = jest.fn().mockResolvedValue([]);
  const count = jest.fn().mockResolvedValue(28);
  const engine = new InventoryEngine({
    vehicle: { findMany, count },
  } as unknown as PrismaService);

  it('counts with exactly the same filter the search uses', async () => {
    const c = {
      tenantId: 't1',
      make: 'Jeep',
      model: 'Wrangler',
      condition: 'used' as const,
      bodyType: 'SUV',
    };
    await engine.searchVehicles({ ...c, limit: 24 });
    await expect(engine.countVehicles(c)).resolves.toBe(28);
    expect(count.mock.calls[0][0].where).toEqual(
      findMany.mock.calls[0][0].where,
    );
  });

  it('returns null when a post-query feature filter applies', async () => {
    count.mockClear();
    await expect(
      engine.countVehicles({ tenantId: 't1', features: ['sunroof'] }),
    ).resolves.toBeNull();
    expect(count).not.toHaveBeenCalled();
  });
});

describe('InventoryEngine.conditionCounts', () => {
  it('splits the full match set into new and used (certified counts as used)', async () => {
    const count = jest.fn().mockResolvedValue(0);
    const groupBy = jest.fn().mockResolvedValue([
      { condition: 'new', _count: { _all: 2 } },
      { condition: 'Used', _count: { _all: 2 } },
      { condition: 'certified', _count: { _all: 1 } },
      { condition: null, _count: { _all: 1 } },
    ]);
    const engine = new InventoryEngine({
      vehicle: { count, groupBy },
    } as unknown as PrismaService);
    const c = { tenantId: 't1', model: 'Gladiator', condition: 'new' as const };
    await expect(engine.conditionCounts(c)).resolves.toEqual({
      new: 2,
      used: 3,
      other: 1,
    });
    // Same filter as the count, minus the condition itself.
    await engine.countVehicles({ ...c, condition: undefined });
    expect(groupBy.mock.calls[0][0].where).toEqual(
      count.mock.calls[0][0].where,
    );
    expect(groupBy.mock.calls[0][0].by).toEqual(['condition']);
  });

  it('returns null when a post-query feature filter applies', async () => {
    const groupBy = jest.fn();
    const engine = new InventoryEngine({
      vehicle: { groupBy },
    } as unknown as PrismaService);
    await expect(
      engine.conditionCounts({ tenantId: 't1', features: ['sunroof'] }),
    ).resolves.toBeNull();
    expect(groupBy).not.toHaveBeenCalled();
  });
});
