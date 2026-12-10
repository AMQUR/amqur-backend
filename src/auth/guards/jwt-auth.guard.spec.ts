import { UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { JwtAuthGuard } from './jwt-auth.guard';
import { AuthController } from '../auth.controller';

const JWT_SECRET = 'admin-secret-0123456789abcdef0123456789';
const WIDGET_SECRET = 'widget-secret-0123456789abcdef012345678';

function contextFor(token?: string) {
  return {
    getHandler: () => ({}),
    getClass: () => ({}),
    switchToHttp: () => ({
      getRequest: () => ({
        headers: token ? { authorization: `Bearer ${token}` } : {},
      }),
    }),
  } as never;
}

describe('JwtAuthGuard widget-secret selection', () => {
  const jwt = new JwtService({ secret: JWT_SECRET });
  const reflector = { get: jest.fn().mockReturnValue(undefined) };

  function guard(widgetSecret?: string) {
    const config = {
      get: jest.fn((key: string) =>
        key === 'WIDGET_TOKEN_SECRET' ? widgetSecret : undefined,
      ),
    };
    return new JwtAuthGuard(jwt, config as never, reflector as never);
  }

  it('verifies widget-typ tokens with WIDGET_TOKEN_SECRET when set', async () => {
    const token = jwt.sign(
      { sub: 'widget', role: 'widget', typ: 'widget', tenantId: 't1' },
      { secret: WIDGET_SECRET },
    );
    await expect(
      guard(WIDGET_SECRET).canActivate(contextFor(token)),
    ).resolves.toBe(true);
  });

  it('rejects widget tokens signed with the OLD secret after rotation', async () => {
    // Signed with JWT_SECRET (the pre-rotation fallback), verified against
    // the new dedicated widget secret — must fail.
    const oldToken = jwt.sign({
      sub: 'widget',
      role: 'widget',
      typ: 'widget',
      tenantId: 't1',
    });
    await expect(
      guard(WIDGET_SECRET).canActivate(contextFor(oldToken)),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('still verifies staff tokens with JWT_SECRET when widget secret is set', async () => {
    // Real staff tokens always carry typ=access (see AuthService.buildAccessToken).
    const staffToken = jwt.sign({
      sub: 'user-1',
      role: 'ADMIN',
      tenantId: 't1',
      typ: 'access',
    });
    await expect(
      guard(WIDGET_SECRET).canActivate(contextFor(staffToken)),
    ).resolves.toBe(true);
  });

  it('rejects MFA challenge tokens and untyped tokens as API credentials', async () => {
    for (const typ of ['mfa_challenge', undefined]) {
      const t = jwt.sign({
        sub: 'user-1',
        role: 'ADMIN',
        tenantId: 't1',
        ...(typ ? { typ } : {}),
      });
      await expect(
        guard(WIDGET_SECRET).canActivate(contextFor(t)),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    }
  });

  it('roles requiring MFA cannot use staff APIs until an OTP step is completed', async () => {
    const prev = process.env.STAFF_MFA_REQUIRED_ROLES;
    process.env.STAFF_MFA_REQUIRED_ROLES = 'ADMIN';
    try {
      const pwdOnly = jwt.sign({
        sub: 'u',
        role: 'ADMIN',
        tenantId: 't1',
        typ: 'access',
        amr: ['pwd'],
      });
      await expect(
        guard(WIDGET_SECRET).canActivate(contextFor(pwdOnly)),
      ).rejects.toThrow('mfa_enrollment_required');
      const withOtp = jwt.sign({
        sub: 'u',
        role: 'ADMIN',
        tenantId: 't1',
        typ: 'access',
        amr: ['pwd', 'otp'],
      });
      await expect(
        guard(WIDGET_SECRET).canActivate(contextFor(withOtp)),
      ).resolves.toBe(true);
      const staff = jwt.sign({
        sub: 'u',
        role: 'STAFF',
        tenantId: 't1',
        typ: 'access',
        amr: ['pwd'],
      });
      await expect(
        guard(WIDGET_SECRET).canActivate(contextFor(staff)),
      ).resolves.toBe(true);
    } finally {
      if (prev === undefined) delete process.env.STAFF_MFA_REQUIRED_ROLES;
      else process.env.STAFF_MFA_REQUIRED_ROLES = prev;
    }
  });

  describe('MFA-enrolment gate is decided from the matched handler, never the URL text', () => {
    function routed(
      token: string,
      handler: unknown,
      controller: unknown,
      url: string,
    ) {
      return {
        getHandler: () => handler,
        getClass: () => controller,
        switchToHttp: () => ({
          getRequest: () => ({
            headers: { authorization: `Bearer ${token}` },
            originalUrl: url,
            url,
          }),
        }),
      } as never;
    }
    const pwdOnly = () =>
      jwt.sign({
        sub: 'u',
        role: 'ADMIN',
        tenantId: 't1',
        typ: 'access',
        amr: ['pwd'],
      });
    let prev: string | undefined;
    beforeEach(() => {
      prev = process.env.STAFF_MFA_REQUIRED_ROLES;
      process.env.STAFF_MFA_REQUIRED_ROLES = 'ADMIN';
    });
    afterEach(() => {
      if (prev === undefined) delete process.env.STAFF_MFA_REQUIRED_ROLES;
      else process.env.STAFF_MFA_REQUIRED_ROLES = prev;
    });

    class OtherController {
      list() {}
      setupMfa() {}
    }

    it('a query string or path fragment naming the enrolment route does not open other routes', async () => {
      for (const url of [
        '/api/users?x=/auth/mfa/setup',
        '/api/users?next=/auth/mfa/confirm',
        '/api/users?x=/auth/logout',
        '/api/users/auth/logout-all',
        '/api/users#/auth/mfa/setup',
      ]) {
        await expect(
          guard().canActivate(
            routed(
              pwdOnly(),
              OtherController.prototype.list,
              OtherController,
              url,
            ),
          ),
        ).rejects.toThrow('mfa_enrollment_required');
      }
    });

    it('a same-named handler on another controller is not an enrolment route', async () => {
      await expect(
        guard().canActivate(
          routed(
            pwdOnly(),
            OtherController.prototype.setupMfa,
            OtherController,
            '/api/auth/mfa/setup',
          ),
        ),
      ).rejects.toThrow('mfa_enrollment_required');
    });

    it('the real enrolment and sign-out handlers stay reachable before the OTP step', async () => {
      const proto = AuthController.prototype;
      for (const handler of [
        proto.setupMfa,
        proto.confirmMfa,
        proto.logoutAll,
        proto.logout,
      ]) {
        await expect(
          guard().canActivate(
            routed(pwdOnly(), handler, AuthController, '/API/Auth/MFA/Setup/'),
          ),
        ).resolves.toBe(true);
      }
    });

    it('every other AuthController handler stays closed before the OTP step', async () => {
      const proto = AuthController.prototype;
      for (const handler of [proto.register, proto.resetMfa]) {
        await expect(
          guard().canActivate(
            routed(pwdOnly(), handler, AuthController, '/api/auth/register'),
          ),
        ).rejects.toThrow('mfa_enrollment_required');
      }
    });
  });

  it('a forged typ=widget claim cannot make a bad signature pass', async () => {
    const forged = jwt.sign(
      { sub: 'attacker', role: 'ADMIN', typ: 'widget' },
      { secret: 'wrong-secret-0123456789abcdef0123456789' },
    );
    await expect(
      guard(WIDGET_SECRET).canActivate(contextFor(forged)),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('falls back to JWT_SECRET for widget tokens when no widget secret set', async () => {
    const token = jwt.sign({ sub: 'widget', role: 'widget', typ: 'widget' });
    await expect(guard(undefined).canActivate(contextFor(token))).resolves.toBe(
      true,
    );
  });

  it('rejects missing token', async () => {
    await expect(
      guard(WIDGET_SECRET).canActivate(contextFor(undefined)),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  describe('widget token origin binding', () => {
    const ORIGIN = 'https://www.example-dealer.com';

    function ctx(token: string, origin?: string) {
      return {
        getHandler: () => ({}),
        getClass: () => ({}),
        switchToHttp: () => ({
          getRequest: () => ({
            headers: {
              authorization: `Bearer ${token}`,
              ...(origin ? { origin } : {}),
            },
          }),
        }),
      } as never;
    }

    const bound = () =>
      jwt.sign({
        sub: 'widget',
        role: 'widget',
        typ: 'widget',
        tenantId: 't1',
        origin: ORIGIN,
      });

    it('accepts the token from the origin it was issued for', async () => {
      await expect(guard().canActivate(ctx(bound(), ORIGIN))).resolves.toBe(
        true,
      );
      await expect(
        guard().canActivate(ctx(bound(), 'HTTPS://WWW.EXAMPLE-DEALER.COM')),
      ).resolves.toBe(true);
    });

    it('refuses the token when a browser presents it from another origin', async () => {
      for (const other of [
        'https://evil.example',
        'https://example-dealer.com',
        'http://www.example-dealer.com',
        'https://www.example-dealer.com.evil.example',
      ]) {
        await expect(
          guard().canActivate(ctx(bound(), other)),
        ).rejects.toBeInstanceOf(UnauthorizedException);
      }
    });

    it('still accepts tokens issued before the origin claim existed', async () => {
      const legacy = jwt.sign({
        sub: 'widget',
        role: 'widget',
        typ: 'widget',
        tenantId: 't1',
      });
      await expect(
        guard().canActivate(ctx(legacy, 'https://anything.example')),
      ).resolves.toBe(true);
    });

    it('does not apply origin binding to staff access tokens', async () => {
      const staff = jwt.sign({
        sub: 'u1',
        role: 'STAFF',
        typ: 'access',
        origin: ORIGIN,
      });
      await expect(
        guard().canActivate(ctx(staff, 'https://command.example')),
      ).resolves.toBe(true);
    });
  });
});
