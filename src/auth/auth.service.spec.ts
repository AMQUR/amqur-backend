import { AuthService, clientNetwork } from './auth.service';
import { PrismaService } from '../prisma/prisma.service';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import * as bcrypt from 'bcryptjs';
import * as crypto from 'crypto';
import { generateSecret, totp } from './totp';

describe('AuthService', () => {
  it('should be defined', () => {
    const prisma = {} as PrismaService;
    const jwt = {} as JwtService;
    const config = {
      get: jest.fn().mockReturnValue('15m'),
    } as unknown as ConfigService;
    expect(
      new AuthService(prisma, jwt, config, {} as never, {} as never),
    ).toBeDefined();
  });
});

/* ------------------------------------------------------------------ */
/* Session + MFA hardening                                             */
/* ------------------------------------------------------------------ */
type Row = Record<string, any>;

function harness(userOverrides: Row = {}) {
  const jwt = new JwtService({
    secret: 'unit-test-secret-0123456789abcdef0123',
    signOptions: { expiresIn: '15m' },
  });
  const user: Row = {
    id: 'u1',
    email: 'staff@example.invalid',
    password: bcrypt.hashSync('correct-password', 4),
    firstName: 'S',
    lastName: 'T',
    role: 'ADMIN',
    tenantId: 't1',
    locationId: null,
    isActive: true,
    mfaEnabled: false,
    mfaSecretEnc: null,
    mfaPendingSecretEnc: null,
    mfaRecoveryHashes: [],
    mfaLastCounter: null,
    mfaEnrolledAt: null,
    ...userOverrides,
  };
  const tokens: Row[] = [];
  const audits: Row[] = [];
  const hooks: { afterTokenCreate?: () => void } = {};
  const matches = (t: Row, where: Row) =>
    (where.id === undefined || t.id === where.id) &&
    (where.userId === undefined || t.userId === where.userId) &&
    (where.tokenHash === undefined || t.tokenHash === where.tokenHash) &&
    (!('revokedAt' in where) || t.revokedAt === where.revokedAt);
  const prisma = {
    user: {
      findUnique: jest.fn(async ({ where }: Row) =>
        where.id === user.id ? { ...user } : null,
      ),
      findUniqueOrThrow: jest.fn(async () => ({ ...user })),
      findFirst: jest.fn(async ({ where }: Row) =>
        where.email === user.email &&
        (!where.tenant || where.tenant.slug === 'tenant-a')
          ? { ...user }
          : null,
      ),
      findMany: jest.fn(async ({ where }: Row) =>
        where.email === user.email ? [{ ...user }] : [],
      ),
      update: jest.fn(async ({ data }: Row) => {
        for (const [k, v] of Object.entries(data))
          user[k] = v === Prisma.DbNull ? null : v;
        return { ...user };
      }),
      updateMany: jest.fn(async ({ where, data }: Row) => {
        const lt = where.OR?.[1]?.mfaLastCounter?.lt;
        if (user.mfaLastCounter !== null && !(user.mfaLastCounter < lt))
          return { count: 0 };
        Object.assign(user, data);
        return { count: 1 };
      }),
      count: jest.fn(async () => 0),
    },
    // The atomic recovery-code spend: UPDATE … array_remove(…) WHERE id AND code = ANY(…).
    $executeRaw: jest.fn(
      async (_sql: TemplateStringsArray, h: string, id: string) => {
        if (id !== user.id || !user.mfaRecoveryHashes.includes(h)) return 0;
        user.mfaRecoveryHashes = user.mfaRecoveryHashes.filter(
          (x: string) => x !== h,
        );
        return 1;
      },
    ),
    refreshToken: {
      create: jest.fn(async ({ data }: Row) => {
        const row = {
          id: `rt${tokens.length + 1}`,
          revokedAt: null,
          createdAt: new Date(),
          ...data,
        };
        tokens.push(row);
        hooks.afterTokenCreate?.();
        return row;
      }),
      findUnique: jest.fn(async ({ where }: Row) => {
        const t = tokens.find((x) => x.tokenHash === where.tokenHash);
        return t ? { ...t, user: { ...user } } : null;
      }),
      update: jest.fn(async ({ where, data }: Row) => {
        const t = tokens.find((x) => x.id === where.id)!;
        Object.assign(t, data);
        return t;
      }),
      updateMany: jest.fn(async ({ where, data }: Row) => {
        const hit = tokens.filter((t) => matches(t, where));
        hit.forEach((t) => Object.assign(t, data));
        return { count: hit.length };
      }),
    },
    auditLog: {
      create: jest.fn(async ({ data }: Row) => {
        audits.push(data);
        return data;
      }),
    },
  };
  const config = {
    get: jest.fn((k: string) =>
      k === 'JWT_EXPIRES_IN'
        ? '15m'
        : k === 'JWT_REFRESH_EXPIRES_IN'
          ? '7d'
          : undefined,
    ),
  };
  const vault = {
    isReady: () => true,
    encrypt: (s: string) => ({ ciphertext: s, iv: 'iv', authTag: 'tag' }),
    decrypt: jest.fn((p: { ciphertext: string }) => p.ciphertext),
  };
  const counters = new Map<string, number>();
  const cache = {
    incrBy: jest.fn(async (k: string, by: number) => {
      counters.set(k, (counters.get(k) ?? 0) + by);
      return counters.get(k)!;
    }),
    getCounter: jest.fn(async (k: string) => counters.get(k) ?? 0),
    setJson: jest.fn(async (k: string, v: unknown) => {
      counters.set(k, Number(v));
    }),
  };
  const svc = new AuthService(
    prisma as never,
    jwt,
    config as never,
    vault as never,
    cache as never,
  );
  const sha = (raw: string) =>
    crypto.createHash('sha256').update(raw).digest('hex');
  const seedToken = (raw: string, createdAt: Date) =>
    tokens.push({
      id: `seed-${raw}`,
      userId: user.id,
      tokenHash: sha(raw),
      expiresAt: new Date(Date.now() + 86_400_000),
      revokedAt: null,
      createdAt,
    });
  const live = () => tokens.filter((t) => !t.revokedAt);
  const amrOf = (access: string) => jwt.decode<{ amr: string[] }>(access).amr;
  return {
    svc,
    jwt,
    prisma,
    vault,
    user,
    tokens,
    audits,
    hooks,
    counters,
    cache,
    sha,
    seedToken,
    live,
    amrOf,
  };
}

