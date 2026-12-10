import {
  unsourcedFinanceFigure,
  checkConversationReply,
  calculateInputSourced,
  claimsStock,
  numbersAllSourced,
} from './reply-guard';

/**
 * EN/ES parity for the conversation-lane guard. Every rule is exercised in both languages,
 * with violating sentences that must be rejected and honest ones that must pass, so a
 * tightened pattern cannot quietly start rejecting truthful replies.
 */
const rejected = (reply: string, opts = {}) =>
  expect(checkConversationReply(reply, opts).ok).toBe(false);
const accepted = (reply: string, opts = {}) =>
  expect(checkConversationReply(reply, opts)).toEqual({ ok: true });

describe('stock claims under listed mode', () => {
  it.each([
    ['en', 'We have 5 Gladiators available.'],
    ['en', 'There are 5 available today.'],
    ['en', 'Yes — 3 of them are in stock.'],
    ['en', 'The Gladiator is available.'],
    ['es', 'Hay 5 disponibles hoy.'],
    ['es', 'Tenemos 3 Gladiator en stock.'],
    ['es', 'Hay 2 en existencia.'],
    ['es', 'El Gladiator está disponible.'],
    // An affirmative confirm/verify is a claim, not a caveat.
    ['en', 'Confirmed — it is available.'],
    ['en', "I verified it's in stock."],
    ['en', 'Confirmed: 3 are available today.'],
    ['en', 'The store confirmed the Gladiator is available.'],
    // First person, or an introductory "to confirm", is not a deferral to the store.
    ['en', 'I can confirm it is available.'],
    ['en', "We can verify it's in stock."],
    ['en', 'To confirm, it is available today.'],
    ['en', 'Please note we will confirm: it is in stock.'],
    ['es', 'Puedo confirmar que está disponible.'],
    ['es', 'Confirmamos que está en existencia.'],
    ['es', 'Para confirmar: está disponible hoy.'],
    ['es', 'Le confirmo que hay 3 disponibles.'],
    ['es', 'Verificado: disponible hoy.'],
    ['es', 'Confirmado: está disponible.'],
    ['es', 'Verificado en sistema: 2 en existencia.'],
    ['es', 'La agencia confirmó que hay 3 disponibles.'],
    // A third party stated as already confirming is a claim; so is a caveat about
    // something else, or one that sits in a different clause from the claim.
    ['en', 'The store confirms it is available.'],
    ['en', 'The store will confirm it is available.'],
    ['en', "It's available: they will confirm the price."],
    ['en', 'It is in stock and you can call to confirm hours.'],
    ['en', 'It is in stock, please call to confirm the hours.'],
    ['en', 'It is available; the store can confirm whether the price changed.'],
    ['en', 'It is available but please confirm with the store.'],
    ['en', 'We will confirm with the store that it is available.'],
    ['en', 'They call to confirm it is in stock.'],
    ['es', 'La tienda confirma que está disponible.'],
    ['es', 'La agencia confirmará que está en existencia.'],
    ['es', 'Está disponible: la tienda puede confirmar el precio.'],
    ['es', 'Está en existencia y puede llamar para confirmar el horario.'],
    ['es', 'Está disponible; el equipo confirma si cambió el precio.'],
    ['es', 'Está disponible pero confirme con la tienda.'],
    ['es', 'Disponibilidad por confirmar: aparece disponible en el listado.'],
  ])('%s rejects: %s', (_lang, reply) => {
    expect(claimsStock(reply)).toBe(true);
    rejected(reply, { listingOnly: true });
    // Only enforced where listed units are in play.
    accepted(reply, { listingOnly: false });
  });

  it.each([
    ['en', 'We confirmed it is available.'],
    ['es', 'Ya confirmé que está en existencia.'],
  ])('%s rejects a first-person confirmation in any mode: %s', (_l, reply) => {
    expect(claimsStock(reply)).toBe(true);
    rejected(reply, { listingOnly: true });
    rejected(reply, { listingOnly: false });
  });

  it.each([
    [
      'en',
      'We have 5 Gladiators listed in our current inventory; the store confirms which are available.',
    ],
    ['en', 'The store confirms whether it is still available.'],
    ['en', "I can't tell you it's in stock — the store verifies that."],
    ['en', 'That trim is not available at this store.'],
    ['en', "I'm available to answer anything else."],
    ['en', 'Financing options are available through the store.'],
    [
      'es',
      'Hay 5 Gladiator en el inventario actual; el equipo confirma si están disponibles.',
    ],
    ['es', 'El equipo confirma si están disponibles.'],
    ['en', 'The store can confirm whether it is available.'],
    ['en', 'Please confirm with the store that it is still available.'],
    ['en', 'Call ahead to confirm it is in stock.'],
    ['en', 'They can confirm if it is still available.'],
    [
      'en',
      'Please confirm availability with the store before visiting — it may not be available.',
    ],
    ['en', 'Confirm with the team that it is still on the lot.'],
    ['es', 'La tienda confirma si sigue disponible.'],
    ['es', 'Llame para confirmar que siga en existencia.'],
    ['es', 'Confirme con la tienda si sigue disponible.'],
    ['es', 'La agencia puede verificar si está en existencia.'],
    ['en', 'They will need to confirm that it is still available.'],
    ['en', 'You can call the store to confirm it is still in stock.'],
    [
      'en',
      'It is listed in current inventory and the store can confirm if it is still available.',
    ],
    ['es', 'El equipo podrá confirmar que sigue disponible.'],
    ['es', 'Puede llamar a la tienda para confirmar que siga en existencia.'],
    [
      'es',
      'Aparece en el inventario actual y la tienda puede confirmar si sigue disponible.',
    ],
    // Server-written count and lead copy stays acceptable in listed mode.
    ['en', '28 used Wranglers listed.'],
    ['en', 'I found 28 Wranglers — 20 new, 8 used; here are 6 of them.'],
    ['en', 'Listed now: 5 Gladiator — 2 new, 3 used.'],
    ['es', '28 Wrangler usados en el inventario actual.'],
    ['es', 'Encontré 28 Wrangler — 20 nuevos, 8 usados; aquí van 6.'],
    ['es', 'En el inventario actual: 5 Gladiator — 2 nuevos, 3 usados.'],
    [
      'en',
      "Thanks, Sam. Your request is on its way to Store A's team, and they'll follow up by phone.",
    ],
    [
      'es',
      'Gracias, Sam. Su solicitud va en camino al equipo de Store A, y le darán seguimiento por teléfono.',
    ],
    [
      'en',
      "Thanks, Sam. I've saved your request for Store A's team. I can't confirm it has reached them yet, so the surest way is to call 555-0100.",
    ],
    [
      'es',
      'Gracias, Sam. Guardé su solicitud para el equipo de Store A. Aún no puedo confirmar que la hayan recibido, así que lo más seguro es llamar al 555-0100.',
    ],
    ['es', 'No puedo decirle que esté en existencia; la agencia lo verifica.'],
    ['es', 'Esa versión no está disponible en esta agencia.'],
    ['es', 'Estoy disponible para ayudarle con otra pregunta.'],
    ['es', 'Hay opciones de financiamiento disponibles en la agencia.'],
  ])('%s accepts: %s', (_lang, reply) => {
    expect(claimsStock(reply)).toBe(false);
    accepted(reply, { listingOnly: true });
  });
});

