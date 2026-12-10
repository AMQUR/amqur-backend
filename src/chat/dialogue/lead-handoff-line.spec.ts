import { leadHandoffLine } from './lead-handoff-line';

const base = { firstName: 'Sam', storeName: 'Store A', via: 'phone' as const };

describe('leadHandoffLine', () => {
  it.each([
    [
      'en',
      "Thanks, Sam. Your request is on its way to Store A's team, and they'll follow up by phone.",
    ],
    [
      'es',
      'Gracias, Sam. Su solicitud va en camino al equipo de Store A, y le darán seguimiento por teléfono.',
    ],
  ] as const)(
    '%s says "on its way" when a delivery is queued',
    (lang, text) => {
      expect(
        leadHandoffLine(lang, { ...base, queued: true, phone: '555-0100' }),
      ).toBe(text);
    },
  );

  it.each([
    [
      'en',
      "Thanks, Sam. I've saved your request for Store A's team. I can't confirm it has reached them yet, so the surest way is to call 555-0100.",
    ],
    [
      'es',
      'Gracias, Sam. Guardé su solicitud para el equipo de Store A. Aún no puedo confirmar que la hayan recibido, así que lo más seguro es llamar al 555-0100.',
    ],
  ] as const)(
    '%s says "saved" plus the phone when nothing was queued',
    (lang, text) => {
      const line = leadHandoffLine(lang, {
        ...base,
        queued: false,
        phone: '555-0100',
      });
      expect(line).toBe(text);
      expect(line).not.toMatch(/on its way|en camino|follow up|seguimiento/i);
    },
  );

  it.each([
    [
      'en',
      "Thanks, Sam. I've saved your request for the team. I can't confirm it has reached them yet.",
    ],
    [
      'es',
      'Gracias, Sam. Guardé su solicitud para el equipo. Aún no puedo confirmar que la hayan recibido.',
    ],
  ] as const)('%s invents no phone and no store name', (lang, text) => {
    expect(
      leadHandoffLine(lang, {
        firstName: 'Sam',
        storeName: null,
        via: 'email',
        queued: false,
        phone: null,
      }),
    ).toBe(text);
  });
});
