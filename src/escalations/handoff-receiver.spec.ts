import { resolveHandoffReceiver } from './handoff-receiver';

describe('handoff receiver', () => {
  it('is null when nothing would deliver the request (production today)', () => {
    expect(resolveHandoffReceiver({})).toBeNull();
    expect(resolveHandoffReceiver({ webhookUrl: '  ' })).toBeNull();
  });
  it('is the CRM webhook when one is configured', () => {
    expect(
      resolveHandoffReceiver({ webhookUrl: 'https://crm.test/h' }),
    ).toEqual({
      kind: 'webhook',
    });
  });
});
