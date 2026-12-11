/**
 * Minimal in-memory stand-in for PrismaService, for unit tests of the client-config module.
 * Supports the query shapes this module (and the services it wraps) actually use: equality,
 * in / not / lt, AND / OR, compound-unique `where`, a few relation filters and selects,
 * `{ increment }`, and $transaction with rollback on throw (needed for onboarding dry runs).
 */
type Row = Record<string, any>;

const RELATIONS: Record<
  string,
  Record<string, { model: string; many: boolean; fk: string }>
> = {
  dealerGroup: {
    tenants: { model: 'tenant', many: true, fk: 'dealerGroupId' },
    groupSiteTenant: { model: 'tenant', many: false, fk: 'groupSiteTenantId' },
  },
  tenant: { locations: { model: 'location', many: true, fk: 'tenantId' } },
  user: { tenant: { model: 'tenant', many: false, fk: 'tenantId' } },
};

const DEFAULTS: Record<string, Row> = {
  tenant: {
    configVersion: 1,
    dealerGroupId: null,
    allowedOrigins: null,
    featureFlags: null,
    publicConfig: null,
  },
  location: {
    featureFlags: null,
    departmentHours: null,
    storeHoursVerifiedAt: null,
    escalationRecipients: null,
    inventoryFeedUrl: null,
    publicConfig: null,
  },
  dealerGroup: { groupSiteTenantId: null },
  user: { isActive: true, mfaEnabled: false, locationId: null },
  clientProfile: { status: 'ACTIVE', notes: null },
  dealershipProfile: {
    locationId: null,
    brands: [],
    aliases: [],
    links: {},
    sortOrder: 0,
    verified: false,
  },
  websiteOrigin: { enabled: true, note: null },
  inventoryFeedAssignment: { provider: 'VAUTO_SFTP', enabled: true },
  departmentConfig: { phone: null, enabled: true, verified: false },
  handoffRecipient: {
    department: 'ALL',
    channel: 'EMAIL',
    label: null,
    enabled: true,
    verified: false,
    verifiedAt: null,
    verifiedById: null,
    verificationEvidence: null,
  },
  leadDeliveryRoute: {
    channel: 'ADF_EMAIL',
    enabled: true,
    verified: false,
    productionEnabled: false,
    appointmentUpdates: 'NONE',
    format: 'XML_BODY',
  },
  integrationConnection: { enabled: false, liveReady: false, config: {} },
};

const OPS = ['in', 'not', 'lt', 'lte', 'gt', 'gte', 'equals', 'notIn'];
const isPlain = (v: unknown): v is Row =>
  !!v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date);

export class FakePrisma {
  tables: Record<string, Row[]> = {};
  private seq = 0;
  [model: string]: any;

  constructor() {
    return new Proxy(this, {
      get: (target, prop: string) => {
        if (prop in target || typeof prop !== 'string') return target[prop];
        if (prop === 'then') return undefined;
        return target.delegate(prop);
      },
    });
  }

  rows(model: string): Row[] {
    return (this.tables[model] ??= []);
  }

  async $transaction(arg: any): Promise<any> {
    if (Array.isArray(arg)) return Promise.all(arg);
    const snapshot = structuredClone(this.tables);
    try {
      return await arg(this);
    } catch (e) {
      this.tables = snapshot;
      throw e;
    }
  }

  private matches(model: string, row: Row, where: Row | undefined): boolean {
    if (!where) return true;
    return Object.entries(where).every(([k, v]) => {
      if (v === undefined) return true;
      if (k === 'AND')
        return (Array.isArray(v) ? v : [v]).every((w) =>
          this.matches(model, row, w),
        );
      if (k === 'OR')
        return (v as Row[]).some((w) => this.matches(model, row, w));
      if (k === 'NOT') return !this.matches(model, row, v);
      const rel = RELATIONS[model]?.[k];
      if (rel && isPlain(v)) {
        const other = this.rows(rel.model).find((o) => o.id === row[rel.fk]);
        return !!other && this.matches(rel.model, other, v);
      }
      if (isPlain(v)) {
        if (Object.keys(v).some((o) => OPS.includes(o))) {
          const x = row[k];
          if ('equals' in v && x !== v.equals) return false;
          if ('in' in v && !(v.in as unknown[]).includes(x)) return false;
          if ('notIn' in v && (v.notIn as unknown[]).includes(x)) return false;
          if ('not' in v && (v.not === null ? x == null : x === v.not))
            return false;
          if ('lt' in v && !(x < v.lt)) return false;
          if ('lte' in v && !(x <= v.lte)) return false;
          if ('gt' in v && !(x > v.gt)) return false;
          if ('gte' in v && !(x >= v.gte)) return false;
          return true;
        }
        // compound unique: { tenantId_origin: { tenantId, origin } }
        return this.matches(model, row, v);
      }
      if (v === null) return row[k] == null;
      return row[k] === v;
    });
  }

