import { Logger } from '@nestjs/common';
import {
  accessTokenLifetimeSeconds,
  envValidationSchema,
  jwtExpiryWarning,
} from './env.validation';

const base = { DATABASE_URL: 'postgresql://x', JWT_SECRET: 'x'.repeat(40) };

describe('env validation', () => {
  it('development boots with optional integrations absent', () => {
    expect(
      envValidationSchema.validate({ ...base, NODE_ENV: 'development' }).error,
    ).toBeUndefined();
  });
  it('production fails closed without CORS origins or encryption key, and never echoes values', () => {
    const r = envValidationSchema.validate(
      { ...base, NODE_ENV: 'production' },
      { abortEarly: false },
    );
    expect(r.error?.message).toMatch(/CORS_ORIGINS/);
    expect(r.error?.message).toMatch(/INTEGRATION_ENCRYPTION_KEY/);
    expect(r.error?.message).not.toContain(base.JWT_SECRET);
  });
  it('production boots when unsafe defaults are resolved; optional providers stay optional', () => {
    const r = envValidationSchema.validate({
      ...base,
      NODE_ENV: 'production',
      CORS_ORIGINS: 'https://dealer.example',
      INTEGRATION_ENCRYPTION_KEY: 'k'.repeat(40),
    });
    expect(r.error).toBeUndefined();
    expect(r.value.ANTHROPIC_MODEL).toBe('claude-sonnet-5-5');
  });
  it('rejects short JWT secrets', () => {
    expect(
      envValidationSchema.validate({ ...base, JWT_SECRET: 'short' }).error,
    ).toBeDefined();
  });
  it('a dollar spend cap requires both token prices (an unpriced cap cannot be enforced)', () => {
    expect(
      envValidationSchema.validate({ ...base, LLM_DAILY_BUDGET_USD: 25 }).error
        ?.message,
    ).toMatch(/LLM_COST_INPUT_PER_MTOK/);
    expect(
      envValidationSchema.validate({
        ...base,
        LLM_TENANT_DAILY_BUDGET_USD: 5,
        LLM_COST_INPUT_PER_MTOK: 3,
      }).error?.message,
    ).toMatch(/LLM_COST_OUTPUT_PER_MTOK/);
    expect(
      envValidationSchema.validate({
        ...base,
        LLM_DAILY_BUDGET_USD: 25,
        LLM_TENANT_DAILY_BUDGET_USD: 5,
        LLM_COST_INPUT_PER_MTOK: 3,
        LLM_COST_OUTPUT_PER_MTOK: 15,
      }).error,
    ).toBeUndefined();
  });

  // ── security review M4: explicit, boot-validated deployment tier
  describe('DEPLOYMENT_TIER', () => {
    const prod = {
      ...base,
      NODE_ENV: 'production',
      CORS_ORIGINS: 'https://dealer.example',
      INTEGRATION_ENCRYPTION_KEY: 'k'.repeat(40),
    };
    const err = (env: Record<string, unknown>) =>
      envValidationSchema.validate(env).error?.message;

    it('is optional: existing deployments boot unchanged', () => {
      expect(err(prod)).toBeUndefined();
      expect(err({ ...base, NODE_ENV: 'development' })).toBeUndefined();
      expect(err({ ...base, NODE_ENV: 'test' })).toBeUndefined();
    });
    it('staging is valid with NODE_ENV=production (hosted staging) and with others', () => {
      expect(err({ ...prod, DEPLOYMENT_TIER: 'staging' })).toBeUndefined();
      expect(
        err({ ...base, NODE_ENV: 'development', DEPLOYMENT_TIER: 'staging' }),
      ).toBeUndefined();
      expect(err({ ...prod, DEPLOYMENT_TIER: 'production' })).toBeUndefined();
    });
    it('production tier requires NODE_ENV=production', () => {
      for (const NODE_ENV of ['development', 'test'])
        expect(
          err({ ...base, NODE_ENV, DEPLOYMENT_TIER: 'production' }),
        ).toMatch(/DEPLOYMENT_TIER=production requires NODE_ENV=production/);
    });
    it('a production build cannot be declared development / test', () => {
      for (const DEPLOYMENT_TIER of ['development', 'test'])
        expect(err({ ...prod, DEPLOYMENT_TIER })).toMatch(
          /not allowed with NODE_ENV=production/,
        );
    });
    it('rejects unknown tiers', () => {
      expect(err({ ...prod, DEPLOYMENT_TIER: 'prod' })).toMatch(
        /DEPLOYMENT_TIER/,
      );
    });
    it('SANDBOX_SCHEDULER_ENABLED=true: refused in the production tier, allowed on hosted staging', () => {
      expect(err({ ...prod, SANDBOX_SCHEDULER_ENABLED: 'true' })).toMatch(
        /SANDBOX_SCHEDULER_ENABLED/,
      );
      expect(
        err({
          ...prod,
          DEPLOYMENT_TIER: 'production',
          SANDBOX_SCHEDULER_ENABLED: 'true',
        }),
      ).toMatch(/SANDBOX_SCHEDULER_ENABLED/);
      expect(
        err({
          ...prod,
          DEPLOYMENT_TIER: 'staging',
          SANDBOX_SCHEDULER_ENABLED: 'true',
        }),
      ).toBeUndefined();
    });
  });
});

describe('access-token lifetime warning (JWT_EXPIRES_IN)', () => {
  const prod = {
    ...base,
    NODE_ENV: 'production',
    CORS_ORIGINS: 'https://dealer.example',
    INTEGRATION_ENCRYPTION_KEY: 'k'.repeat(40),
  };

  it('parses the forms jsonwebtoken accepts', () => {
    expect(accessTokenLifetimeSeconds('15m')).toBe(900);
    expect(accessTokenLifetimeSeconds('1h')).toBe(3600);
    expect(accessTokenLifetimeSeconds('7d')).toBe(604800);
    expect(accessTokenLifetimeSeconds('90s')).toBe(90);
    expect(accessTokenLifetimeSeconds('2 hours')).toBe(7200);
    // A bare numeric STRING is milliseconds to jsonwebtoken.
    expect(accessTokenLifetimeSeconds('3600')).toBe(3.6);
    expect(accessTokenLifetimeSeconds('soon')).toBeNull();
  });

  it('warns in production above one hour, or when the value cannot be read', () => {
    expect(
      jwtExpiryWarning({ NODE_ENV: 'production', JWT_EXPIRES_IN: '7d' }),
    ).toMatch(/JWT_EXPIRES_IN.*1h/);
    expect(
      jwtExpiryWarning({ NODE_ENV: 'production', JWT_EXPIRES_IN: 'soon' }),
    ).toMatch(/JWT_EXPIRES_IN/);
    for (const ok of ['15m', '1h', '3600s', undefined])
      expect(
        jwtExpiryWarning({ NODE_ENV: 'production', JWT_EXPIRES_IN: ok }),
      ).toBeNull();
    expect(
      jwtExpiryWarning({ NODE_ENV: 'development', JWT_EXPIRES_IN: '7d' }),
    ).toBeNull();
  });

  it('a long lifetime logs a warning at validation but never fails the boot', () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    try {
      const r = envValidationSchema.validate({
        ...prod,
        JWT_EXPIRES_IN: '12h',
      });
      expect(r.error).toBeUndefined();
      expect(r.value.JWT_EXPIRES_IN).toBe('12h');
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toMatch(/JWT_EXPIRES_IN/);
      warn.mockClear();
      expect(envValidationSchema.validate(prod).error).toBeUndefined();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});
