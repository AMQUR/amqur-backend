import { ChatOrchestrator } from './chat.orchestrator';
import { emptyJourney } from './memory/journey.store';
import type { InventoryVehicle } from './types/vehicle.types';

/**
 * Tool-lane handlers on a listed vAuto unit (status PENDING_RECONCILIATION — the only status
 * the production feed carries). The unit is workable (select, test-drive request, purchase
 * request) and is described as LISTED as of the export time, never as available or in stock.
 */
const VIN = '1C6JJTBG0RL000001';
const listed: InventoryVehicle = {
  vin: VIN,
  stock: 'T1001',
  year: 2026,
  make: 'Jeep',
  model: 'Gladiator',
  trim: 'Sport',
  condition: 'new',
  status: 'PENDING_RECONCILIATION',
  source: 'vauto_sftp:store-a',
  freshnessState: 'FRESH',
  lastSeenAt: '2026-12-09T15:30:00.000Z',
  locationId: 'loc-a',
};

type AnyFn = (...a: unknown[]) => unknown;
/** Any method not given returns a resolved undefined, so unrelated collaborators stay inert. */
function loose<T extends object>(over: Record<string, unknown> = {}): T {
  const cache = new Map<string | symbol, unknown>();
  return new Proxy(over, {
    get(target, prop) {
      if (prop in target) return target[prop as string];
      if (prop === 'then') return undefined;
      if (!cache.has(prop))
        cache.set(
          prop,
          jest.fn(async () => undefined),
        );
      return cache.get(prop);
    },
  }) as T;
}

function harness(
  vehicle: InventoryVehicle | null,
  lang: 'en' | 'es',
  over: {
    deps?: Record<number, unknown>;
    prisma?: Record<string, unknown>;
  } = {},
) {
  const inventory = loose<Record<string, jest.Mock>>({
    getVehicleByVin: jest.fn(async () => vehicle),
    getVehicleByStock: jest.fn(async () => vehicle),
    getVehiclesByVin: jest.fn(async () => (vehicle ? [vehicle] : [])),
    alternatives: jest.fn(async () => []),
    searchVehicles: jest.fn(async () => []),
    countVehicles: jest.fn(async () => 0),
    conditionCounts: jest.fn(async () => null),
  });
  const capabilities = loose({
    check: jest.fn(async () => ({ allowed: true })),
    flags: jest.fn(async () => ({})),
  });
  const escalations = loose({
    create: jest.fn(async () => ({
      escalation: { id: 'esc-1' },
      notified: false,
      deduped: false,
    })),
  });
  const evidenceSvc = loose({ forVehicle: jest.fn(async () => []) });
  const analytics = loose({ trackEvent: jest.fn(async () => undefined) });
  const metrics = loose({ increment: jest.fn() });
  const prisma = loose({
    conversation: { findFirst: jest.fn(async () => null) },
    ...over.prisma,
  });
  const deps: unknown[] = Array.from({ length: 31 }, () => loose());
  deps[0] = prisma;
  deps[2] = inventory;
  deps[11] = escalations;
  deps[13] = capabilities;
  deps[19] = evidenceSvc;
  deps[20] = analytics;
  deps[21] = metrics;
  for (const [i, d] of Object.entries(over.deps ?? {})) deps[Number(i)] = d;
  const Ctor = ChatOrchestrator as unknown as new (
    ...a: unknown[]
  ) => Record<string, AnyFn>;
  const orch = new Ctor(...deps);
  const st = emptyJourney();
  const t = {
    teamReachable: true,
    s: { externalKey: 'visitor-1', conversationId: 'conv-1' },
    st,
    tenantId: 'tenant-a',
    locationId: 'loc-a',
    lang,
    u: {
      intents: [],
      primary: 'UNKNOWN',
      entities: { vin: VIN } as Record<string, unknown>,
      sentiment: 'neutral',
      isQuestion: false,
    },
    message: '',
    answers: [] as string[],
    narration: [] as string[],
    questions: [] as Array<{ key: string; text: string }>,
    cards: [],
    vehicles: undefined as InventoryVehicle[] | undefined,
    inventoryCounts: undefined as unknown,
    evidence: [],
    sources: new Set<string>(),
    facts: [] as string[],
    toolCount: 0,
    languageModel: 'none',
    modelInterpreted: false,
    urgent: false,
    quickReplies: [],
    isCorrection: false,
    capCache: new Map(),
    handled: new Set<string>(),
    conversationExtra: {},
    rooftopInfo: { name: 'Store A', timezone: 'America/Chicago' },
  };
  const said = () =>
    [...t.answers, ...t.narration, ...t.questions.map((q) => q.text)].join(' ');
  return { orch, t, st, said, inventory };
}

