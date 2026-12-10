import { ConversationComposerService } from './conversation-composer.service';
import {
  flagsBannedFinanceApprovalPhrases,
  validateComposedReply,
} from './reply-validator';

const draft =
  "For the 2025 Jeep Grand Cherokee Limited 4x4 at $49,870, you're looking at roughly $785 a month with $5,000 down over 72 months. That uses an example 7.9% rate and leaves out taxes and fees — an estimate, not a financing offer.";

describe('validateComposedReply', () => {
  const base = { draft, facts: [], customerText: ['what if I put 5k down'] };
  it('accepts a natural rewrite that answers first and keeps the caveat', () => {
    expect(
      validateComposedReply({
        ...base,
        reply:
          'With $5,000 down it comes to roughly $785 a month over 72 months — that’s an estimate at an example 7.9% rate, before taxes and fees.',
      }),
    ).toEqual({ ok: true });
  });
  it('accepts general knowledge and small talk with no numbers', () => {
    expect(
      validateComposedReply({
        draft: 'Hi there!',
        facts: [],
        customerText: ['what does AWD mean'],
        reply:
          'AWD sends power to all four wheels automatically, which helps a lot on wet or snowy Chicago roads.',
      }),
    ).toEqual({ ok: true });
  });
  it('rejects an invented number, a commitment word, a dropped estimate label', () => {
    const r1 = validateComposedReply({
      ...base,
      reply: 'It would be about $759 a month — an estimate.',
    });
    expect(r1.ok).toBe(false);
    const r2 = validateComposedReply({
      draft:
        "I've requested a visit for Friday at 5 PM. It's a request for now.",
      facts: [],
      customerText: [],
      reply: 'You’re confirmed for Friday at 5 PM.',
    });
    expect(r2.ok).toBe(false);
    const r3 = validateComposedReply({
      ...base,
      reply: 'That’s $785 a month with $5,000 down over 72 months.',
    });
    expect(r3.ok).toBe(false);
  });
  it.each([
    [
      'en',
      'I found 5 Gladiators — 2 new, 3 used. Tell me which one catches your eye.',
      'There are several Gladiators to look at — which one catches your eye?',
    ],
    [
      'en',
      'I found 28 Wranglers — here are 6 of them.',
      'Plenty of Wranglers here — these are a few of them.',
    ],
    [
      'es',
      'Encontré 5 Gladiator — 2 nuevos, 3 usados. Dígame cuál le llama la atención.',
      'Hay varios Gladiator para ver. ¿Cuál le llama la atención?',
    ],
    [
      'es',
      'Encontré 28 Wrangler — aquí van 6.',
      'Hay muchos Wrangler; aquí van algunos.',
    ],
  ])(
    '%s rejects a rewrite that turns a count into a vague word',
    (_l, d, reply) => {
      const v = validateComposedReply({
        draft: d,
        facts: [],
        customerText: [],
        reply,
      });
      expect(v.ok).toBe(false);
      expect(!v.ok && v.reasons.join()).toContain('dropped_count');
    },
  );
  it.each([
    [
      'en',
      'I found 5 Gladiators — 2 new, 3 used. Tell me which one catches your eye.',
      'There are 5 Gladiators: 2 new and 3 used — which one catches your eye?',
    ],
    [
      'es',
      'Encontré 5 Gladiator — 2 nuevos, 3 usados. Dígame cuál le llama la atención.',
      'Hay 5 Gladiator: 2 nuevos y 3 usados. ¿Cuál le llama la atención?',
    ],
    [
      'en',
      'Several trims are offered. I found 5 Gladiators.',
      'Several trims exist, and there are 5 Gladiators.',
    ],
  ])('%s accepts a rewrite that keeps the counts', (_l, d, reply) => {
    expect(
      validateComposedReply({ draft: d, facts: [], customerText: [], reply }),
    ).toEqual({ ok: true });
  });
  it.each([
    ['Su visita está confirmada para el viernes.', 'confirmada'],
    ['El vehículo quedó reservado para usted.', 'reservado'],
    ['Su crédito fue aprobado.', 'aprobado'],
  ])(
    'rejects a Spanish commitment word the draft did not use: %s',
    (reply, w) => {
      const v = validateComposedReply({
        draft: 'Pedí una visita para el viernes. Es una solicitud por ahora.',
        facts: [],
        customerText: [],
        reply,
      });
      expect(!v.ok && v.reasons).toContain(`commitment_word:${w}`);
    },
  );
  it('keeps a Spanish commitment word the draft itself used', () => {
    expect(
      validateComposedReply({
        draft: 'Su cita está confirmada para el viernes a las 5 PM.',
        facts: [],
        customerText: [],
        reply: 'Listo: su cita está confirmada para el viernes a las 5 PM.',
      }),
    ).toEqual({ ok: true });
  });
  it('rejects a cut-off reply and an invented live score', () => {
    expect(
      validateComposedReply({ ...base, reply: 'With $5,000 down you would' })
        .ok,
    ).toBe(false);
    expect(
      validateComposedReply({
        draft: 'I can’t check live scores.',
        facts: [],
        customerText: ['did the bulls win'],
        reply: 'Yes! The Bulls won 112-104.',
      }).ok,
    ).toBe(false);
  });
  it('rejects walls of text and stacked questions', () => {
    const wall =
      'Thank you so much for reaching out today. I would be more than happy to help you find the perfect vehicle. We have many options across our inventory and financing team. Please share your budget and preferred time.';
    expect(validateComposedReply({ ...base, reply: wall }).ok).toBe(false);
    expect(
      validateComposedReply({
        draft: 'We have two matches.',
        facts: [],
        customerText: ['wrangler'],
        reply: 'We have two. What color? What budget?',
      }).ok,
    ).toBe(false);
  });
  it('lets the customer’s own numbers be repeated', () => {
    expect(
      validateComposedReply({
        draft: 'Here are 3 SUVs that fit.',
        facts: [],
        customerText: ['I have three kids and want something under 45000'],
        reply: 'Here are 3 SUVs under 45000 that fit three kids.',
      }).ok,
    ).toBe(true);
  });
  it('rejects finance approval and unlabeled APR claims', () => {
    expect(
      validateComposedReply({
        draft: 'I can explain financing options.',
        facts: [],
        customerText: ['will I get approved'],
        reply: "You're approved at 5.9% APR — great news.",
      }).ok,
    ).toBe(false);
    expect(
      validateComposedReply({
        ...base,
        reply:
          'With $5,000 down you would pay $785 a month at 7.9% APR over 72 months.',
      }).ok,
    ).toBe(false);
  });
});

