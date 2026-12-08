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
