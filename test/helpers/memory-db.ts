/**
 * Tiny in-memory stand-in for the Prisma delegates used by unit tests: enough of `where`,
 * `orderBy`, `take`, `groupBy` and atomic `increment` to exercise service logic — including
 * tenant-isolation filters — without a database. Not a Prisma emulator; unknown operators throw
 * so a test never passes because a filter was silently ignored.
 */
type Row = Record<string, any>;

const OPS = new Set([
  'in',
  'notIn',
  'not',
  'lt',
  'lte',
  'gt',
  'gte',
  'equals',
  'contains',
]);

function cmp(a: any, b: any): number {
  const x = a instanceof Date ? a.getTime() : a;
  const y = b instanceof Date ? b.getTime() : b;
  if (x === y) return 0;
  if (x === null || x === undefined) return -1;
  if (y === null || y === undefined) return 1;
  return x < y ? -1 : 1;
}

function matchField(value: any, cond: any): boolean {
  if (cond === undefined) return true;
  if (
    cond === null ||
    typeof cond !== 'object' ||
    cond instanceof Date ||
    Array.isArray(cond)
  )
    return cmp(value ?? null, cond) === 0;
  for (const [op, arg] of Object.entries(cond)) {
    if (!OPS.has(op)) throw new Error(`memory-db: unsupported operator ${op}`);
    if (arg === undefined) continue;
    const v = value ?? null;
    if (op === 'equals' && cmp(v, arg) !== 0) return false;
    if (op === 'in' && !(arg as any[]).some((a) => cmp(v, a) === 0))
      return false;
    if (op === 'notIn' && (arg as any[]).some((a) => cmp(v, a) === 0))
      return false;
    if (op === 'not' && matchField(v, arg)) return false;
    if (
      op === 'contains' &&
      !(typeof v === 'string' && v.includes(arg as string))
    )
      return false;
    if (['lt', 'lte', 'gt', 'gte'].includes(op)) {
      if (v === null) return false;
      const c = cmp(v, arg);
      if (op === 'lt' && !(c < 0)) return false;
      if (op === 'lte' && !(c <= 0)) return false;
      if (op === 'gt' && !(c > 0)) return false;
      if (op === 'gte' && !(c >= 0)) return false;
    }
  }
  return true;
}

export function matches(row: Row, where: any): boolean {
  if (!where) return true;
  for (const [k, cond] of Object.entries(where)) {
    if (cond === undefined) continue;
    if (k === 'AND') {
      const list = Array.isArray(cond) ? cond : [cond];
      if (!list.every((w) => matches(row, w))) return false;
    } else if (k === 'OR') {
      if (!(cond as any[]).some((w) => matches(row, w))) return false;
    } else if (k === 'NOT') {
      if (matches(row, cond)) return false;
    } else if (!matchField(row[k], cond)) return false;
  }
  return true;
}

function applyData(row: Row, data: Row): void {
  for (const [k, v] of Object.entries(data)) {
    if (v === undefined) continue;
    if (
      v &&
      typeof v === 'object' &&
      !(v instanceof Date) &&
      !Array.isArray(v) &&
      'increment' in v
    )
      row[k] = (row[k] ?? 0) + (v as { increment: number }).increment;
    else row[k] = v;
  }
}

/** Honour a flat `select` so tests see exactly the columns the service asked for. */
function shape(row: Row, select?: Record<string, unknown>): Row {
  if (!select) return { ...row };
  const out: Row = {};
  for (const [k, on] of Object.entries(select))
    if (on === true) out[k] = row[k];
  return out;
}

export class MemoryTable {
  rows: Row[] = [];
  private seq = 0;

  constructor(
    private readonly name: string,
    private readonly defaults: () => Row = () => ({}),
    /** Field names that must be unique when non-null (throws a P2002-shaped error). */
    private readonly uniques: string[][] = [],
  ) {}

  private sorted(rows: Row[], orderBy: any): Row[] {
    if (!orderBy) return rows;
    const keys = (Array.isArray(orderBy) ? orderBy : [orderBy]).flatMap((o) =>
      Object.entries(o),
    ) as Array<[string, 'asc' | 'desc']>;
    return [...rows].sort((a, b) => {
      for (const [k, dir] of keys) {
        const c = cmp(a[k], b[k]);
        if (c) return dir === 'desc' ? -c : c;
      }
      return 0;
    });
  }

