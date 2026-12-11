import { EventEmitter } from 'events';
import {
  createPinnedPost,
  isBlockedAddress,
  parseWebhookUrl,
  resolvePublicAddress,
  safeWebhookPost,
  PinnedPost,
} from './safe-webhook';

describe('safe-webhook', () => {
  it.each([
    'http://hooks.example.com/x',
    'ftp://hooks.example.com/x',
    'https://user:pw@hooks.example.com/x',
    'https://hooks.example.com/x#frag',
    'https://hooks.example.com:22/x',
    'not a url',
  ])('rejects a structurally unsafe URL: %s', (raw) => {
    expect(parseWebhookUrl(raw)).toEqual({
      ok: false,
      errorClass: 'invalid_url',
    });
  });

  it.each([
    'https://localhost/x',
    'https://intranet/x',
    'https://db.internal/x',
    'https://printer.local/x',
    'https://metadata.google.internal/x',
  ])('rejects an internal host name: %s', (raw) => {
    expect(parseWebhookUrl(raw)).toEqual({
      ok: false,
      errorClass: 'blocked_host',
    });
  });

  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.9',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '198.18.0.1',
    '224.0.0.1',
    '::1',
    'fe80::1',
    'fd00::1',
    '::ffff:10.0.0.1',
    'ff02::1',
  ])('treats %s as a blocked address', (ip) => {
    expect(isBlockedAddress(ip)).toBe(true);
  });

  it('allows public addresses', () => {
    expect(isBlockedAddress('93.184.216.34')).toBe(false);
    expect(isBlockedAddress('2606:2800:220:1::1')).toBe(false);
  });

  it('rejects an IP-literal URL in a private range', () => {
    expect(parseWebhookUrl('https://169.254.169.254/latest')).toEqual({
      ok: false,
      errorClass: 'blocked_address',
    });
  });

  it('refuses a host when ANY resolved address is private', async () => {
    const r = await resolvePublicAddress(
      new URL('https://hooks.example.com/x'),
      async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '10.0.0.5', family: 4 },
      ],
    );
    expect(r).toEqual({ ok: false, errorClass: 'blocked_address' });
  });

  it('pins the request to the validated address and never calls out when blocked', async () => {
    const post = jest.fn<ReturnType<PinnedPost>, Parameters<PinnedPost>>(
      async () => ({ ok: true, status: 204 }),
    );
    const ok = await safeWebhookPost(
      'https://hooks.example.com/a',
      '{}',
      {},
      {
        resolve: async () => [{ address: '93.184.216.34', family: 4 }],
        post,
      },
    );
    expect(ok).toEqual({ ok: true, status: 204 });
    expect(post.mock.calls[0][0].address.address).toBe('93.184.216.34');

    post.mockClear();
    const blocked = await safeWebhookPost(
      'https://hooks.example.com/a',
      '{}',
      {},
      { resolve: async () => [{ address: '127.0.0.1', family: 4 }], post },
    );
    expect(blocked).toEqual({
      ok: false,
      errorClass: 'blocked_address',
      retryable: false,
    });
    expect(post).not.toHaveBeenCalled();
  });

  it('reports DNS failure as retryable and a thrown transport as network_error', async () => {
    expect(
      await safeWebhookPost(
        'https://hooks.example.com/a',
        '{}',
        {},
        {
          resolve: async () => {
            throw new Error('ENOTFOUND');
          },
        },
      ),
    ).toEqual({ ok: false, errorClass: 'dns_failed', retryable: true });
    expect(
      await safeWebhookPost(
        'https://hooks.example.com/a',
        '{}',
        {},
        {
          resolve: async () => [{ address: '93.184.216.34', family: 4 }],
          post: async () => {
            throw new Error('boom');
          },
        },
      ),
    ).toEqual({ ok: false, errorClass: 'network_error', retryable: true });
  });

  describe('wall-clock deadline', () => {
    afterEach(() => {
      jest.useRealTimers();
      jest.restoreAllMocks();
    });

    function fakeRequest(onResponse: (res: EventEmitter) => void) {
      const req = Object.assign(new EventEmitter(), {
        destroy: jest.fn(),
        end: jest.fn(),
      });
      const request = ((_opts: unknown, cb: (res: EventEmitter) => void) => {
        const res = Object.assign(new EventEmitter(), { statusCode: 200 });
        setImmediate(() => {
          cb(res);
          onResponse(res);
        });
        return req;
      }) as never;
      return { req, post: createPinnedPost(request) };
    }

    const input = {
      url: new URL('https://hooks.example.com/a'),
      address: { address: '93.184.216.34', family: 4 },
      body: '{}',
      headers: {},
      timeoutMs: 8_000,
      maxResponseBytes: 64 * 1024,
    };

    it('ends a slow-drip response that never goes idle and never finishes', async () => {
      jest.useFakeTimers();
      // One byte every 500 ms: the idle timeout never fires and the size cap is never reached.
      const { req, post } = fakeRequest((res) => {
        setInterval(() => res.emit('data', Buffer.from('x')), 500);
      });
      const pending = post(input);
      await jest.advanceTimersByTimeAsync(7_900);
      let settled = false;
      void pending.then(() => (settled = true));
      await Promise.resolve();
      expect(settled).toBe(false);
      await jest.advanceTimersByTimeAsync(200);
      expect(await pending).toEqual({
        ok: false,
        errorClass: 'timeout',
        retryable: true,
      });
      expect(req.destroy).toHaveBeenCalled();
    });

    it('still reports a normal response and clears the deadline', async () => {
      jest.useFakeTimers();
      const { post } = fakeRequest((res) => res.emit('end'));
      const pending = post(input);
      await jest.advanceTimersByTimeAsync(10);
      expect(await pending).toEqual({ ok: true, status: 200 });
      expect(jest.getTimerCount()).toBe(0);
    });
  });
});