const STOCK_WORDS =
  /\bavailable\b|\bin stock\b|\bdisponibles?\b|\ben existencia\b|\ben stock\b/i;

describe.each(['en', 'es'] as const)(
  'listed vAuto unit in the tool lane (%s)',
  (lang) => {
    const saved = { ...process.env };
    beforeEach(() => {
      process.env.AMQUR_VAUTO_PUBLISH_LISTED = 'true';
      process.env.AMQUR_VAUTO_MAX_SOURCE_AGE_MINUTES = '1500';
      delete process.env.AMQUR_VAUTO_PUBLISH_AVAILABILITY;
      delete process.env.AMQUR_VAUTO_PUBLISH_PRICES;
    });
    afterEach(() => {
      process.env = { ...saved };
    });

    it('select: the unit is selected and shown, not reported as gone', async () => {
      const { orch, t, st, said } = harness(listed, lang);
      await orch.handleSelect(t);
      expect(st.selectedVin).toBe(VIN);
      expect(st.selectedStatus).toBe('PENDING_RECONCILIATION');
      expect(t.vehicles?.map((v) => v.vin)).toEqual([VIN]);
      expect(said()).not.toMatch(/no longer|ya no aparece/i);
      expect(said()).not.toMatch(STOCK_WORDS);
      expect(said()).toMatch(/Gladiator/);
    });

    it('select: a unit that left the fresh export is still reported as gone', async () => {
      const { orch, t, said } = harness(
        { ...listed, freshnessState: 'STALE' },
        lang,
      );
      await orch.handleSelect(t);
      expect(said()).toMatch(/no longer|ya no aparece/i);
    });

    it('test drive: a request can start; nothing says the unit is unavailable', async () => {
      const { orch, t, st, said } = harness(listed, lang);
      st.selectedVin = VIN;
      st.selectedLabel = '2026 Jeep Gladiator Sport';
      await orch.handleAppointment(t, 'TEST_DRIVE');
      expect(said()).not.toMatch(
        /isn’t showing as available|ya no aparece disponible/i,
      );
      expect(said()).not.toMatch(STOCK_WORDS);
      // Says what "listed" means, then goes on to collect the visit details.
      expect(said()).toMatch(
        /listed in Store A's current inventory as of|en el inventario actual de Store A al/,
      );
      expect(t.questions.length).toBeGreaterThan(0);
      expect(st.selectedStatus).toBe('PENDING_RECONCILIATION');
    });

    it('payment: no price is published, so no estimate — and no availability claim', async () => {
      const { orch, t, st, said } = harness(listed, lang);
      st.selectedVin = VIN;
      await orch.handlePayment(t);
      expect(said()).toMatch(
        /hasn’t published a price|no ha publicado un precio/i,
      );
      expect(said()).not.toMatch(STOCK_WORDS);
      expect(said()).not.toMatch(/\$\s?\d/);
      expect(t.vehicles).toBeUndefined();
    });

    it('availability question: listed in the store’s inventory as of the export, confirm with the store', async () => {
      const { orch, t, st, said } = harness(listed, lang);
      st.selectedVin = VIN;
      t.message =
        lang === 'es' ? '¿sigue disponible?' : 'is it still available?';
      await orch.handleVehicleQuestion(t);
      expect(said()).toMatch(
        lang === 'es'
          ? /Aparece en el inventario actual de Store A al .+ — confirme con la agencia\./
          : /It's listed in Store A's current inventory as of Dec 9, 9:30 AM CST — please confirm with the store\./,
      );
      expect(said()).not.toMatch(/showing as available|Aparece disponible/i);
    });

    it('a follow-up about the selected listed unit (no cards) gets stock words rewritten', () => {
      const { orch, t, st } = harness(listed, lang);
      st.selectedVin = VIN;
      st.selectedStatus = 'PENDING_RECONCILIATION';
      const out = orch.applyListedWording(
        t,
        lang === 'es'
          ? 'Sí, el Gladiator está disponible.'
          : 'Yes, the Gladiator is available.',
      ) as string;
      expect(out).not.toMatch(STOCK_WORDS);
      expect(out).toMatch(
        /The store confirms availability\.|La agencia confirma la disponibilidad\./,
      );
      // Unrelated replies in the same conversation are left alone.
      const hours = lang === 'es' ? 'Abrimos a las 9.' : 'We open at 9.';
      expect(orch.applyListedWording(t, hours)).toBe(hours);
    });

    it('conversation lane: finishConversation rewrites stock words on listed cards', async () => {
      const { orch, t } = harness(listed, lang);
      t.vehicles = [listed];
      const res = (await orch.finishConversation(
        t,
        lang === 'es'
          ? 'Hay 1 Gladiator disponible hoy.'
          : 'We have 1 Gladiator available today.',
        'test-model',
        Date.now(),
      )) as { reply: string };
      expect(res.reply).not.toMatch(STOCK_WORDS);
      expect(res.reply).toMatch(
        /listed in current inventory|en el inventario actual/,
      );
    });

    it('purchase: starts the request with listed wording, never "in stock"', async () => {
      const { orch, t, st, said } = harness(listed, lang);
      st.selectedVin = VIN;
      await orch.handlePurchase(t);
      expect(said()).not.toMatch(/isn’t showing as available|ya no aparece/i);
      expect(said()).not.toMatch(STOCK_WORDS);
    });
  },
);

