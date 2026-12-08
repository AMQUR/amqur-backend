import { bodyTypeTerms } from './inventory.engine';

describe('bodyTypeTerms', () => {
  const matches = (asked: string, stored: string) =>
    bodyTypeTerms(asked).some((t) =>
      stored.toLowerCase().includes(t.toLowerCase()),
    );

  it('matches vAuto spellings for SUVs and trucks', () => {
    expect(matches('SUV', '4D Sport Utility')).toBe(true);
    expect(matches('SUV', '2D Sport Utility')).toBe(true);
    expect(matches('SUV', 'SUV')).toBe(true);
    expect(matches('Truck', '4D Crew Cab')).toBe(true);
    expect(matches('Truck', 'Pickup Truck')).toBe(true);
    expect(matches('Van', '4D Passenger Van')).toBe(true);
  });

  it('does not widen unrelated body types', () => {
    expect(matches('SUV', '4D Sedan')).toBe(false);
    expect(matches('Truck', '4D Sport Utility')).toBe(false);
    expect(matches('Sedan', '4D Sedan')).toBe(true);
    expect(matches('Sedan', '4D Hatchback')).toBe(false);
  });
});
