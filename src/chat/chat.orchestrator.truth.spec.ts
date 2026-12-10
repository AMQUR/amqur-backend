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

function harness(vehicle: InventoryVehicle | null, lang: 'en' | 'es') {
  const inventory = loose({
    getVehicleByVin: jest.fn(async () => vehicle),
    getVehicleByStock: jest.fn(async () => vehicle),
    getVehiclesByVin: jest.fn(async () => (vehicle ? [vehicle] : [])),
    alternatives: jest.fn(async () => []),
    searchVehicles: jest.fn(async () => []),
    countVehicles: jest.fn(async () => 0),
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
  });
  const deps: unknown[] = Array.from({ length: 31 }, () => loose());
  deps[0] = prisma;
  deps[2] = inventory;
  deps[11] = escalations;
  deps[13] = capabilities;
  deps[19] = evidenceSvc;
  deps[20] = analytics;
  deps[21] = metrics;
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
      entities: { vin: VIN },
      sentiment: 'neutral',
      isQuestion: false,
    },
    message: '',
    answers: [] as string[],
    narration: [] as string[],
    questions: [] as Array<{ key: string; text: string }>,
    cards: [],
    vehicles: undefined as InventoryVehicle[] | undefined,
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
