import { BadRequestException } from '@nestjs/common';
import { GlobalExceptionFilter } from './global-exception.filter';

jest.mock('../../observability/instrument', () => ({
  captureError: jest.fn(),
}));
import { captureError } from '../../observability/instrument';

function host(request: Record<string, unknown>) {
  const json = jest.fn();
  const response = { status: jest.fn(() => ({ json })) };
  return {
    json,
    response,
    host: {
      switchToHttp: () => ({
        getResponse: () => response,
        getRequest: () => request,
      }),
    } as never,
  };
}

/** Shaped like a Prisma error: the message embeds the call arguments. */
function prismaLikeError() {
  const err = new Error(
    [
      '',
      'Invalid `this.prisma.lead.create()` invocation in',
      '/app/dist/leads/leads.service.js:42:30',
      '',
      '→ 42 await this.prisma.lead.create({',
      '       data: {',
      '         email: "pat@example.invalid",',
      '         phone: "+13125550100",',
      '       }',
      '     })',
      'Unique constraint failed on the fields: (`tenantId`,`email`)',
    ].join('\n'),
  );
  err.name = 'PrismaClientKnownRequestError';
  Object.assign(err, {
    code: 'P2002',
    meta: { target: ['tenantId', 'email'], value: 'pat@example.invalid' },
  });
  return err;
}

describe('GlobalExceptionFilter logging', () => {
  let spy: jest.SpyInstance;
  beforeEach(() => {
    spy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    (captureError as jest.Mock).mockClear();
  });
  afterEach(() => spy.mockRestore());

  const logged = () =>
    spy.mock.calls.map((c) => c.map((a) => String(a)).join(' ')).join('\n');

  it('logs name, code, route pattern and request id, never the raw exception', () => {
    const err = prismaLikeError();
    const h = host({
      method: 'POST',
      url: '/api/leads?email=pat@example.invalid',
      originalUrl: '/api/leads?email=pat@example.invalid',
      route: { path: '/api/leads' },
      requestId: 'req-123',
    });
    new GlobalExceptionFilter().catch(err, h.host);

    expect(spy).toHaveBeenCalledTimes(1);
    for (const arg of spy.mock.calls[0]) expect(typeof arg).toBe('string');
    const line = logged();
    expect(line).toContain('PrismaClientKnownRequestError');
    expect(line).toContain('P2002');
    expect(line).toContain('POST /api/leads');
    expect(line).toContain('req-123');
    expect(line).toContain('Invalid `this.prisma.lead.create()` invocation');
    expect(line).not.toMatch(/example\.invalid|3125550100|\n/);
    // Monitoring still gets the original error, and the client still gets a generic 500.
    expect(captureError).toHaveBeenCalledWith(err, {
      source: 'global-exception-filter',
    });
    expect(h.response.status).toHaveBeenCalledWith(500);
    expect(h.json.mock.calls[0][0].message).toBe('Internal server error');
  });

  it('strips values from a single-line message', () => {
    const h = host({
      method: 'GET',
      originalUrl:
        '/api/public/action-pages/Zm9vYmFyLXRva2VuLXZhbHVlLTAxMjM0NTY3ODk?x=1',
      url: '/x',
    });
    new GlobalExceptionFilter().catch(
      new Error(
        'No customer "Pat Example" <pat@example.invalid> with phone 312-555-0100 or id 9912345678',
      ),
      h.host,
    );
    const line = logged();
    expect(line).toContain('Error');
    expect(line).toContain('GET /api/public/action-pages/:redacted');
    expect(line).not.toMatch(
      /Pat Example|example\.invalid|555|9912345678|Zm9v|\?x=1/,
    );
  });

  it('copes with thrown non-errors', () => {
    for (const thrown of [
      'secret string pat@example.invalid',
      null,
      { password: 'hunter2-example' },
    ]) {
      spy.mockClear();
      new GlobalExceptionFilter().catch(
        thrown,
        host({ method: 'GET', url: '/a' }).host,
      );
      expect(spy).toHaveBeenCalledTimes(1);
      expect(logged()).not.toMatch(/example\.invalid|hunter2/);
    }
  });

  it('does not log expected HTTP errors as unhandled', () => {
    new GlobalExceptionFilter().catch(
      new BadRequestException('bad'),
      host({ method: 'GET', url: '/a' }).host,
    );
    expect(spy).not.toHaveBeenCalled();
    expect(captureError).not.toHaveBeenCalled();
  });
});
