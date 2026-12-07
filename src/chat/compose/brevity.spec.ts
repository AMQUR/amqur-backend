import { asksForDetail, tooLong } from './conversation-composer.service';

const long =
  'Generally, yes. Many Jeep models come with 4WD or AWD and have decent ground clearance, which helps in deep snow and slushy side streets. Keep in mind that AWD and 4WD help you go but not stop, so good winter tires matter a lot, and you should also think about remote start, heated seats, and a heated steering wheel for those cold Chicago mornings when the wind off the lake is brutal and everything is frozen solid.';

describe('reply brevity guard', () => {
  it('sends a wall of text back on a simple question', () => {
    expect(
      tooLong(
        long,
        'Jeeps with 4x4 handle snow well.',
        'is a jeep good in chicago winters?',
      ),
    ).toBe(true);
  });
  it('keeps a short natural reply', () => {
    expect(
      tooLong(
        'Let me check our used Rogues for you.',
        'Checking used Rogues.',
        'do you have a used rogue?',
      ),
    ).toBe(false);
  });
  it('allows length when the customer asked for detail', () => {
    expect(
      asksForDetail("what's the difference between MSRP and the sale price?"),
    ).toBe(true);
    expect(asksForDetail('explícame las diferencias')).toBe(true);
    expect(asksForDetail('¿me explique por qué?')).toBe(true);
    expect(asksForDetail('dígame más, paso a paso')).toBe(true);
    expect(asksForDetail('¿tienen un Rogue usado?')).toBe(false);
    expect(tooLong(long, 'short', 'explain why in detail')).toBe(false);
  });
  it('respects a store that opted into detailed replies', () => {
    expect(tooLong(long, 'short', 'is it good in snow?', 'detailed')).toBe(
      false,
    );
  });
  it('never forces a reply shorter than a long required draft (disclosures)', () => {
    const draft = long;
    expect(tooLong(long, draft, 'what about the out the door price')).toBe(
      false,
    );
  });
});
