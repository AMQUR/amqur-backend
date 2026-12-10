import { AuthService } from './auth.service';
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
        where.email === user.email ? { ...user } : null,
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
  const sleep = jest
    .spyOn(svc as never as { sleep: (ms: number) => Promise<void> }, 'sleep')
    .mockResolvedValue(undefined);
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
    sleep,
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
      h.audits.find((a) => a.action === 'auth.mfa.enrolled').metadata,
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

describe('AuthService: per-account lockout', () => {
  const login = (
    h: ReturnType<typeof harness>,
    password: string,
    email?: string,
    ip?: string,
  ) =>
    h.svc.login(
      {
        email: email ?? 'staff@example.invalid',
        password,
      } as never,
      ip,
    );

  it('locks password login after 5 failures, even for the correct password', async () => {
    const h = harness();
    for (let i = 0; i < 5; i++)
      await expect(login(h, 'wrong-password')).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
    await tooMany(login(h, 'correct-password'));
    expect(h.audits.map((a) => a.action)).toContain('auth.lockout');
  });

  it('does not lock below the threshold', async () => {
    const h = harness();
    for (let i = 0; i < 4; i++)
      await expect(login(h, 'wrong-password')).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
    await expect(login(h, 'correct-password')).resolves.toHaveProperty(
      'access_token',
    );
  });

  it('answers the same for an address with no account, so lockout cannot be used to find accounts', async () => {
    const known = harness();
    const unknown = harness();
    const seen = async (h: ReturnType<typeof harness>, email: string) => {
      const out: Array<[number, string]> = [];
      for (let i = 0; i < 7; i++)
        await login(h, 'wrong-password', email).catch((e) =>
          out.push([e.getStatus(), e.message]),
        );
      return out;
    };
    expect(await seen(unknown, 'nobody@example.invalid')).toEqual(
      await seen(known, 'staff@example.invalid'),
    );
    // Nothing is written to the audit trail for an address with no account.
    expect(unknown.audits).toHaveLength(0);
  });

  it('counts per address (case-insensitive, with or without tenantSlug) and never stores the address', async () => {
    const h = harness();
    for (let i = 0; i < 3; i++)
      await login(h, 'wrong-password', 'Staff@Example.invalid').catch(
        () => undefined,
      );
    for (let i = 0; i < 2; i++)
      await h.svc
        .login({
          email: 'staff@example.invalid',
          password: 'wrong-password',
          tenantSlug: 'tenant-a',
        } as never)
        .catch(() => undefined);
    await tooMany(login(h, 'correct-password'));
    for (const key of h.counters.keys())
      expect(key.toLowerCase()).not.toContain('staff');
    // Another address is unaffected.
    await expect(
      login(h, 'wrong-password', 'other@example.invalid'),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  const challenge = async (h: ReturnType<typeof enrolled>) =>
    (
      (await login(h, 'correct-password')) as unknown as {
        mfa_token: string;
      }
    ).mfa_token;

  it('an MFA challenge dies after 3 wrong codes, even for the right code', async () => {
    const h = enrolled();
    const mfaToken = await challenge(h);
    for (let i = 0; i < 3; i++)
      await expect(h.svc.verifyMfa(mfaToken, '000000')).rejects.toThrow(
        'Invalid code',
      );
    await expect(h.svc.verifyMfa(mfaToken, totp(h.secret))).rejects.toThrow(
      /sign in again/,
    );
    // A fresh challenge still works while the account is under its limit.
    await expect(
      h.svc.verifyMfa(await challenge(h), totp(h.secret)),
    ).resolves.toHaveProperty('access_token');
  });

  it('locks MFA verification for the account after 5 wrong codes across challenges', async () => {
    const h = enrolled();
    const first = await challenge(h);
    for (let i = 0; i < 3; i++)
      await h.svc.verifyMfa(first, '000000').catch(() => undefined);
    const second = await challenge(h);
    for (let i = 0; i < 2; i++)
      await h.svc.verifyMfa(second, '000000').catch(() => undefined);
    await tooMany(h.svc.verifyMfa(await challenge(h), totp(h.secret)));
    expect(h.audits.map((a) => a.action)).toContain('auth.lockout');
  });

  it('wrong current codes on re-enrolment count toward the same MFA lock', async () => {
    const h = enrolled();
    for (let i = 0; i < 5; i++)
      await h.svc.setupMfa('u1', '000000').catch(() => undefined);
    await tooMany(h.svc.setupMfa('u1', totp(h.secret)));
  });

  it('the lock is per client address: failures elsewhere do not lock the owner out', async () => {
    const h = harness();
    for (let i = 0; i < 6; i++)
      await login(h, 'wrong-password', undefined, '203.0.113.9').catch(
        () => undefined,
      );
    await tooMany(login(h, 'correct-password', undefined, '203.0.113.9'));
    await expect(
      login(h, 'correct-password', undefined, '198.51.100.7'),
    ).resolves.toHaveProperty('access_token');
    for (const key of h.counters.keys())
      expect(key).not.toMatch(/203\.0\.113|198\.51\.100/);
  });

  it('a successful sign-in resets the counters', async () => {
    const h = harness();
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < 4; i++)
        await expect(login(h, 'wrong-password')).rejects.toBeInstanceOf(
          UnauthorizedException,
        );
      await expect(login(h, 'correct-password')).resolves.toHaveProperty(
        'access_token',
      );
    }
  });

  it('parallel guesses cannot slip past the limit: the attempt is reserved before the check', async () => {
    const h = harness();
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, () => login(h, 'wrong-password')),
    );
    const statuses = results.map(
      (r) => (r as PromiseRejectedResult).reason.getStatus() as number,
    );
    expect(statuses.filter((x) => x === 401)).toHaveLength(5);
    expect(statuses.filter((x) => x === 429)).toHaveLength(15);
    expect(h.prisma.user.findMany).toHaveBeenCalledTimes(5);
  });

  it('many addresses guessing one account slow it down but never lock its owner out', async () => {
    const h = harness();
    for (let i = 0; i < 14; i++)
      await expect(
        login(h, 'wrong-password', undefined, `203.0.113.${i}`),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    // Attempts 11..14 across all addresses were delayed, progressively and bounded.
    expect(h.sleep.mock.calls.map((c) => c[0])).toEqual([250, 500, 750, 1000]);
    await expect(
      login(h, 'correct-password', undefined, '198.51.100.7'),
    ).resolves.toHaveProperty('access_token');
    h.sleep.mockClear();
    for (let i = 0; i < 40; i++)
      await login(h, 'wrong-password', undefined, `192.0.2.${i}`).catch(
        () => undefined,
      );
    expect(Math.max(...h.sleep.mock.calls.map((c) => c[0]))).toBe(3000);
  });

  it('the MFA lock is per client address, and a correct code resets it', async () => {
    const h = enrolled();
    for (let round = 0; round < 2; round++) {
      const t = await challenge(h);
      for (let i = 0; i < 3; i++)
        await h.svc
          .verifyMfa(t, '000000', '203.0.113.9')
          .catch(() => undefined);
    }
    await tooMany(
      h.svc.verifyMfa(await challenge(h), totp(h.secret), '203.0.113.9'),
    );
    await expect(
      h.svc.verifyMfa(await challenge(h), totp(h.secret), '198.51.100.7'),
    ).resolves.toHaveProperty('access_token');
    // The success cleared the account's MFA counters for that client.
    const t = await challenge(h);
    for (let i = 0; i < 3; i++)
      await expect(
        h.svc.verifyMfa(t, '000000', '198.51.100.7'),
      ).rejects.toThrow('Invalid code');
  });

  it('parallel wrong codes on one challenge: only the allowed number are even checked', async () => {
    const h = enrolled();
    const t = await challenge(h);
    h.vault.decrypt.mockClear();
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () => h.svc.verifyMfa(t, '000000')),
    );
    expect(results.every((r) => r.status === 'rejected')).toBe(true);
    expect(h.vault.decrypt).toHaveBeenCalledTimes(3);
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
