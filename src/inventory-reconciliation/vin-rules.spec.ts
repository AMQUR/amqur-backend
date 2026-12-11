import {
  expectedVinCheckDigit,
  isNorthAmericanVin,
  makeConsistentWithWmi,
  vinCheckDigitValid,
  vinModelYearCandidates,
} from './vin-rules';
import { jeepVin, syntheticVin } from './testing';

describe('VIN check digit (ISO 3779 / 49 CFR 565)', () => {
  it('matches the published worked examples', () => {
    // The standard's own illustrations: all ones, and the textbook 1M8GDM9A_KP042788 → X.
    expect(expectedVinCheckDigit('11111111111111111')).toBe('1');
    expect(vinCheckDigitValid('11111111111111111')).toBe(true);
    expect(expectedVinCheckDigit('1M8GDM9A0KP042788')).toBe('X');
    expect(vinCheckDigitValid('1M8GDM9AXKP042788')).toBe(true);
  });

  it('accepts synthetic real-format VINs and rejects a single changed character', () => {
    for (const n of [1, 2, 37, 4821]) {
      const vin = jeepVin(n);
      expect(vin).toHaveLength(17);
      expect(vinCheckDigitValid(vin)).toBe(true);
      const serialChanged = vin.slice(0, 16) + (vin[16] === '9' ? '8' : '9');
      expect(vinCheckDigitValid(serialChanged)).toBe(false);
      const wrongDigit =
        vin.slice(0, 8) + (vin[8] === '5' ? '6' : '5') + vin.slice(9);
      expect(vinCheckDigitValid(wrongDigit)).toBe(false);
    }
  });

  it('is case-insensitive and refuses malformed VINs', () => {
    expect(vinCheckDigitValid(jeepVin(5).toLowerCase())).toBe(true);
    expect(expectedVinCheckDigit('1C4HJXDG0SW00001')).toBeNull(); // 16 chars
    expect(expectedVinCheckDigit('1C4HJXDGOSW000001')).toBeNull(); // letter O
    expect(vinCheckDigitValid('')).toBe(false);
  });

  it('knows which VINs are North American', () => {
    expect(isNorthAmericanVin(jeepVin(1))).toBe(true);
    expect(isNorthAmericanVin(syntheticVin('3N1AB8CV', 'RY000001'))).toBe(true);
    expect(isNorthAmericanVin(syntheticVin('JN1BJ1AW', 'RM000001'))).toBe(
      false,
    );
  });
});

describe('model-year character', () => {
  it.each([
    ['A', [1980, 2010]],
    ['H', [1987, 2017]],
    ['J', [1988, 2018]],
    ['Y', [2000, 2030]],
    ['1', [2001, 2031]],
    ['9', [2009, 2039]],
    ['R', [1994, 2024]],
    ['S', [1995, 2025]],
    ['T', [1996, 2026]],
  ])('%s decodes to %j', (code, years) => {
    expect(
      vinModelYearCandidates(syntheticVin('1C4HJXDG', `${code}W000001`)),
    ).toEqual(years);
  });

  it('has no candidates for characters that are not year codes', () => {
    expect(vinModelYearCandidates('1C4HJXDG0UW000001')).toEqual([]);
    expect(vinModelYearCandidates('1C4HJXDG0ZW000001')).toEqual([]);
    expect(vinModelYearCandidates('1C4HJXDG00W000001')).toEqual([]);
    expect(vinModelYearCandidates('short')).toEqual([]);
  });
});

describe('make vs WMI (small built-in table)', () => {
  it('accepts the brands a WMI is assigned to', () => {
    expect(makeConsistentWithWmi(jeepVin(1), 'Jeep')).toBe(true);
    expect(makeConsistentWithWmi(jeepVin(1), 'RAM')).toBe(true);
    expect(
      makeConsistentWithWmi(syntheticVin('1G1ZD5ST', 'RF000001'), 'Chevy'),
    ).toBe(true);
    expect(
      makeConsistentWithWmi(syntheticVin('JN1BJ1AW', 'RM000001'), 'INFINITI'),
    ).toBe(true);
    expect(
      makeConsistentWithWmi(syntheticVin('5N1AT3AB', 'RC000001'), 'Nissan'),
    ).toBe(true);
  });

  it('flags a make the WMI is not assigned to', () => {
    expect(makeConsistentWithWmi(jeepVin(1), 'Nissan')).toBe(false);
    expect(
      makeConsistentWithWmi(syntheticVin('1G1ZD5ST', 'RF000001'), 'Jeep'),
    ).toBe(false);
  });

  it('is undetermined for a WMI outside the table and never fails it', () => {
    expect(
      makeConsistentWithWmi(syntheticVin('KMHLM4AG', 'RU000001'), 'Hyundai'),
    ).toBeNull();
    expect(makeConsistentWithWmi('nope', 'Jeep')).toBeNull();
  });
});
