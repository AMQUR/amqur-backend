import {
  customerInventoryFreshness,
  customerStatusClause,
  isCustomerSellable,
  isListedUnit,
  listedLine,
  listedWording,
  vautoListedMode,
  vautoListingOnly,
} from './customer-inventory-policy';
import { claimsStock } from '../../chat/conversation/reply-guard';

describe('vAuto listed mode', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it('is off unless the switch and a source age limit are both set', () => {
    delete process.env.AMQUR_VAUTO_PUBLISH_LISTED;
    process.env.AMQUR_VAUTO_MAX_SOURCE_AGE_MINUTES = '1500';
    expect(vautoListedMode()).toBe(false);
    process.env.AMQUR_VAUTO_PUBLISH_LISTED = 'true';
    delete process.env.AMQUR_VAUTO_MAX_SOURCE_AGE_MINUTES;
    expect(vautoListedMode()).toBe(false);
    process.env.AMQUR_VAUTO_MAX_SOURCE_AGE_MINUTES = '1500';
    expect(vautoListedMode()).toBe(true);
    expect(vautoListingOnly()).toBe(true);
  });

  it('off: vAuto rows stay hidden from customers', () => {
    delete process.env.AMQUR_VAUTO_PUBLISH_LISTED;
    delete process.env.AMQUR_VAUTO_PUBLISH_AVAILABILITY;
    const w = JSON.stringify(customerInventoryFreshness());
    expect(w).not.toContain('PENDING_RECONCILIATION');
    expect(JSON.stringify(customerStatusClause(['AVAILABLE']))).not.toContain(
      'PENDING_RECONCILIATION',
    );
  });

  it('on: only fresh vAuto rows inside the age limit are listed', () => {
    process.env.AMQUR_VAUTO_PUBLISH_LISTED = 'true';
    process.env.AMQUR_VAUTO_MAX_SOURCE_AGE_MINUTES = '1500';
    const now = new Date('2026-12-08T12:00:00Z');
    const w = customerInventoryFreshness(now) as {
      OR: Array<Record<string, unknown>>;
    };
    const vauto = w.OR[1] as {
      freshnessState: string;
      status: { in: string[] };
      sourceTimestamp: { gte: Date };
    };
    expect(vauto.freshnessState).toBe('FRESH');
    expect(vauto.status.in).toEqual(['PENDING_RECONCILIATION']);
    expect(vauto.sourceTimestamp.gte.toISOString()).toBe(
      '2026-12-07T11:00:00.000Z',
    );
    expect(
      JSON.stringify(customerStatusClause(['AVAILABLE', 'IN_TRANSIT'])),
    ).toContain('vauto_sftp:');
  });

  it('rewrites stock words and adds the availability line once', () => {
    const en = listedWording(
      "Here are 3 SUVs in stock right now — take a look. I don't see a Tahoe I can verify in stock.",
      'en',
    );
    expect(en).not.toMatch(/in stock/i);
    expect(en).toContain('listed in current inventory');
    expect(en.endsWith('The store confirms availability.')).toBe(true);
    expect(listedWording(en, 'en')).toBe(en);
    const es = listedWording('Encontré 2 SUV en existencia.', 'es');
    expect(es).toContain('en el inventario actual');
    expect(es).toContain('La agencia confirma la disponibilidad.');
  });

  it('guard flags stock claims but not negations or confirmation language', () => {
    expect(claimsStock('That Equinox is in stock.')).toBe(true);
    expect(claimsStock('It is available now at the North store.')).toBe(true);
    expect(claimsStock('Está disponible hoy.')).toBe(true);
    expect(
      claimsStock("I can't confirm it is in stock; the team confirms."),
    ).toBe(false);
    expect(claimsStock('It is listed in our current inventory.')).toBe(false);
    expect(claimsStock('Financing options are explained on the site.')).toBe(
      false,
    );
  });
});

