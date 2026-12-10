import {
  inventoryCountLine,
  withInventoryCounts,
  type InventoryCountSummary,
} from './inventory-count-line';

const gladiator: InventoryCountSummary = {
  label: 'Gladiator',
  total: 5,
  counts: { new: 2, used: 3, other: 0 },
};

describe('inventory count line (EN/ES parity)', () => {
  it('states the total and the new/used split', () => {
    expect(inventoryCountLine('en', gladiator)).toBe(
      'Listed now: 5 Gladiator — 2 new, 3 used.',
    );
    expect(inventoryCountLine('es', gladiator)).toBe(
      'En el inventario actual: 5 Gladiator — 2 nuevos, 3 usados.',
    );
  });

  it('handles one-sided, unclassified and generic searches the same in both languages', () => {
    const onlyNew = {
      ...gladiator,
      total: 2,
      counts: { new: 2, used: 0, other: 0 },
    };
    expect(inventoryCountLine('en', onlyNew)).toBe(
      'Listed now: 2 Gladiator — 2 new.',
    );
    expect(inventoryCountLine('es', onlyNew)).toBe(
      'En el inventario actual: 2 Gladiator — 2 nuevos.',
    );
    const mixed = {
      label: null,
      total: 7,
      counts: { new: 4, used: 2, other: 1 },
    };
    expect(inventoryCountLine('en', mixed)).toBe(
      'Listed now: 7 vehicles — 4 new, 2 used, 1 unclassified.',
    );
    expect(inventoryCountLine('es', mixed)).toBe(
      'En el inventario actual: 7 vehículos — 4 nuevos, 2 usados, 1 sin clasificar.',
    );
    expect(
      inventoryCountLine('en', { label: 'Wrangler', total: 9, counts: null }),
    ).toBe('Listed now: 9 Wrangler.');
    expect(
      inventoryCountLine('es', { label: 'Wrangler', total: 9, counts: null }),
    ).toBe('En el inventario actual: 9 Wrangler.');
  });

  it('zero matches produce no line', () => {
    const none = { label: 'Gladiator', total: 0, counts: null };
    expect(inventoryCountLine('en', none)).toBeNull();
    expect(withInventoryCounts('Nothing listed.', 'en', [none])).toBe(
      'Nothing listed.',
    );
    expect(withInventoryCounts('Nada en el inventario.', 'es', [none])).toBe(
      'Nada en el inventario.',
    );
  });

  it.each([
    ['en', 'We have 2 new Gladiators listed in our current inventory.'],
    ['en', 'There are several Gladiators listed.'],
    ['es', 'Hay varios Gladiator en el inventario actual.'],
    ['es', 'Tenemos 2 Gladiator nuevos en el inventario actual.'],
  ] as const)(
    '%s appends when the reply lacks the true numbers: %s',
    (lang, reply) => {
      const out = withInventoryCounts(reply, lang, [gladiator]);
      expect(out.startsWith(reply)).toBe(true);
      expect(out.endsWith(inventoryCountLine(lang, gladiator)!)).toBe(true);
      // Appending twice changes nothing.
      expect(withInventoryCounts(out, lang, [gladiator])).toBe(out);
    },
  );

  it.each([
    ['en', 'There are 5 Gladiators listed: 2 new and 3 used.'],
    ['en', 'Five Gladiators are listed — two new, three used.'],
    ['es', 'Hay 5 Gladiator en el inventario actual: 2 nuevos y 3 usados.'],
    [
      'es',
      'Hay cinco Gladiator en el inventario actual: dos nuevos y tres usados.',
    ],
  ] as const)(
    '%s does not duplicate numbers the reply already states: %s',
    (lang, reply) => {
      expect(withInventoryCounts(reply, lang, [gladiator])).toBe(reply);
    },
  );

  it('one line per search, at most three', () => {
    const out = withInventoryCounts('Here they are.', 'en', [
      gladiator,
      { label: 'Wrangler', total: 12, counts: { new: 10, used: 2, other: 0 } },
    ]);
    expect(out).toBe(
      'Here they are.\n\nListed now: 5 Gladiator — 2 new, 3 used.\nListed now: 12 Wrangler — 10 new, 2 used.',
    );
  });
});
