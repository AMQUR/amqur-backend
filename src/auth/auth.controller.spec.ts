import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';

describe('AuthController', () => {
  it('should be defined', () => {
    const authService = {
      login: jest.fn(),
      register: jest.fn(),
      bootstrap: jest.fn(),
      refresh: jest.fn(),
      logout: jest.fn(),
    } as unknown as AuthService;
    expect(new AuthController(authService)).toBeDefined();
  });
});

describe('AuthController passes the throttler client address to the attempt limiter', () => {
  const service = {
    login: jest.fn(),
    verifyMfa: jest.fn(),
    setupMfa: jest.fn(),
  };
  const controller = new AuthController(service as never);
  // Express `trust proxy` result; a client-sent X-Forwarded-For / X-Real-IP is not trusted here.
  const req = {
    ip: '198.51.100.7',
    ips: [],
    headers: { 'x-real-ip': '203.0.113.9', 'x-forwarded-for': '203.0.113.9' },
  };
  let prev: string | undefined;
  beforeEach(() => {
    prev = process.env.TRUST_X_REAL_IP;
    delete process.env.TRUST_X_REAL_IP;
    jest.clearAllMocks();
  });
  afterEach(() => {
    if (prev === undefined) delete process.env.TRUST_X_REAL_IP;
    else process.env.TRUST_X_REAL_IP = prev;
  });

  it('login, mfa/verify and mfa/setup use req.ip unless the edge header is trusted', () => {
    const dto = { email: 'staff@example.invalid', password: 'x' };
    void controller.login(dto as never, req as never);
    expect(service.login).toHaveBeenCalledWith(dto, '198.51.100.7');
    void controller.verifyMfa(
      { mfa_token: 't', code: '123456' } as never,
      req as never,
    );
    expect(service.verifyMfa).toHaveBeenCalledWith(
      't',
      '123456',
      '198.51.100.7',
    );
    void controller.setupMfa(
      { sub: 'u1' } as never,
      { code: '123456' } as never,
      req as never,
    );
    expect(service.setupMfa).toHaveBeenCalledWith(
      'u1',
      '123456',
      '198.51.100.7',
    );
  });

  it('uses X-Real-IP only when TRUST_X_REAL_IP=true (same rule as the throttler)', () => {
    process.env.TRUST_X_REAL_IP = 'true';
    const dto = { email: 'staff@example.invalid', password: 'x' };
    void controller.login(dto as never, req as never);
    expect(service.login).toHaveBeenCalledWith(dto, '203.0.113.9');
  });
});
