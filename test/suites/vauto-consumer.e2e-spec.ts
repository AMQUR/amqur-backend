import request from 'supertest';
import { VehicleStatus } from '@prisma/client';
import { GroupInventoryService } from '../../src/group-routing/group-inventory.service';
import type { GroupGrant } from '../../src/group-routing/group-routing.types';
import { InventoryEngine } from '../../src/chat/engines/inventory.engine';
import { SavedVehiclesService } from '../../src/saved-vehicles/saved-vehicles.service';
import { SpotlightsService } from '../../src/spotlights/spotlights.service';
import {
  createE2eApp,
  E2eCtx,
  seedTwoTenants,
  unwrap,
} from '../helpers/e2e-app';

const STOCK = {
  pending: '1TESTWRANGLER0001',
  available: '1TESTWRANGLER0002',
  stale: '1TESTWRANGLER0003',
  otherTenant: '1TESTWRANGLER0004',
};

const route = '/api/ops/inventory/search';
type InventoryPage = {
  total: number;
  nextCursor: string | null;
  items: Array<{
    vin: string;
    status: string;
    price?: number;
    photos: string[];
  }>;
};

describe('vAuto catalog HTTP and customer inventory reads (Postgres)', () => {
  let ctx: E2eCtx;
  let alpha: Awaited<ReturnType<typeof seedTwoTenants>>['alpha'];
  let beta: Awaited<ReturnType<typeof seedTwoTenants>>['beta'];
  let token: string;

  beforeAll(async () => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      AMQUR_VAUTO_MAX_SOURCE_AGE_MINUTES: '60',
      AMQUR_VAUTO_PUBLISH_AVAILABILITY: 'true',
      AMQUR_VAUTO_PUBLISH_PRICES: 'false',
      AMQUR_VAUTO_PUBLISH_PHOTOS: 'false',
    });
    ctx = await createE2eApp();
    ({ alpha, beta } = await seedTwoTenants(ctx.prisma));
    const create = async (
      store: typeof alpha,
      vin: string,
      status: VehicleStatus,
      ageMinutes: number,
    ) => {
      const data = {
        tenantId: store.tenant.id,
        locationId: store.location.id,
        vin,
        stock: `STOCK-${vin.slice(-2)}`,
        year: 2026,
        make: 'Jeep',
        model: 'Wrangler',
        trim: 'Sport',
        condition: 'used',
        status,
        freshnessState: 'FRESH' as const,
        lastSeenAt: new Date(),
        source: 'vauto_sftp:jeep_north/used',
        sourceTimestamp: new Date(Date.now() - ageMinutes * 60_000),
        price: 35_000,
        msrp: 40_000,
        photos: ['https://example.com/unapproved-photo.png'],
      };
      await ctx.prisma.vehicle.upsert({
        where: { tenantId_vin: { tenantId: data.tenantId, vin } },
        create: data,
        update: data,
      });
    };
    await create(alpha, STOCK.pending, 'PENDING_RECONCILIATION', 15);
    await create(alpha, STOCK.available, 'AVAILABLE', 15);
    await create(alpha, STOCK.stale, 'AVAILABLE', 90);
    await create(beta, STOCK.otherTenant, 'AVAILABLE', 15);
    const auth = await request(ctx.app.getHttpServer())
      .post('/api/auth/login')
      .send({
        email: 'admin@pilot-alpha.test',
        password: alpha.password,
      });
    expect(auth.status).toBeLessThan(300);
    const body = unwrap<{ access_token?: string; accessToken?: string }>(
      auth.body,
    );
    token = body.access_token || body.accessToken || '';
    expect(token).toBeTruthy();
  });

  afterAll(async () => {
    await ctx?.app.close();
    jest.restoreAllMocks();
  });

  it('pages and filters the tenant catalog and hides unpublished price and photos', async () => {
    const http = request(ctx.app.getHttpServer());
    const filters = {
      locationId: alpha.location.id,
      model: 'Wrangler',
      trim: 'Sport',
      condition: 'used',
      year: 2026,
      limit: 1,
    };
    const headers = { Authorization: `Bearer ${token}` };
    const first = await http.get(route).set(headers).query(filters).expect(200);
    const page = unwrap<InventoryPage>(first.body);
    expect(page.total).toBe(3);
    expect(page.items).toHaveLength(1);
    expect(page.items[0].price).toBeUndefined();
    expect(page.items[0].photos).toEqual([]);
    expect(page.nextCursor).toBeTruthy();
    const second = await http
      .get(route)
      .set(headers)
      .query({ ...filters, cursor: page.nextCursor! })
      .expect(200);
    expect(unwrap<InventoryPage>(second.body).items[0].vin).not.toBe(
      page.items[0].vin,
    );
    const pending = await http
      .get(route)
      .set(headers)
      .query({ ...filters, status: 'PENDING_RECONCILIATION' })
      .expect(200);
    expect(unwrap<InventoryPage>(pending.body).items).toEqual([
      expect.objectContaining({ vin: STOCK.pending }),
    ]);
    const stock = await http
      .get(route)
      .set(headers)
      .query({ stock: 'STOCK-02' })
      .expect(200);
    expect(unwrap<InventoryPage>(stock.body).items).toEqual([
      expect.objectContaining({ vin: STOCK.available }),
    ]);
    const unapproved = await http
      .get(route)
      .set(headers)
      .query({ ...filters, minPrice: 1 })
      .expect(200);
    expect(unwrap<InventoryPage>(unapproved.body).total).toBe(0);
    const otherVin = await http
      .get(route)
      .set(headers)
      .query({ vin: STOCK.otherTenant })
      .expect(200);
    expect(unwrap<InventoryPage>(otherVin.body).total).toBe(0);
    await http
      .get(route)
      .set(headers)
      .query({ tenantId: beta.tenant.id })
      .expect(403);
    await http.get(route).query(filters).expect(401);
  });

  it('uses the same provider gate for backend group ownership and hides its price', async () => {
    const resolver = ctx.app.get(GroupInventoryService);
    const grant = {
      groupSlug: 'vauto-test',
      members: [
        {
          tenantId: alpha.tenant.id,
          locationIds: [alpha.location.id],
          allLocationsListed: false,
        },
      ],
    } as unknown as GroupGrant;
    const vins = Object.values(STOCK);
    expect(await resolver.owners(grant, { vins })).toEqual([
      expect.objectContaining({ vin: STOCK.available, price: null }),
    ]);
    process.env.AMQUR_VAUTO_PUBLISH_AVAILABILITY = 'false';
    try {
      expect(await resolver.owners(grant, { vins })).toEqual([]);
    } finally {
      process.env.AMQUR_VAUTO_PUBLISH_AVAILABILITY = 'true';
    }
  });

  it('shows only fresh, explicitly available vAuto units to the customer inventory engine', async () => {
    const engine = ctx.app.get(InventoryEngine);
    const rows = await engine.searchVehicles({
      tenantId: alpha.tenant.id,
      locationId: alpha.location.id,
      model: 'Wrangler',
      condition: 'used',
      includeInTransit: false,
    });
    expect(rows).toEqual([
      expect.objectContaining({ vin: STOCK.available, status: 'AVAILABLE' }),
    ]);
    expect(
      await engine.getVehicleByVin(alpha.tenant.id, STOCK.pending),
    ).toBeNull();
    expect(
      await engine.getVehicleByVin(alpha.tenant.id, STOCK.stale),
    ).toBeNull();
    expect(
      await engine.getVehicleByVin(alpha.tenant.id, STOCK.otherTenant),
    ).toBeNull();
  });
  it('listed mode: fresh pending units are listed for their own store only, without price or photos', async () => {
    process.env.AMQUR_VAUTO_PUBLISH_AVAILABILITY = 'false';
    process.env.AMQUR_VAUTO_PUBLISH_LISTED = 'true';
    try {
      const engine = ctx.app.get(InventoryEngine);
      const rows = await engine.searchVehicles({
        tenantId: alpha.tenant.id,
        locationId: alpha.location.id,
        model: 'Wrangler',
      });
      expect(rows.map((r) => r.vin)).toEqual([STOCK.pending]);
      expect(rows[0]).toMatchObject({ status: 'PENDING_RECONCILIATION' });
      expect(rows[0].price).toBeUndefined();
      expect(rows[0].photos).toEqual([]);
      expect(
        await engine.getVehicleByVin(alpha.tenant.id, STOCK.stale),
      ).toBeNull();
      expect(
        await engine.getVehicleByVin(beta.tenant.id, STOCK.pending),
      ).toBeNull();
    } finally {
      process.env.AMQUR_VAUTO_PUBLISH_AVAILABILITY = 'true';
      delete process.env.AMQUR_VAUTO_PUBLISH_LISTED;
    }
  });

  it('applies customer eligibility when saving a vAuto vehicle', async () => {
    const saved = ctx.app.get(SavedVehiclesService);
    const scope = {
      tenantId: alpha.tenant.id,
      locationId: alpha.location.id,
      conversationExternalKey: 'vauto-guard-test',
    };
    for (const vin of [STOCK.pending, STOCK.stale, STOCK.otherTenant]) {
      await expect(saved.save({ ...scope, vin })).resolves.toEqual({
        ok: false,
        error: 'VEHICLE_NOT_FOUND',
      });
    }

    process.env.AMQUR_VAUTO_PUBLISH_AVAILABILITY = 'false';
    try {
      await expect(
        saved.save({ ...scope, vin: STOCK.available }),
      ).resolves.toEqual({
        ok: false,
        error: 'VEHICLE_NOT_FOUND',
      });
      await expect(saved.list(scope)).resolves.toEqual([]);
    } finally {
      process.env.AMQUR_VAUTO_PUBLISH_AVAILABILITY = 'true';
    }
    await expect(
      saved.save({ ...scope, vin: STOCK.available }),
    ).resolves.toMatchObject({ ok: true });
  });

  it('filters vehicle spotlights before creation and on each public read', async () => {
    const spotlights = ctx.app.get(SpotlightsService);
    const tenantId = alpha.tenant.id;
    const locationId = alpha.location.id;
    const now = new Date();
    const fixture = {
      kind: 'VEHICLE' as const,
      title: 'Wrangler spotlight',
      body: 'See our Wrangler.',
      startsAt: new Date(now.getTime() - 60_000).toISOString(),
      endsAt: new Date(now.getTime() + 60_000).toISOString(),
      vehicleVin: STOCK.available,
    };
    const active = () => spotlights.activeForStore(tenantId, locationId, now);
    const create = (vehicleVin: string) =>
      spotlights.create(tenantId, locationId, alpha.admin.id, {
        ...fixture,
        vehicleVin,
      });

    await expect(create(STOCK.pending)).rejects.toThrow(
      'VIN is not in this store',
    );
    await expect(create(STOCK.stale)).rejects.toThrow(
      'VIN is not in this store',
    );
    const approved = await ctx.prisma.spotlight.create({
      data: {
        ...fixture,
        tenantId,
        locationId,
        status: 'APPROVED',
        startsAt: new Date(fixture.startsAt),
        endsAt: new Date(fixture.endsAt),
      },
    });
    await expect(active()).resolves.toEqual([
      expect.objectContaining({ id: approved.id }),
    ]);

    process.env.AMQUR_VAUTO_PUBLISH_AVAILABILITY = 'false';
    try {
      await expect(create(STOCK.available)).rejects.toThrow(
        'VIN is not in this store',
      );
      await expect(active()).resolves.toEqual([]);
    } finally {
      process.env.AMQUR_VAUTO_PUBLISH_AVAILABILITY = 'true';
    }
  });
});