  private flatWhere(where: any): any {
    // findUnique({ where: { a_b: { a, b } } }) → { a, b }
    const out: Row = {};
    for (const [k, v] of Object.entries(where ?? {})) {
      if (
        k.includes('_') &&
        v &&
        typeof v === 'object' &&
        !(v instanceof Date) &&
        k.split('_').every((part) => part in (v as Row))
      )
        Object.assign(out, v);
      else out[k] = v;
    }
    return out;
  }

  create = jest.fn(async ({ data, select }: { data: Row; select?: Row }) => {
    const now = new Date();
    const row: Row = {
      id: `${this.name}-${++this.seq}`,
      createdAt: now,
      updatedAt: now,
      ...this.defaults(),
      ...data,
    };
    for (const fields of this.uniques) {
      if (fields.some((f) => row[f] === null || row[f] === undefined)) continue;
      if (this.rows.some((r) => fields.every((f) => cmp(r[f], row[f]) === 0))) {
        const { Prisma } = jest.requireActual('@prisma/client');
        throw new Prisma.PrismaClientKnownRequestError('Unique constraint', {
          code: 'P2002',
          clientVersion: 'test',
        });
      }
    }
    this.rows.push(row);
    return shape(row, select);
  });

  findUnique = jest.fn(
    async ({ where, select }: { where: any; select?: Row }) => {
      const r = this.rows.find((row) => matches(row, this.flatWhere(where)));
      return r ? shape(r, select) : null;
    },
  );

  findFirst = jest.fn(async (args: any = {}) => {
    const r = this.sorted(
      this.rows.filter((row) => matches(row, args.where)),
      args.orderBy,
    )[0];
    return r ? shape(r, args.select) : null;
  });

  findMany = jest.fn(async (args: any = {}) => {
    let rows = this.sorted(
      this.rows.filter((row) => matches(row, args.where)),
      args.orderBy,
    );
    if (args.cursor) {
      const at = rows.findIndex((r) => r.id === args.cursor.id);
      rows = at < 0 ? [] : rows.slice(at + (args.skip ?? 0));
    }
    if (args.take !== undefined) rows = rows.slice(0, args.take);
    return rows.map((r) => shape(r, args.select));
  });

  count = jest.fn(
    async (args: any = {}) =>
      this.rows.filter((row) => matches(row, args.where)).length,
  );

  update = jest.fn(
    async ({
      where,
      data,
      select,
    }: {
      where: any;
      data: Row;
      select?: Row;
    }) => {
      const r = this.rows.find((row) => matches(row, this.flatWhere(where)));
      if (!r) throw new Error(`memory-db: ${this.name} row not found`);
      applyData(r, data);
      r.updatedAt = new Date();
      return shape(r, select);
    },
  );

  updateMany = jest.fn(async ({ where, data }: { where: any; data: Row }) => {
    const hit = this.rows.filter((row) => matches(row, where));
    for (const r of hit) applyData(r, data);
    return { count: hit.length };
  });

  upsert = jest.fn(
    async ({
      where,
      create,
      update,
    }: {
      where: any;
      create: Row;
      update: Row;
    }) => {
      const r = this.rows.find((row) => matches(row, this.flatWhere(where)));
      if (!r) return this.create({ data: create });
      applyData(r, update);
      return { ...r };
    },
  );

  groupBy = jest.fn(async (args: any) => {
    const groups = new Map<string, Row[]>();
    for (const r of this.rows.filter((row) => matches(row, args.where))) {
      const key = JSON.stringify(args.by.map((b: string) => r[b] ?? null));
      groups.set(key, [...(groups.get(key) ?? []), r]);
    }
    return [...groups.values()].map((rows) => {
      const out: Row = {};
      for (const b of args.by) out[b] = rows[0][b] ?? null;
      if (args._count) out._count = { _all: rows.length };
      for (const agg of ['_min', '_max'] as const) {
        if (!args[agg]) continue;
        out[agg] = {};
        for (const f of Object.keys(args[agg])) {
          const vals = rows
            .map((r) => r[f])
            .filter((v) => v !== null && v !== undefined)
            .sort(cmp);
          out[agg][f] = vals.length
            ? agg === '_min'
              ? vals[0]
              : vals[vals.length - 1]
            : null;
        }
      }
      return out;
    });
  });
}