describe('isCustomerSellable / isListedUnit', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });
  const listed = {
    status: 'PENDING_RECONCILIATION',
    source: 'vauto_sftp:store-a',
    freshnessState: 'FRESH' as const,
  };
  const on = () => {
    process.env.AMQUR_VAUTO_PUBLISH_LISTED = 'true';
    process.env.AMQUR_VAUTO_MAX_SOURCE_AGE_MINUTES = '1500';
    delete process.env.AMQUR_VAUTO_PUBLISH_AVAILABILITY;
  };

  it('a fresh vAuto PENDING_RECONCILIATION unit is sellable only in listed mode', () => {
    on();
    expect(isListedUnit(listed)).toBe(true);
    expect(isCustomerSellable(listed)).toBe(true);
    delete process.env.AMQUR_VAUTO_PUBLISH_LISTED;
    expect(isListedUnit(listed)).toBe(false);
    expect(isCustomerSellable(listed)).toBe(false);
  });

  it('stale, non-vAuto or other-status units are not listed units', () => {
    on();
    expect(isCustomerSellable({ ...listed, freshnessState: 'STALE' })).toBe(
      false,
    );
    expect(
      isCustomerSellable({ ...listed, freshnessState: 'UNAVAILABLE' }),
    ).toBe(false);
    expect(isCustomerSellable({ ...listed, source: 'dealer_feed' })).toBe(
      false,
    );
    expect(isCustomerSellable({ ...listed, source: null })).toBe(false);
    expect(isCustomerSellable({ ...listed, status: 'SOLD' })).toBe(false);
  });

  it('AVAILABLE and IN_TRANSIT stay sellable in every mode', () => {
    delete process.env.AMQUR_VAUTO_PUBLISH_LISTED;
    expect(isCustomerSellable({ status: 'AVAILABLE' })).toBe(true);
    expect(isCustomerSellable({ status: 'IN_TRANSIT' })).toBe(true);
    expect(isListedUnit({ status: 'AVAILABLE' })).toBe(false);
    expect(isCustomerSellable({ status: undefined })).toBe(false);
  });
});

describe('listedLine', () => {
  it('names the store and the export time, never "available" (EN/ES)', () => {
    const asOf = '2026-12-09T15:30:00.000Z';
    const en = listedLine('en', {
      store: 'Store A',
      asOf,
      timezone: 'America/Chicago',
    });
    expect(en).toBe(
      "It's listed in Store A's current inventory as of Dec 9, 9:30 AM CST — please confirm with the store.",
    );
    const es = listedLine('es', {
      store: 'Store A',
      asOf,
      timezone: 'America/Chicago',
    });
    expect(es).toContain('Aparece en el inventario actual de Store A al ');
    expect(es).toContain('confirme con la agencia');
    for (const s of [en, es]) {
      expect(s).not.toMatch(/\bavailable\b|\bdisponibles?\b|in stock/i);
      expect(claimsStock(s)).toBe(false);
    }
  });

  it('falls back without a store name or timestamp', () => {
    expect(listedLine('en', {})).toBe(
      "It's listed in the store's current inventory as of the latest inventory export — please confirm with the store.",
    );
    expect(listedLine('es', { asOf: 'not-a-date' })).toBe(
      'Aparece en el inventario actual de la agencia al último corte de inventario — confirme con la agencia.',
    );
  });
});

describe('listedWording rewrites availability words (EN/ES parity)', () => {
  it.each([
    ['We have 5 Gladiators available.', 'en'],
    ["It's showing as available in the dealership's current inventory.", 'en'],
    ['The Gladiator is still available today.', 'en'],
    ['Hay 5 disponibles hoy.', 'es'],
    ['Aparece disponible en el inventario actual de la agencia.', 'es'],
    ['Tenemos 3 en stock.', 'es'],
    ['¿Le busco similares disponibles?', 'es'],
  ] as const)('%s', (text, lang) => {
    const out = listedWording(text, lang);
    expect(out).not.toMatch(
      /\bavailable\b|\bdisponibles?\b|\b(?:in|en) stock\b/i,
    );
    expect(out).toMatch(
      /listed in (?:the dealership's )?current inventory|en el inventario actual/,
    );
    expect(claimsStock(out)).toBe(false);
  });

  it.each([
    ["I'm available to help with anything else.", 'en'],
    ['The store confirms availability.', 'en'],
    ['Estoy disponible para ayudarle.', 'es'],
    ['That isn’t available here right now.', 'en'],
    ['Eso no está disponible aquí por ahora.', 'es'],
    ['La agencia confirma la disponibilidad.', 'es'],
  ] as const)('leaves non-vehicle wording alone: %s', (text, lang) => {
    expect(listedWording(text, lang).startsWith(text)).toBe(true);
  });
});