  private shape(model: string, row: Row | null, args: Row = {}): any {
    if (!row) return null;
    const pick = args.select ?? null;
    const out: Row = {};
    if (pick) {
      for (const [k, v] of Object.entries(pick)) {
        if (!v) continue;
        const rel = RELATIONS[model]?.[k];
        if (rel) out[k] = this.related(row, rel, isPlain(v) ? v : {});
        else out[k] = row[k] ?? null;
      }
    } else Object.assign(out, row);
    for (const [k, v] of Object.entries(args.include ?? {})) {
      const rel = RELATIONS[model]?.[k];
      if (rel && v) out[k] = this.related(row, rel, isPlain(v) ? v : {});
    }
    return structuredClone(out);
  }

  private related(
    row: Row,
    rel: { model: string; many: boolean; fk: string },
    args: Row,
  ) {
    if (rel.many) {
      const list = this.sorted(
        this.rows(rel.model).filter(
          (o) => o[rel.fk] === row.id && this.matches(rel.model, o, args.where),
        ),
        args.orderBy,
      );
      return list.map((o) => this.shape(rel.model, o, args));
    }
    const one = this.rows(rel.model).find((o) => o.id === row[rel.fk]) ?? null;
    return this.shape(rel.model, one, args);
  }

  private sorted(list: Row[], orderBy: any): Row[] {
    const specs: Row[] = orderBy
      ? Array.isArray(orderBy)
        ? orderBy
        : [orderBy]
      : [];
    if (!specs.length) return [...list];
    return [...list].sort((a, b) => {
      for (const s of specs) {
        const [k, dir] = Object.entries(s)[0];
        const [x, y] = [a[k], b[k]];
        if (x === y) continue;
        const c = x == null ? -1 : y == null ? 1 : x < y ? -1 : 1;
        return dir === 'desc' ? -c : c;
      }
      return (a.__n as number) - (b.__n as number);
    });
  }

  private apply(row: Row, data: Row) {
    for (const [k, v] of Object.entries(data)) {
      if (v === undefined) continue;
      if (isPlain(v) && 'increment' in v && Object.keys(v).length === 1)
        row[k] = (row[k] ?? 0) + v.increment;
      else row[k] = structuredClone(v);
    }
    row.updatedAt = new Date();
  }

  private delegate(model: string) {
    const find = (args: Row = {}) =>
      this.sorted(
        this.rows(model).filter((r) => this.matches(model, r, args.where)),
        args.orderBy,
      );
    const create = (args: Row) => {
      const n = ++this.seq;
      const row: Row = {
        id: `${model}_${n}`,
        ...structuredClone(DEFAULTS[model] ?? {}),
        createdAt: new Date(Date.UTC(2026, 0, 1) + n * 1000),
        updatedAt: new Date(Date.UTC(2026, 0, 1) + n * 1000),
        __n: n,
      };
      for (const [k, v] of Object.entries(args.data as Row))
        if (v !== undefined) row[k] = structuredClone(v);
      this.rows(model).push(row);
      return row;
    };
    const d = {
      findMany: async (args: Row = {}) => {
        const list = find(args);
        return (args.take ? list.slice(0, args.take) : list).map((r) =>
          this.shape(model, r, args),
        );
      },
      findFirst: async (args: Row = {}) =>
        this.shape(model, find(args)[0] ?? null, args),
      findUnique: async (args: Row = {}) =>
        this.shape(model, find(args)[0] ?? null, args),
      findFirstOrThrow: async (args: Row = {}) => {
        const r = find(args)[0];
        if (!r) throw new Error(`${model} not found`);
        return this.shape(model, r, args);
      },
      findUniqueOrThrow: async (args: Row = {}) => d.findFirstOrThrow(args),
      count: async (args: Row = {}) => find(args).length,
      create: async (args: Row) => this.shape(model, create(args), args),
      update: async (args: Row) => {
        const r = find(args)[0];
        if (!r) throw new Error(`${model} not found`);
        this.apply(r, args.data);
        return this.shape(model, r, args);
      },
      updateMany: async (args: Row) => {
        const list = find(args);
        list.forEach((r) => this.apply(r, args.data));
        return { count: list.length };
      },
      upsert: async (args: Row) => {
        const r = find(args)[0];
        if (r) {
          this.apply(r, args.update);
          return this.shape(model, r, args);
        }
        return this.shape(model, create({ data: args.create }), args);
      },
      delete: async (args: Row) => {
        const r = find(args)[0];
        if (!r) throw new Error(`${model} not found`);
        this.tables[model] = this.rows(model).filter((x) => x !== r);
        return this.shape(model, r, args);
      },
      deleteMany: async (args: Row = {}) => {
        const list = find(args);
        this.tables[model] = this.rows(model).filter((x) => !list.includes(x));
        return { count: list.length };
      },
    };
    return d;
  }
}
