import { EventEmitter } from 'events';
import { LoggerMiddleware, loggablePath } from './logger.middleware';

describe('loggablePath', () => {
  it('drops the query string and fragment', () => {
    expect(
      loggablePath(
        '/api/public/leads?phone=3125550100&email=pat@example.invalid',
      ),
    ).toBe('/api/public/leads');
    expect(
      loggablePath(
        '/api/webhooks/meta?hub.mode=subscribe&hub.verify_token=s3cret&hub.challenge=1',
      ),
    ).toBe('/api/webhooks/meta');
    expect(loggablePath('/api/uploads/file.png?sig=abc&exp=1#frag')).toBe(
      '/api/uploads/file.png',
    );
    expect(loggablePath('/api/x#/auth?token=abc')).toBe('/api/x');
  });

  it('masks path segments that look like tokens', () => {
    const base64url = 'Zm9vYmFyLXRva2VuLXZhbHVlLTAxMjM0NTY3ODk';
    const hex = '9f86d081884c7d659a2feaa0c55ad015';
    const jwt =
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEifQ.c2lnbmF0dXJlLXZhbHVl';
    expect(loggablePath(`/api/public/action-pages/${base64url}/complete`)).toBe(
      '/api/public/action-pages/:redacted/complete',
    );
    expect(loggablePath(`/api/uploads/${hex}`)).toBe('/api/uploads/:redacted');
    expect(loggablePath(`/api/credit-link/${jwt}?x=1`)).toBe(
      '/api/credit-link/:redacted',
    );
    expect(
      loggablePath('/api/canary/3f2b8c1e-5d4a-4b6f-9a7e-1c2d3e4f5a6b'),
    ).toBe('/api/canary/:redacted');
    for (const out of [
      loggablePath(`/a/${base64url}`),
      loggablePath(`/a/${hex}`),
      loggablePath(`/a/${jwt}`),
    ])
      expect(out).toBe('/a/:redacted');
  });

  it('keeps ordinary route words and short ids readable', () => {
    for (const path of [
      '/api/auth/mfa/setup',
      '/api/public/canary-eligibility',
      '/api/ops/sales-desk-review-findings-summary',
      '/api/locations/42/hours',
      '/api/users/u_123/mfa/reset',
      '/',
    ])
      expect(loggablePath(path)).toBe(path);
  });

  it('never throws on odd input', () => {
    expect(loggablePath('')).toBe('');
    expect(loggablePath(undefined as never)).toBe('');
    expect(loggablePath('?only=query')).toBe('');
  });
});

describe('LoggerMiddleware', () => {
  it('logs method and redacted path only', () => {
    const spy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const res = Object.assign(new EventEmitter(), { statusCode: 200 });
      const req = {
        method: 'GET',
        originalUrl:
          '/api/public/action-pages/Zm9vYmFyLXRva2VuLXZhbHVlLTAxMjM0NTY3ODk?phone=3125550100&email=pat@example.invalid',
        user: { tenantId: 't1' },
      };
      const next = jest.fn();
      new LoggerMiddleware().use(req as never, res as never, next);
      expect(next).toHaveBeenCalled();
      res.emit('finish');
      const line = String(spy.mock.calls[0][0]);
      expect(line).toMatch(
        /^GET \/api\/public\/action-pages\/:redacted \| tenant=t1 \| 200 \| \d+ms$/,
      );
      expect(line).not.toMatch(/3125550100|example\.invalid|Zm9v|\?/);
    } finally {
      spy.mockRestore();
    }
  });
});