const unit = (i: number, condition: string): InventoryVehicle => ({
  vin: `1C6JJTBG0RL${String(100000 + i)}`,
  year: 2026,
  make: 'Jeep',
  model: 'Gladiator',
  condition,
  status: 'PENDING_RECONCILIATION',
  source: 'vauto_sftp:store-a',
  freshnessState: 'FRESH',
  lastSeenAt: '2026-12-09T15:30:00.000Z',
});

describe.each(['en', 'es'] as const)('inventory counts (%s)', (lang) => {
  const saved = { ...process.env };
  beforeEach(() => {
    process.env.AMQUR_VAUTO_PUBLISH_LISTED = 'true';
    process.env.AMQUR_VAUTO_MAX_SOURCE_AGE_MINUTES = '1500';
    delete process.env.AMQUR_VAUTO_PUBLISH_AVAILABILITY;
  });
  afterEach(() => {
    process.env = { ...saved };
  });

  type Tool = { run: (i: Record<string, unknown>) => Promise<string> };
  const search = async (
    h: ReturnType<typeof harness>,
    input: Record<string, unknown>,
  ) => {
    const tool = (await h.orch.inventorySearchTool(h.t)) as Tool;
    return JSON.parse(await tool.run(input)) as Record<string, unknown>;
  };
  const gladiators = (h: ReturnType<typeof harness>) => {
    h.inventory.searchVehicles.mockResolvedValue([
      unit(1, 'new'),
      unit(2, 'new'),
    ]);
    h.inventory.conditionCounts.mockResolvedValue({
      new: 2,
      used: 3,
      other: 0,
    });
  };

  it('search_inventory: a condition filter the customer did not ask for is reported with the other units, and not remembered', async () => {
    const h = harness(listed, lang);
    gladiators(h);
    const out = await search(h, { model: 'Gladiator', condition: 'new' });
    expect(out.totalMatches).toBe(2);
    expect(out.countsByCondition).toEqual({ new: 2, used: 0 });
    expect(out.otherConditionCount).toBe(3);
    expect(h.st.criteria.model).toBe('Gladiator');
    expect(h.st.criteria.condition).toBeUndefined();
    expect(h.t.inventoryCounts).toEqual([
      { label: 'Gladiator', total: 5, counts: { new: 2, used: 3, other: 0 } },
    ]);
  });

  it('search_inventory: a condition the customer stated is kept, and stays sticky', async () => {
    const h = harness(listed, lang);
    gladiators(h);
    h.t.u.entities = { vehicle: { model: 'Gladiator', condition: 'new' } };
    await search(h, { model: 'Gladiator', condition: 'new' });
    expect(h.st.criteria.condition).toBe('new');
    expect(h.t.inventoryCounts).toEqual([
      { label: 'Gladiator', total: 2, counts: { new: 2, used: 0, other: 0 } },
    ]);
    // Next turn: nothing restated, the model repeats the filter — the preference holds.
    h.t.u.entities = {};
    await search(h, { model: 'Gladiator', condition: 'new' });
    expect(h.st.criteria.condition).toBe('new');
  });

  it('search_inventory: no condition filter returns the split; zero matches record nothing', async () => {
    const h = harness(listed, lang);
    gladiators(h);
    h.inventory.searchVehicles.mockResolvedValue([
      unit(1, 'new'),
      unit(2, 'new'),
      unit(3, 'used'),
      unit(4, 'used'),
      unit(5, 'certified'),
    ]);
    const out = await search(h, { model: 'Gladiator' });
    expect(out.totalMatches).toBe(5);
    expect(out.countsByCondition).toEqual({ new: 2, used: 3 });
    expect(out.otherConditionCount).toBeUndefined();

    const none = harness(listed, lang);
    none.inventory.searchVehicles.mockResolvedValue([]);
    await search(none, { model: 'Gladiator' });
    expect(none.t.inventoryCounts ?? []).toEqual([]);
  });

  it('conversation lane: the true counts are appended when the reply leaves them out, once', async () => {
    const h = harness(listed, lang);
    h.t.inventoryCounts = [
      { label: 'Gladiator', total: 5, counts: { new: 2, used: 3, other: 0 } },
    ];
    const vague =
      lang === 'es'
        ? 'Hay varios Gladiator en el inventario actual.'
        : 'We have 2 new Gladiators listed in our current inventory.';
    const res = (await h.orch.finishConversation(
      h.t,
      vague,
      'test-model',
      Date.now(),
    )) as { reply: string };
    expect(res.reply).toBe(
      `${vague}\n\n${
        lang === 'es'
          ? 'En el inventario actual: 5 Gladiator — 2 nuevos, 3 usados.'
          : 'Listed now: 5 Gladiator — 2 new, 3 used.'
      }`,
    );
    const exact =
      lang === 'es'
        ? 'Hay 5 Gladiator en el inventario actual: 2 nuevos y 3 usados.'
        : 'There are 5 Gladiators listed: 2 new and 3 used.';
    const same = (await h.orch.finishConversation(
      h.t,
      exact,
      'test-model',
      Date.now(),
    )) as { reply: string };
    expect(same.reply).toBe(exact);
  });

  it('tool lane: the search sentence gives the true total and names the model', async () => {
    const h = harness(listed, lang);
    const many = Array.from({ length: 24 }, (_, i) => ({
      ...unit(i, 'new'),
      model: 'Wrangler',
    }));
    h.inventory.searchVehicles.mockResolvedValue(many);
    h.inventory.countVehicles.mockResolvedValue(28);
    h.inventory.conditionCounts.mockResolvedValue({
      new: 20,
      used: 8,
      other: 0,
    });
    h.t.u.entities = { vehicle: { model: 'Wrangler' } };
    await h.orch.handleSearch(h.t);
    expect(h.t.vehicles).toHaveLength(6);
    const text = h.said();
    expect(text).toMatch(/\b28 Wranglers?\b/);
    expect(text).toMatch(
      lang === 'es' ? /20 nuevos, 8 usados/ : /20 new, 8 used/,
    );
    expect(text).not.toMatch(/\b6 (?:opciones|Wranglers)\b/);
  });
});

