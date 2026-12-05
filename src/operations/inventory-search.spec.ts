import { ArgumentMetadata, ValidationPipe } from '@nestjs/common';
import { OperationsController } from './operations.controller';

const queryMeta: ArgumentMetadata = {
  type: 'query',
  metatype: Reflect.getMetadata(
    'design:paramtypes',
    OperationsController.prototype,
    'searchInventory',
  )[1],
};
const pipe = new ValidationPipe({
  whitelist: true,
  forbidNonWhitelisted: true,
  transform: true,
});

const scopedUser = {
  sub: 'staff',
  tenantId: 'store',
  locationId: 'main',
  role: 'STAFF',
};

describe('Staff inventory search', () => {
  const searchInventory = jest.fn();
  const controller = Object.create(
    OperationsController.prototype,
  ) as OperationsController;
  Object.assign(controller, { ops: { searchInventory } });

  beforeEach(() => searchInventory.mockReset());

  it('accepts bounded filters and retains the staff scope', async () => {
    const query = await pipe.transform(
      {
        condition: 'used',
        year: '2025',
        limit: '20',
        status: 'PENDING_RECONCILIATION',
        trim: 'Sport',
        minPrice: '5000',
        maxPrice: '46000',
      },
      queryMeta,
    );
    controller.searchInventory(scopedUser, query);
    expect(searchInventory).toHaveBeenCalledWith(
      { tenantId: 'store', locationId: 'main' },
      {
        condition: 'used',
        year: 2025,
        limit: 20,
        status: 'PENDING_RECONCILIATION',
        trim: 'Sport',
        minPrice: 5000,
        maxPrice: 46000,
      },
    );
  });

  it.each([
    { limit: '1000' },
    { limit: ['1', '2'] },
    { year: '2026.5' },
    { cursor: '../other-store' },
    { model: ['Wrangler', 'Cherokee'] },
    { vin: 'short' },
    { minPrice: '' },
    { madeUp: 'anything' },
  ])('rejects malformed query parameters %j', async (input) => {
    await expect(pipe.transform(input, queryMeta)).rejects.toThrow(
      'Bad Request',
    );
    expect(searchInventory).not.toHaveBeenCalled();
  });

  it('rejects an inverted price range', () => {
    expect(() =>
      controller.searchInventory(scopedUser, { minPrice: 100, maxPrice: 99 }),
    ).toThrow('minPrice must not exceed maxPrice');
  });

  it('blocks other tenants and rooftops before querying', () => {
    expect(() =>
      controller.searchInventory(scopedUser, { tenantId: 'other' }),
    ).toThrow('Cross-tenant access denied');
    expect(() =>
      controller.searchInventory(scopedUser, { locationId: 'other' }),
    ).toThrow('Location access denied');
    expect(searchInventory).not.toHaveBeenCalled();
  });
});