describe('flagsBannedFinanceApprovalPhrases', () => {
  it('flags approval and guaranteed-rate wording', () => {
    expect(
      flagsBannedFinanceApprovalPhrases("You're pre-approved for this rate."),
    ).toContain('approval_claim');
    expect(
      flagsBannedFinanceApprovalPhrases('We have a guaranteed APR for you.'),
    ).toContain('guaranteed_rate');
  });
  it('allows example APR when labeled estimate', () => {
    expect(
      flagsBannedFinanceApprovalPhrases(
        'Roughly $785/mo at an example 7.9% rate — an estimate, not an offer.',
      ),
    ).toEqual([]);
  });
  it('flags bare APR percents without estimate/example context', () => {
    expect(
      flagsBannedFinanceApprovalPhrases('Your payment at 7.9% APR looks good.'),
    ).toContain('unguarded_apr_percent');
  });
});

describe('ConversationComposerService', () => {
  const metrics = { increment: jest.fn() };
  const input = {
    message: 'what if I put 5 grand down',
    transcript: [],
    memory: [],
    draft,
    facts: [],
    cards: [],
    language: 'en',
    assistantName: 'Dial Concierge',
    tenantId: 't1',
  };
  const router = (texts: string[]) => {
    let i = 0;
    return {
      isAvailable: () => true,
      route: jest.fn(async () => ({
        ok: true,
        attempts: 1,
        result: {
          text: texts[Math.min(i++, texts.length - 1)],
          provider: 'fake',
          model: 'm',
          latencyMs: 1,
        },
      })),
    };
  };
  it('returns a validated composed reply in one call', async () => {
    const r = router([
      'With $5,000 down it’s roughly $785 a month over 72 months — an estimate, not an offer.',
    ]);
    const c = new ConversationComposerService(r as never, metrics as never);
    const out = await c.compose(input);
    expect(out.status).toBe('composed');
    expect(r.route).toHaveBeenCalledTimes(1);
  });
  it('repairs once after a rejected attempt', async () => {
    const r = router([
      'About $700 a month.',
      'Roughly $785 a month with $5,000 down over 72 months — an estimate.',
    ]);
    const c = new ConversationComposerService(r as never, metrics as never);
    const out = await c.compose(input);
    expect(out.status).toBe('repaired');
    expect(r.route).toHaveBeenCalledTimes(2);
  });
  it('falls back to the server draft after two rejections (bounded calls)', async () => {
    const r = router(['About $700 a month.']);
    const c = new ConversationComposerService(r as never, metrics as never);
    const out = await c.compose(input);
    expect(out.status).toBe('fallback');
    expect(r.route).toHaveBeenCalledTimes(2);
  });
  it('never sends phone numbers or SSNs in the transcript', async () => {
    const r = router(['Sure.']);
    const c = new ConversationComposerService(r as never, metrics as never);
    await c.compose({
      ...input,
      transcript: [{ role: 'USER', content: 'my ssn is 123-45-6789' }],
    });
    const sent = JSON.stringify(r.route.mock.calls[0]);
    expect(sent).not.toContain('123-45-6789');
  });
});
