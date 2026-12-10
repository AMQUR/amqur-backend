import { Prisma } from '@prisma/client';
import { OpsStateStore } from './ops-state.store';

type Row = { key: string; value: unknown; at: Date };

/** In-memory stand-in for the OpsState table with the same compare-and-set semantics. */
function fakePrisma() {
  const rows = new Map<string, Row>();
  return {
    rows,
    opsState: {
      findUnique: jest.fn(async ({ where }: { where: { key: string } }) => {
        const r = rows.get(where.key);
        return r ? { ...r } : null;
      }),
      create: jest.fn(async ({ data }: { data: Row }) => {
        if (rows.has(data.key))
          throw new Prisma.PrismaClientKnownRequestError('dup', {
            code: 'P2002',
            clientVersion: 'test',
          });
        rows.set(data.key, { key: data.key, value: null, at: data.at });
        return data;
      }),
      upsert: jest.fn(
        async ({ where, create }: { where: { key: string }; create: Row }) => {
          rows.set(where.key, { ...create });
          return create;
        },
      ),
      updateMany: jest.fn(
        async ({
          where,
          data,
        }: {
          where: { key: string; at: Date };
          data: { at: Date };
        }) => {
          const r = rows.get(where.key);
          if (!r || r.at.getTime() !== where.at.getTime()) return { count: 0 };
          r.at = data.at;
          return { count: 1 };
        },
      ),
    },
  };
}

const HOUR = 60 * 60_000;
const T0 = new Date('2026-12-09T12:00:00Z');
const plus = (ms: number) => new Date(T0.getTime() + ms);

describe('OpsStateStore.claim', () => {
  it('lets the first caller in and refuses a second inside the window', async () => {
    const prisma = fakePrisma();
    const store = new OpsStateStore(prisma as never);
    expect(await store.claim('k', HOUR, T0)).toEqual({ previousAt: null });
    expect(await store.claim('k', HOUR, plus(59 * 60_000))).toBe(false);
  });

  it('allows a new claim once the window has passed', async () => {
    const prisma = fakePrisma();
    const store = new OpsStateStore(prisma as never);
    await store.claim('k', HOUR, T0);
    expect(await store.claim('k', HOUR, plus(HOUR))).toEqual({
      previousAt: T0,
    });
  });

  it('refuses after the window when nothing is newer than the last claim', async () => {
    const prisma = fakePrisma();
    const store = new OpsStateStore(prisma as never);
    await store.claim('k', HOUR, T0);
    expect(await store.claim('k', HOUR, plus(2 * HOUR), plus(-1))).toBe(false);
    expect(
      await store.claim('k', HOUR, plus(2 * HOUR), plus(90 * 60_000)),
    ).toEqual({ previousAt: T0 });
  });

  it('gives exactly one winner when two processes race on the same row', async () => {
    const prisma = fakePrisma();
    const a = new OpsStateStore(prisma as never);
    const b = new OpsStateStore(prisma as never);
    await a.claim('k', HOUR, T0);
    const results = await Promise.all([
      a.claim('k', HOUR, plus(HOUR)),
      b.claim('k', HOUR, plus(HOUR + 1)),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('loses a create race without throwing', async () => {
    const prisma = fakePrisma();
    const store = new OpsStateStore(prisma as never);
    prisma.opsState.findUnique.mockResolvedValueOnce(null);
    prisma.rows.set('k', { key: 'k', value: null, at: T0 });
    expect(await store.claim('k', HOUR, T0)).toBe(false);
  });

  it('release hands the slot back so the next tick can retry', async () => {
    const prisma = fakePrisma();
    const store = new OpsStateStore(prisma as never);
    await store.claim('k', HOUR, T0);
    await store.release('k', T0, null);
    expect(await store.claim('k', HOUR, plus(5 * 60_000))).toBeTruthy();
  });
});
