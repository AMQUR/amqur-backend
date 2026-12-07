import { checkConversationReply } from './reply-guard';

describe('conversation reply guard', () => {
  it.each([
    'Your appointment is confirmed for Saturday at 10.',
    "I've booked your test drive for tomorrow.",
    'Good news — you are approved for financing.',
    "You've been pre-approved, so come on in.",
    'I have sent your details to the sales team.',
    'Su cita está confirmada para el sábado.',
    'Here is the key: sk-ant-api03-abcdefghijklmnop',
  ])('rejects %j', (reply) => {
    expect(checkConversationReply(reply).ok).toBe(false);
  });

  it.each([
    'Nothing is booked yet — your appointment is not confirmed until the store replies.',
    "I can't tell you that you're approved; only a lender can do that after an application.",
    'No one can guarantee you are approved before a credit application.',
    '17% of $42,500 is **$7,225**.',
    'Islamabad is the capital of Pakistan.',
    'Once your appointment is confirmed by the store, you will get a reference number.',
    'A scammer might say "you are approved" to rush you — be careful.',
    "I've listed the three options below so you can compare them.",
    'If you are approved, the lender sets the APR based on your credit.',
  ])('accepts %j', (reply) => {
    expect(checkConversationReply(reply)).toEqual({ ok: true });
  });

  it('allows a confirmation the tools recorded', () => {
    expect(
      checkConversationReply('Your appointment is confirmed for Saturday.', {
        confirmedInContext: true,
      }).ok,
    ).toBe(true);
  });
});

describe('offersTeamContact / teamReachable', () => {
  const { offersTeamContact, checkConversationReply } =
    jest.requireActual<typeof import('./reply-guard')>('./reply-guard');

  it.each([
    'Want me to have the parts team reach out?',
    'Would you like me to have someone call you?',
    'I can have a salesperson follow up with you.',
    'Someone from the service department will reach out shortly.',
    'Should I pass this along to the finance team?',
    'Want a callback?',
    '¿Quiere que alguien le contacte?',
    '¿Le gustaría que el equipo de ventas le llame?',
  ])('flags an offer of contact: %s', (text) => {
    expect(offersTeamContact(text)).toBe(true);
    expect(checkConversationReply(text, { teamReachable: false }).ok).toBe(
      false,
    );
    // With a receiver the same offer can be kept.
    expect(checkConversationReply(text, { teamReachable: true }).ok).toBe(true);
  });

  it.each([
    'I can’t have anyone reach out from this chat yet — call the store at the number below.',
    'Nobody can call you back from here; the store phone is fastest.',
    'Call the store and ask for the parts department.',
    'Our service team is open until 6 pm.',
    'Todavía no puedo comunicarme con el equipo desde este chat.',
  ])('allows honest wording: %s', (text) => {
    expect(offersTeamContact(text)).toBe(false);
  });
});

describe('sample finance figures', () => {
  const { checkConversationReply } =
    jest.requireActual<typeof import('./reply-guard')>('./reply-guard');

  it.each([
    'What price, rate and term should I use? For example, "$24,000 at 7% for 60 months."',
    'Share the numbers, e.g. $30,000 over 72 months.',
    'Rates for something like 6.9% are common.',
    '¿Qué precio, tasa y plazo uso? Por ejemplo, $24,000 al 7% por 60 meses.',
  ])('rejects made-up example figures: %s', (text) => {
    const v = checkConversationReply(text);
    expect(v.ok).toBe(false);
  });

  it.each([
    'With $3,000 down, the payment depends on the price, APR and loan term. What numbers should I use?',
    'At the 6.9% APR and 60 months you gave, the estimate is about $480 a month — an estimate, not an offer.',
    'For example, the Rogue has more cargo room than the Kicks.',
    '¿Qué precio, tasa y plazo quiere que use?',
  ])('allows: %s', (text) => {
    expect(checkConversationReply(text).ok).toBe(true);
  });
});