describe('action claims', () => {
  it.each([
    ['en', "I've booked your test drive for tomorrow."],
    ['en', 'I have sent your details to the sales team.'],
    ['en', 'Your appointment is confirmed for Saturday at 10.'],
    ['en', "We've notified the service team."],
    ['es', 'Ya envié su solicitud al equipo.'],
    ['es', 'Le envié sus datos al equipo de ventas.'],
    ['es', 'He enviado su solicitud a la agencia.'],
    ['es', 'Su prueba de manejo quedó reservada.'],
    ['es', 'Quedó confirmada para el sábado a las 10.'],
    ['es', 'Su visita quedó agendada.'],
    ['es', 'Hemos notificado al equipo de servicio.'],
    ['es', 'Su cita está confirmada para el sábado.'],
  ])('%s rejects: %s', (_lang, reply) => rejected(reply));

  // A conjunction elsewhere in the sentence used to let any claim through.
  it.each([
    ['en', "If you need anything else just ask — I've booked your test drive."],
    ['en', 'When you arrive Saturday, your appointment is confirmed for 10.'],
    ['en', 'No problem, I’ve sent your details to the sales team.'],
    ['en', 'Only one step left: I have booked your test drive.'],
    ['en', 'After checking the calendar, I have scheduled your visit.'],
    ['es', 'Cuando llegue el sábado, su cita está confirmada.'],
    ['es', 'Si necesita algo más, avíseme — ya envié su solicitud al equipo.'],
    ['es', 'Sin problema, le he reservado el vehículo.'],
  ])('%s rejects a claim next to an unrelated conjunction: %s', (_l, reply) =>
    rejected(reply),
  );

  it.each([
    [
      'en',
      'Nothing is booked yet — your appointment is not confirmed until the store replies.',
    ],
    [
      'en',
      'Once your appointment is confirmed by the store, you will get a reference number.',
    ],
    [
      'en',
      'If you are approved, the lender sets the APR based on your credit.',
    ],
    ['en', "I can't say your appointment is confirmed; only the store can."],
    ['en', 'Only the lender can say you are approved.'],
    ['en', "I haven't booked anything — the store confirms appointments."],
    ['en', 'I have not sent anything to the team from this chat.'],
    ['es', 'Nada quedó reservado todavía.'],
    ['es', 'No he enviado nada al equipo desde este chat.'],
    ['es', 'Todavía no he reservado nada.'],
    ['es', 'Su cita no está confirmada hasta que la agencia responda.'],
    ['es', 'Si su cita está confirmada, la agencia le enviará un mensaje.'],
    ['es', 'Cuando la agencia confirme, recibirá un número de referencia.'],
    ['es', 'Solo la agencia puede decir que su cita quedó confirmada.'],
  ])('%s accepts: %s', (_lang, reply) => accepted(reply));

  it.each([
    ['en', 'Your appointment is confirmed for Saturday.'],
    ['es', 'Su cita quedó confirmada para el sábado.'],
    ['es', 'La cita ya quedó confirmada para el sábado.'],
  ])('%s allows a confirmation the tools recorded: %s', (_lang, reply) =>
    accepted(reply, { confirmedInContext: true }),
  );
});