/** A user who is already enrolled, with a known secret. */
function enrolled(extra: Row = {}) {
  const secret = generateSecret();
  const h = harness({
    mfaEnabled: true,
    mfaSecretEnc: { ciphertext: secret, iv: 'iv', authTag: 'tag' },
    mfaEnrolledAt: new Date(Date.now() - 3_600_000),
    ...extra,
  });
  return { ...h, secret };
}

const tooMany = (p: Promise<unknown>) =>
  expect(p).rejects.toMatchObject({ status: 429 });

describe('AuthService: a pre-MFA session is never upgraded to an OTP session', () => {
  it('confirmMfa revokes every existing refresh token and returns one fresh OTP pair', async () => {
    const h = harness();
    h.seedToken('old-device-a', new Date(Date.now() - 60_000));
    h.seedToken('old-device-b', new Date(Date.now() - 30_000));
    const { secret } = await h.svc.setupMfa('u1');
    const out = await h.svc.confirmMfa('u1', totp(secret));

    expect(out.enabled).toBe(true);
    expect(h.amrOf(out.access_token)).toEqual(['pwd', 'otp']);
    expect(h.live().map((t) => t.tokenHash)).toEqual([
      h.sha(out.refresh_token),
    ]);
    await expect(h.svc.refresh('old-device-a')).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(h.audits.map((a) => a.action)).toContain('auth.mfa.enrolled');
    expect(
      h.audits.find((a) => a.action === 'auth.mfa.enrolled')?.metadata,
    ).toEqual({ revokedSessions: 2 });
  });

  it('the pair issued by confirmMfa refreshes as an OTP session', async () => {
    const h = harness();
    const { secret } = await h.svc.setupMfa('u1');
    const out = await h.svc.confirmMfa('u1', totp(secret));
    const next = await h.svc.refresh(out.refresh_token);
    expect(h.amrOf(next.access_token)).toEqual(['pwd', 'otp']);
  });

  it('a refresh token older than the enrolment is refused even if it was never revoked', async () => {
    const h = enrolled();
    h.seedToken('pre-enrolment', new Date(h.user.mfaEnrolledAt - 1));
    await expect(h.svc.refresh('pre-enrolment')).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(h.live()).toHaveLength(0);
  });

  it('an MFA user with no enrolment timestamp never gets an OTP session from refresh', async () => {
    const h = enrolled({ mfaEnrolledAt: null });
    h.seedToken('unknown-age', new Date());
    await expect(h.svc.refresh('unknown-age')).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('a user without MFA refreshes as a password-only session', async () => {
    const h = harness();
    h.seedToken('plain', new Date());
    const next = await h.svc.refresh('plain');
    expect(h.amrOf(next.access_token)).toEqual(['pwd']);
    expect(next.mfa_enrollment_required).toBe(false);
  });

  it('a refresh token is redeemable once, even when two requests race', async () => {
    const h = harness();
    h.seedToken('raced', new Date());
    const results = await Promise.allSettled([
      h.svc.refresh('raced'),
      h.svc.refresh('raced'),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(h.live()).toHaveLength(1);
  });

  it('enrolment completing while a refresh is in flight does not leave a password-only session', async () => {
    const h = harness();
    h.seedToken('in-flight', new Date());
    h.hooks.afterTokenCreate = () => {
      h.user.mfaEnabled = true;
      h.user.mfaEnrolledAt = new Date(Date.now() - 1);
    };
    await expect(h.svc.refresh('in-flight')).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(h.live()).toHaveLength(0);
  });
});

describe('AuthService: replacing an enrolled authenticator needs the current factor', () => {
  it('first enrolment needs no code', async () => {
    const h = harness();
    await expect(h.svc.setupMfa('u1')).resolves.toHaveProperty('secret');
  });

  it('refuses setup for an enrolled user without a code, and keeps the active secret', async () => {
    const h = enrolled();
    await expect(h.svc.setupMfa('u1')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(h.user.mfaPendingSecretEnc).toBeNull();
  });

  it('refuses a wrong current code and audits the failure', async () => {
    const h = enrolled();
    await expect(h.svc.setupMfa('u1', '000000')).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(h.user.mfaPendingSecretEnc).toBeNull();
    expect(h.audits.map((a) => a.action)).toContain('auth.mfa.reenroll_denied');
  });

  it('accepts the current TOTP, audits it, and re-enrolment revokes every session', async () => {
    const h = enrolled();
    h.seedToken('otp-session', new Date());
    const { secret: next } = await h.svc.setupMfa('u1', totp(h.secret));
    expect(next).not.toBe(h.secret);
    expect(h.audits.map((a) => a.action)).toContain(
      'auth.mfa.reenroll_started',
    );
    const out = await h.svc.confirmMfa('u1', totp(next));
    expect(h.user.mfaSecretEnc.ciphertext).toBe(next);
    expect(h.audits.map((a) => a.action)).toContain('auth.mfa.reenrolled');
    expect(h.live().map((t) => t.tokenHash)).toEqual([
      h.sha(out.refresh_token),
    ]);
  });

  it('the current TOTP used to authorise re-enrolment cannot be replayed', async () => {
    const h = enrolled();
    const code = totp(h.secret);
    await h.svc.setupMfa('u1', code);
    await expect(h.svc.setupMfa('u1', code)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('accepts a recovery code once', async () => {
    const h = enrolled();
    const rc = 'abcde-12345';
    h.user.mfaRecoveryHashes = [h.sha(`amqur-recovery:${rc.replace('-', '')}`)];
    await expect(h.svc.setupMfa('u1', rc)).resolves.toHaveProperty('secret');
    expect(h.user.mfaRecoveryHashes).toEqual([]);
    await expect(h.svc.setupMfa('u1', rc)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('confirm refuses a pending secret that was not authorised by the current factor', async () => {
    const h = enrolled();
    const planted = generateSecret();
    h.user.mfaPendingSecretEnc = {
      ciphertext: planted,
      iv: 'iv',
      authTag: 'tag',
    };
    await expect(h.svc.confirmMfa('u1', totp(planted))).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(h.user.mfaSecretEnc.ciphertext).toBe(h.secret);
  });
});

describe('clientNetwork', () => {
  it('keeps IPv4 as is and reduces IPv6 to its /64', () => {
    expect(clientNetwork('203.0.113.9')).toBe('203.0.113.9');
    expect(clientNetwork('::ffff:203.0.113.9')).toBe('203.0.113.9');
    expect(clientNetwork('2001:db8:12:3400:aaaa:bbbb:cccc:dddd')).toBe(
      '2001:db8:12:3400::/64',
    );
    expect(clientNetwork('2001:0DB8:0012:3400::1')).toBe(
      '2001:db8:12:3400::/64',
    );
    expect(clientNetwork('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(clientNetwork('::1')).toBe('0:0:0:0::/64');
    expect(clientNetwork('fe80::1%eth0')).toBe('fe80:0:0:0::/64');
    expect(clientNetwork('')).toBe('unknown');
    expect(clientNetwork('unknown')).toBe('unknown');
  });
});

/** The module object the service calls through (an `import *` namespace cannot be spied on). */
const bcryptModule = jest.requireActual<typeof import('bcryptjs')>('bcryptjs');

describe('AuthService: sign-in attempt limits', () => {
  const login = (
    h: ReturnType<typeof harness>,
    password: string,
    opts: { email?: string; ip?: string; tenantSlug?: string } = {},
  ) =>
    h.svc.login(
      {
        email: opts.email ?? 'staff@example.invalid',
        password,
        ...(opts.tenantSlug && { tenantSlug: opts.tenantSlug }),
      } as never,
      opts.ip,
    );
  const outcome = (p: Promise<unknown>) =>
    p.then(
      () => 'ok',
      (e) => `${e.getStatus()} ${e.message}`,
    );
  const WRONG = '401 Invalid credentials';

  it('5 failures from one client network lock it, answered exactly like a wrong password', async () => {
    const h = harness();
    for (let i = 0; i < 5; i++)
      expect(await outcome(login(h, 'wrong-password'))).toBe(WRONG);
    const compare = jest.spyOn(bcryptModule, 'compare');
    try {
      expect(await outcome(login(h, 'correct-password'))).toBe(WRONG);
      expect(compare).not.toHaveBeenCalled();
    } finally {
      compare.mockRestore();
    }
    expect(h.audits.map((a) => a.action)).toContain('auth.lockout');
  });

  it('does not lock below the threshold', async () => {
    const h = harness();
    for (let i = 0; i < 4; i++)
      expect(await outcome(login(h, 'wrong-password'))).toBe(WRONG);
    expect(await outcome(login(h, 'correct-password'))).toBe('ok');
  });

  it('unknown account, wrong password and locked network are indistinguishable; only the account cap answers 429', async () => {
    const known = harness();
    const unknown = harness();
    const seen = async (h: ReturnType<typeof harness>, email: string) => {
      const out: string[] = [];
      for (let i = 0; i < 8; i++)
        out.push(await outcome(login(h, 'wrong-password', { email })));
      return out;
    };
    const a = await seen(known, 'staff@example.invalid');
    expect(a).toEqual(Array(8).fill(WRONG));
    expect(await seen(unknown, 'nobody@example.invalid')).toEqual(a);
    // Nothing is written to the audit trail for an address with no account.
    expect(unknown.audits).toHaveLength(0);
  });

  it('counts per (tenant, e-mail): case-insensitive, shared with and without tenantSlug, nothing readable in the keys', async () => {
    const h = harness();
    for (let i = 0; i < 3; i++)
      await outcome(
        login(h, 'wrong-password', {
          email: 'Staff@Example.invalid',
          ip: '203.0.113.9',
        }),
      );
    for (let i = 0; i < 2; i++)
      await outcome(
        login(h, 'wrong-password', {
          tenantSlug: 'tenant-a',
          ip: '203.0.113.9',
        }),
      );
    expect(
      await outcome(login(h, 'correct-password', { ip: '203.0.113.9' })),
    ).toBe(WRONG);
    for (const key of h.counters.keys())
      expect(key).toMatch(/^auth:fail:login:[0-9a-f]{64}(:[0-9a-f]{64})?$/);
  });

  it('the lock is per client network: another network still signs in; an IPv6 /64 is one network', async () => {
    const h = harness();
    for (let i = 0; i < 5; i++)
      await outcome(
        login(h, 'wrong-password', { ip: `2001:db8:1:2:${i}::${i + 1}` }),
      );
    expect(
      await outcome(
        login(h, 'correct-password', { ip: '2001:db8:1:2:ffff::9' }),
      ),
    ).toBe(WRONG);
    expect(
      await outcome(login(h, 'correct-password', { ip: '2001:db8:1:3::9' })),
    ).toBe('ok');
    expect(
      await outcome(login(h, 'correct-password', { ip: '198.51.100.7' })),
    ).toBe('ok');
  });

  it('a success clears only its own network counter; the account-wide counter keeps the failures', async () => {
    const h = harness();
    const accountKey = () =>
      [...h.counters.keys()].find((k) => k.split(':').length === 4)!;
    for (let round = 1; round <= 3; round++) {
      for (let i = 0; i < 4; i++)
        expect(
          await outcome(login(h, 'wrong-password', { ip: '203.0.113.9' })),
        ).toBe(WRONG);
      // Failures from a second network are untouched by the first network's success.
      await outcome(login(h, 'wrong-password', { ip: '198.51.100.7' }));
      expect(
        await outcome(login(h, 'correct-password', { ip: '203.0.113.9' })),
      ).toBe('ok');
      expect(h.counters.get(accountKey())).toBe(round * 5);
    }
    const clientKeys = [...h.counters.entries()].filter(
      ([k]) => k.split(':').length === 5,
    );
    expect(clientKeys.map(([, v]) => v).sort()).toEqual([0, 3]);
  });

  it('30 failures on an account from anywhere: 429 for everyone, even with the right password, without delaying', async () => {
    const h = harness();
    const timers = jest.spyOn(global, 'setTimeout');
    try {
      for (let i = 0; i < 30; i++)
        expect(
          await outcome(login(h, 'wrong-password', { ip: `203.0.113.${i}` })),
        ).toBe(WRONG);
      expect(
        await outcome(login(h, 'correct-password', { ip: '198.51.100.7' })),
      ).toBe('429 Too many attempts — try again later');
      expect(timers).not.toHaveBeenCalled();
    } finally {
      timers.mockRestore();
    }
  });

  it('the account cap is not reset by a success', async () => {
    const h = harness();
    for (let i = 0; i < 29; i++)
      await outcome(login(h, 'wrong-password', { ip: `203.0.113.${i}` }));
    expect(
      await outcome(login(h, 'correct-password', { ip: '198.51.100.7' })),
    ).toBe('ok');
    await outcome(login(h, 'wrong-password', { ip: '192.0.2.1' }));
    expect(
      (
        await outcome(login(h, 'correct-password', { ip: '198.51.100.7' }))
      ).slice(0, 3),
    ).toBe('429');
  });

  it("attempts against another tenant never touch this tenant's counters", async () => {
    const h = harness();
    for (let i = 0; i < 40; i++)
      await outcome(
        login(h, 'wrong-password', {
          tenantSlug: 'another-tenant',
          ip: '203.0.113.9',
        }),
      );
    // Same e-mail, same network, the real tenant: unaffected (with and without the slug).
    expect(
      await outcome(
        login(h, 'correct-password', {
          tenantSlug: 'tenant-a',
          ip: '203.0.113.9',
        }),
      ),
    ).toBe('ok');
    expect(
      await outcome(login(h, 'correct-password', { ip: '203.0.113.9' })),
    ).toBe('ok');
  });

  it('parallel guesses cannot slip past the limit: the attempt is reserved before the password check', async () => {
    const h = harness();
    const compare = jest.spyOn(bcryptModule, 'compare');
    try {
      const results = await Promise.all(
        Array.from({ length: 20 }, () => outcome(login(h, 'wrong-password'))),
      );
      expect(results).toEqual(Array(20).fill(WRONG));
      expect(compare).toHaveBeenCalledTimes(5);
    } finally {
      compare.mockRestore();
    }
  });
});

describe('AuthService: MFA code limits (per user, whatever the client address)', () => {
  const challenge = async (h: ReturnType<typeof enrolled>, ip?: string) =>
    (
      (await h.svc.login(
        {
          email: 'staff@example.invalid',
          password: 'correct-password',
        } as never,
        ip,
      )) as unknown as { mfa_token: string }
    ).mfa_token;
  const userKey = 'auth:fail:mfa:u1';

  it('5 failed codes lock MFA for the user until the window expires, across challenges and addresses', async () => {
    const h = enrolled();
    const first = await challenge(h, '203.0.113.9');
    for (let i = 0; i < 3; i++)
      await expect(h.svc.verifyMfa(first, '000000')).rejects.toThrow(
        'Invalid code',
      );
    const second = await challenge(h, '198.51.100.7');
    for (let i = 0; i < 2; i++)
      await expect(h.svc.verifyMfa(second, '000000')).rejects.toThrow(
        'Invalid code',
      );
    await tooMany(
      h.svc.verifyMfa(await challenge(h, '192.0.2.1'), totp(h.secret)),
    );
    expect(h.audits.map((a) => a.action)).toContain('auth.lockout');
    expect(h.cache.incrBy).toHaveBeenCalledWith(userKey, 1, 900);
  });

  it('a challenge is dead after 5 misses, even for the right code', async () => {
    const h = enrolled();
    const t = await challenge(h);
    for (let i = 0; i < 5; i++)
      await expect(h.svc.verifyMfa(t, '000000')).rejects.toThrow(
        'Invalid code',
      );
    // Even if the user's own window had expired, this challenge stays dead.
    h.counters.delete(userKey);
    await expect(h.svc.verifyMfa(t, totp(h.secret))).rejects.toThrow(
      /sign in again/,
    );
    await expect(
      h.svc.verifyMfa(await challenge(h), totp(h.secret)),
    ).resolves.toHaveProperty('access_token');
  });

  it('a correct code does not wipe earlier failures', async () => {
    const h = enrolled();
    const t = await challenge(h);
    for (let i = 0; i < 4; i++)
      await h.svc.verifyMfa(t, '000000').catch(() => undefined);
    await expect(h.svc.verifyMfa(t, totp(h.secret))).resolves.toHaveProperty(
      'access_token',
    );
    expect(h.counters.get(userKey)).toBe(4);
    const next = await challenge(h);
    await expect(h.svc.verifyMfa(next, '000000')).rejects.toThrow(
      'Invalid code',
    );
    await tooMany(h.svc.verifyMfa(next, '000000'));
  });

  it('parallel wrong codes: only the allowed number are even checked', async () => {
    const h = enrolled();
    const t = await challenge(h);
    h.vault.decrypt.mockClear();
    const results = await Promise.allSettled(
      Array.from({ length: 12 }, () => h.svc.verifyMfa(t, '000000')),
    );
    expect(results.every((r) => r.status === 'rejected')).toBe(true);
    expect(h.vault.decrypt).toHaveBeenCalledTimes(5);
  });

  it('wrong current codes on re-enrolment count toward the same lock', async () => {
    const h = enrolled();
    for (let i = 0; i < 5; i++)
      await h.svc.setupMfa('u1', '000000').catch(() => undefined);
    await tooMany(h.svc.setupMfa('u1', totp(h.secret)));
    await tooMany(h.svc.verifyMfa(await challenge(h), totp(h.secret)));
  });
});

describe('AuthService: a recovery code is spent atomically', () => {
  const rc = 'abcde-12345';
  function withRecovery() {
    const h = enrolled();
    h.user.mfaRecoveryHashes = [
      h.sha(`amqur-recovery:${rc.replace('-', '')}`),
      'another-hash',
    ];
    return h;
  }
  const challengeFor = async (h: ReturnType<typeof enrolled>) =>
    (
      (await h.svc.login({
        email: 'staff@example.invalid',
        password: 'correct-password',
      } as never)) as unknown as { mfa_token: string }
    ).mfa_token;

  it('two parallel sign-ins with the same recovery code: exactly one succeeds', async () => {
    const h = withRecovery();
    const [a, b] = [await challengeFor(h), await challengeFor(h)];
    const results = await Promise.allSettled([
      h.svc.verifyMfa(a, rc),
      h.svc.verifyMfa(b, rc),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((r) => r.status === 'rejected')).toMatchObject({
      reason: { message: 'Invalid code' },
    });
    expect(h.user.mfaRecoveryHashes).toEqual(['another-hash']);
    expect(
      h.audits.filter((x) => x.action === 'auth.mfa.recovery_code_used'),
    ).toHaveLength(1);
  });

  it('the spend is one database statement, never a write-back of a list read earlier', async () => {
    const h = withRecovery();
    await h.svc.verifyMfa(await challengeFor(h), rc);
    expect(h.prisma.$executeRaw).toHaveBeenCalledTimes(1);
    const [sql, ...params] = h.prisma.$executeRaw.mock.calls[0] as unknown as [
      TemplateStringsArray,
      ...string[],
    ];
    expect(sql.join('?')).toMatch(
      /array_remove\("mfaRecoveryHashes", \?::text\)[\s\S]*= ANY\("mfaRecoveryHashes"\)/,
    );
    const hash = h.sha(`amqur-recovery:${rc.replace('-', '')}`);
    expect(params).toEqual([hash, 'u1', hash]);
    for (const call of h.prisma.user.update.mock.calls)
      expect(call[0].data).not.toHaveProperty('mfaRecoveryHashes');
  });

  it('a code another request spent between read and write is refused', async () => {
    const h = withRecovery();
    h.prisma.$executeRaw.mockResolvedValueOnce(0);
    await expect(h.svc.verifyMfa(await challengeFor(h), rc)).rejects.toThrow(
      'Invalid code',
    );
  });
});
