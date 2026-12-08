import {
  PAYMENT_DISCLOSURE,
  withPaymentDisclosure,
} from './open-conversation.service';

describe('payment disclosure', () => {
  it('is appended once when the loan calculator ran', () => {
    const out = withPaymentDisclosure('About $512 a month.', ['loan_payment']);
    expect(out.endsWith(PAYMENT_DISCLOSURE.en)).toBe(true);
    expect(withPaymentDisclosure(out, ['loan_payment'])).toBe(out);
  });
  it('uses Spanish for Spanish conversations', () => {
    expect(
      withPaymentDisclosure('Unos $512 al mes.', ['loan_payment'], 'es'),
    ).toContain(PAYMENT_DISCLOSURE.es);
  });
  it('leaves replies without a loan calculation untouched', () => {
    expect(withPaymentDisclosure('Hi!', ['calculate'])).toBe('Hi!');
  });
});