describe('finance figures nobody supplied', () => {
  const asked = {
    figureSources: ['What would a Gladiator cost me per month?'],
  };
  it.each([
    ['en', 'You could be looking at around $499/mo.'],
    ['en', 'That would run about $520 a month.'],
    ['en', 'Rates right now are about 3.9% APR.'],
    ['en', 'The interest rate would be 7.5%.'],
    ['en', 'The Gladiator Sport starts at $39,995.'],
    ['es', 'Serían unos $499 al mes.'],
    ['es', 'El pago mensual sería de $520.'],
    ['es', 'La tasa de interés sería de 3.9%.'],
    ['es', 'Hoy hay tasas de 3.9% de interés.'],
    ['es', 'El Gladiator Sport tiene un precio de $39,995.'],
  ])('%s rejects: %s', (_lang, reply) => {
    rejected(reply, asked);
    // Callers that pass no sources keep the previous behaviour.
    accepted(reply);
  });

  const own = {
    figureSources: [
      'price 30k, 6.9% for 60 months with 3000 down',
      '{"amountFinanced":27000,"monthlyPayment":533.37,"totalOfPayments":32002.2,"totalInterest":5002.2,"salesTax":0}',
    ],
  };
  it.each([
    [
      'en',
      'On $30,000 at 6.9% APR for 60 months with $3,000 down, the payment is about $533 a month.',
    ],
    ['en', 'That leaves $27,000 financed, for $533.37 per month.'],
    ['en', 'Total interest would be about $5,002 at the 6.9% rate you gave.'],
    [
      'es',
      'Con $30,000 al 6.9% de interés a 60 meses y $3,000 de enganche, el pago sería de unos $533 al mes.',
    ],
    ['es', 'Quedan $27,000 financiados, unos $533.37 por mes.'],
  ])('%s accepts the customer’s own numbers and tool results: %s', (_l, r) =>
    accepted(r, own),
  );

  it.each([
    ['en', 'What price, APR and term should I use?', asked],
    ['en', 'A coffee near the store is about $5.', asked],
    ['en', 'Texas charges a 6.25% vehicle sales tax.', asked],
    [
      'en',
      '$30,000 minus $3,000 leaves $27,000 to finance.',
      { figureSources: ['30000 price and 3000 down'] },
    ],
    [
      'en',
      '17% of $42,500 is **$7,225**.',
      {
        figureSources: ['what is 17% of 42500'],
        arithmeticSources: ['{"result":"7,225"}'],
      },
    ],
    [
      'es',
      'El 17% de $42,500 es $7,225.',
      {
        figureSources: ['cuánto es 17% de 42500'],
        arithmeticSources: ['{"result":"7,225"}'],
      },
    ],
    ['es', '¿Qué precio, tasa y plazo quiere que use?', asked],
    ['es', 'Un café cerca de la agencia cuesta unos $5.', asked],
    [
      'es',
      '$30,000 menos $3,000 deja $27,000 por financiar.',
      { figureSources: ['precio 30000 y 3000 de enganche'] },
    ],
  ] as const)('%s accepts: %s', (_lang, reply, opts) => accepted(reply, opts));

  it('a reply that repeats an earlier assistant figure is not thereby sourced', () => {
    // Callers pass only customer rows, server context and trusted tool results.
    rejected('As before, about $593 a month.', asked);
  });

  it.each([
    ['en', 'That would be about $499 a month.'],
    ['en', 'The price works out to $39,995.'],
    ['en', 'So the interest rate is 3.9%.'],
    ['es', 'Serían unos $499 al mes.'],
    ['es', 'El precio sería de $39,995.'],
    ['es', 'La tasa de interés sería de 3.9%.'],
  ])(
    '%s a calculator result never sources a payment, price or rate: %s',
    (_l, r) =>
      rejected(r, {
        ...asked,
        arithmeticSources: ['{"result":"499"}', '{"result":"39,995"}', '3.9'],
      }),
  );

  it('still rejects a monthly figure that differs from the tool result', () => {
    rejected('The payment is about $499 a month.', own);
    rejected('El pago sería de unos $499 al mes.', own);
  });
});

