import {
  customerInventoryFreshness,
  customerStatusClause,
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