describe('lead hand-off wording follows the real delivery outcome', () => {
  // Constructor positions of the collaborators syncLead talks to.
  const LEADS = 12;
  const CRM_SYNC = 23;
  function leadTurn(
    lang: 'en' | 'es',
    outcome: { queued: boolean; routes: string[] } | undefined,
    tenant: { name: string; slug: string },
  ) {
    const onLeadChanged = jest.fn(async () => outcome);
    const h = harness(null, lang, {
      deps: {
        [LEADS]: loose({
          upsertJourneyLead: jest.fn(async () => ({ id: 'lead-1' })),
        }),
        [CRM_SYNC]: loose({ onLeadChanged }),
      },
      prisma: {
        tenant: { findUnique: jest.fn(async () => tenant) },
        location: { findFirst: jest.fn(async () => ({ phone: '555-0100' })) },
        appointment: { updateMany: jest.fn(async () => ({ count: 0 })) },
      },
    });
    h.st.contact = { firstName: 'Sam', lastName: 'Rivera', phone: '555-0101' };
    h.st.signals = ['handoff_requested'];
    h.st.specialist = { reason: 'callback', promised: false } as never;
    return { ...h, onLeadChanged };
  }
  const OTHER = { name: 'Store A', slug: 'store-a' };

  it.each([
    ['en', /on its way to Store A's team, and they'll follow up by phone/],
    [
      'es',
      /va en camino al equipo de Store A, y le darán seguimiento por teléfono/,
    ],
  ] as const)(
    '%s: "on its way" when a delivery was queued',
    async (lang, re) => {
      const { orch, t, said, st } = leadTurn(
        lang,
        { queued: true, routes: ['adf'] },
        OTHER,
      );
      await orch.syncLead(t);
      expect(said()).toMatch(re);
      expect(st.specialist).toMatchObject({ promised: true });
    },
  );

  it.each([
    ['en', { queued: false, routes: [] }],
    ['es', { queued: false, routes: [] }],
    // An older collaborator that reports nothing is treated as nothing queued.
    ['en', undefined],
  ] as const)(
    '%s: "saved" and the store phone when nothing was queued (%j)',
    async (lang, outcome) => {
      const { orch, t, said } = leadTurn(
        lang,
        outcome && { queued: outcome.queued, routes: [...outcome.routes] },
        OTHER,
      );
      await orch.syncLead(t);
      expect(said()).not.toMatch(/on its way|en camino|follow up|seguimiento/i);
      expect(said()).toMatch(
        lang === 'es'
          ? /Guardé su solicitud para el equipo de Store A\. Aún no puedo confirmar que la hayan recibido, así que lo más seguro es llamar al 555-0100\./
          : /I've saved your request for Store A's team\. I can't confirm it has reached them yet, so the surest way is to call 555-0100\./,
      );
    },
  );

  it('uses the verified directory phone of this store, not another rooftop', async () => {
    const { orch, t, said } = leadTurn(
      'en',
      { queued: false, routes: [] },
      { name: 'Dial Chevy of Chicago', slug: 'dial-chevy-of-chicago' },
    );
    await orch.syncLead(t);
    expect(said()).toContain('call 773-423-3000.');
    expect(said()).not.toContain('555-0100');
  });
});