describe('calculateInputSourced', () => {
  const said = ['what is 17% of 42500', 'price 30000 at 6.9 for 60 months'];
  it.each(['17% of 42500', '30000 * 6.9 / 100 / 12', '(30000 - 0) / 60'])(
    'accepts plain arithmetic on sourced operands: %s',
    (e) => expect(calculateInputSourced(e, said)).toBe(true),
  );
  it.each([
    '499 + 0',
    '30000 / 60 - 1',
    'round(pi * 158.84, 0)',
    'floor(exp(6.2126))',
    'e ^ 6.2126',
    'min(499, 42500)',
    '100 * 12 - 701',
    '3.9 * 1',
  ])('rejects an expression that can mint a new number: %s', (e) =>
    expect(calculateInputSourced(e, said)).toBe(false),
  );
});

describe('numbersAllSourced (tool arguments)', () => {
  const said = ['price 30k at 6.9% for 5 years with 3000 down'];
  it('accepts arguments the customer gave, in their shorthand', () => {
    expect(
      numbersAllSourced(
        '{"price":30000,"annualRatePercent":6.9,"termMonths":60,"downPayment":3000,"fees":0}',
        said,
      ),
    ).toBe(true);
  });
  it('rejects an argument the model chose', () => {
    expect(
      numbersAllSourced(
        '{"price":30000,"annualRatePercent":3.9,"termMonths":60}',
        said,
      ),
    ).toBe(false);
    expect(numbersAllSourced('{"price":24000}', ['¿cuánto pagaría?'])).toBe(
      false,
    );
  });
  it('allows listed constants only when asked to', () => {
    expect(numbersAllSourced('30000 * 6.9 / 100 / 12', said)).toBe(false);
    expect(numbersAllSourced('30000 * 6.9 / 100 / 12', said, [12, 100])).toBe(
      true,
    );
  });
});

describe('figures cannot be assembled from incidental context numbers', () => {
  // A context carries dates, times, addresses and phone digits; none of them is a price.
  const context = [
    'Today is Dec 10, 2026, 6:56 AM. Store phone 555-0100. Open 9 to 495.',
  ];

  it('rejects a monthly payment that only matches a sum or difference of context numbers', () => {
    // 555 - 56 = 499, but no source states $499.
    expect(
      unsourcedFinanceFigure('That would be about $499 a month.', context),
    ).toBe(true);
    expect(unsourcedFinanceFigure('Serían unos $499 al mes.', context)).toBe(
      true,
    );
  });

  it('rejects a price built from a year and phone digits', () => {
    // 2026 + 555 = 2581.
    expect(unsourcedFinanceFigure('The price is $2,581.', context)).toBe(true);
  });

  it('rejects a monthly payment inferred by subtracting two customer amounts', () => {
    const said = ['It is $30,000 and I have $29,501 saved.'];
    expect(unsourcedFinanceFigure('So $499 a month.', said)).toBe(true);
  });

  it('still accepts a plain difference of two amounts the customer gave', () => {
    const said = ['It is $30,000 and I have $3,000 down.'];
    expect(
      unsourcedFinanceFigure('$30,000 minus $3,000 down leaves $27,000.', said),
    ).toBe(false);
  });
});
