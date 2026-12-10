import {
  Injectable,
  UnauthorizedException,
  ForbiddenException,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcryptjs';
import * as crypto from 'crypto';
import { LoginDto } from './dto/login.dto';
import { RegisterDto } from './dto/register.dto';
import { Prisma, Role } from '@prisma/client';
import { SecretVaultService } from '../integrations/core/secret-vault.service';
import { generateSecret, otpauthUri, verifyTotp } from './totp';
import { ConfigCacheService } from '../cache/config-cache.service';

/**
 * Attempt limits. Counters live in the shared cache (Redis when configured) and are bumped
 * BEFORE the credential is checked, so parallel requests cannot all slip under the limit.
 *
 * The hard lock is per (account, client address): knowing a staff e-mail is not enough to lock
 * its owner out from elsewhere. Across all addresses an account is only slowed down.
 */
const LOCK_WINDOW_SECONDS = 15 * 60;
const LOCK_MAX_FAILURES = 5;
/** Account-wide attempts in the window before answers are delayed, and how much. */
const SLOWDOWN_AFTER = 10;
const SLOWDOWN_STEP_MS = 250;
const SLOWDOWN_MAX_MS = 3000;
/** Wrong codes one MFA challenge survives before a new sign-in is required. */
const MFA_CHALLENGE_MAX_MISSES = 3;
const MFA_CHALLENGE_TTL_SECONDS = 5 * 60;

type EncryptedSecret = { ciphertext: string; iv: string; authTag: string };

/** Roles that must complete MFA before using staff APIs (env STAFF_MFA_REQUIRED_ROLES). */
export function mfaRequiredRoles(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const raw = env.STAFF_MFA_REQUIRED_ROLES;
  if (raw !== undefined)
    return raw
      .split(',')
      .map((r) => r.trim())
      .filter(Boolean);
  return env.NODE_ENV === 'production' ? ['SUPER_ADMIN', 'ADMIN'] : [];
}

type SafeUser = {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  role: Role;
  tenantId: string;
  locationId: string | null;
  createdAt?: Date;
  updatedAt?: Date;
};

@Injectable()
export class AuthService {
  constructor(
    private prisma: PrismaService,
    private jwt: JwtService,
    private config: ConfigService,
    private vault: SecretVaultService,
    private cache: ConfigCacheService,
  ) {}

  /** Same answer whether or not the account exists, and whatever was submitted. */
  private tooManyAttempts(): HttpException {
    return new HttpException(
      'Too many attempts — try again later',
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }

  /** Test seam: the progressive delay. */
  protected sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Counter keys for one subject (an e-mail address, or a user id for MFA) seen from one client
   * address. Digests only: no e-mail or IP address is stored in the cache.
   */
  private attemptKeys(kind: 'login' | 'mfa', subject: string, ip: string) {
    const account = `auth:fail:${kind}:${this.hashToken(subject)}`;
    return { account, client: `${account}:${this.hashToken(ip)}` };
  }

  /**
   * Reserves one attempt, atomically, before anything is verified. Throws 429 when this client
   * has used its attempts for the subject; slows the answer when the subject is under attack
   * from many addresses. Returns the attempt number for this client.
   */
  private async reserveAttempt(keys: {
    account: string;
    client: string;
  }): Promise<number> {
    const [mine, all] = await Promise.all([
      this.cache.incrBy(keys.client, 1, LOCK_WINDOW_SECONDS),
      this.cache.incrBy(keys.account, 1, LOCK_WINDOW_SECONDS),
    ]);
    if (mine > LOCK_MAX_FAILURES) throw this.tooManyAttempts();
    if (all > SLOWDOWN_AFTER)
      await this.sleep(
        Math.min(SLOWDOWN_MAX_MS, (all - SLOWDOWN_AFTER) * SLOWDOWN_STEP_MS),
      );
    return mine;
  }

  /** A success clears both counters (a 1-second zero replaces the running count). */
  private async clearAttempts(keys: {
    account: string;
    client: string;
  }): Promise<void> {
    await Promise.all([
      this.cache.setJson(keys.client, 0, 1),
      this.cache.setJson(keys.account, 0, 1),
    ]);
  }

  /** Audit entry when a client's last allowed attempt on a known account has failed. */
  private async auditLockout(
    attempt: number,
    kind: 'login' | 'mfa',
    user?: { id: string; tenantId: string } | null,
  ): Promise<void> {
    if (attempt !== LOCK_MAX_FAILURES || !user) return;
    try {
      await this.prisma.auditLog.create({
        data: {
          tenantId: user.tenantId,
          userId: user.id,
          action: 'auth.lockout',
          resource: 'User',
          resourceId: user.id,
          metadata: { kind, windowSeconds: LOCK_WINDOW_SECONDS },
        },
      });
    } catch {
      /* never affect the sign-in outcome */
    }
  }

  private sanitizeUser(user: {
    id: string;
    email: string;
    firstName: string;
    lastName: string;
    role: Role;
    tenantId: string;
    locationId: string | null;
    createdAt?: Date;
    updatedAt?: Date;
    password?: string;
  }): SafeUser {
    const { password: _password, ...safeUser } = user;
    return safeUser;
  }

  private buildAccessToken(
    user: {
      id: string;
      tenantId: string;
      locationId: string | null;
      role: Role;
    },
    amr: string[] = ['pwd'],
  ) {
    const expiresIn = this.config.get<string>('JWT_EXPIRES_IN') ?? '15m';
    return this.jwt.sign(
      {
        sub: user.id,
        tenantId: user.tenantId,
        locationId: user.locationId,
        role: user.role,
        typ: 'access',
        amr,
      },
      {
        // Nest JWT typings expect ms.StringValue; env strings like "15m" are valid at runtime
        expiresIn: expiresIn as
          | `${number}m`
          | `${number}d`
          | `${number}h`
          | `${number}s`,
      },
    );
  }

  private hashToken(raw: string): string {
    return crypto.createHash('sha256').update(raw).digest('hex');
  }

  private async issueRefreshToken(userId: string): Promise<string> {
    const raw = crypto.randomBytes(48).toString('hex');
    const tokenHash = this.hashToken(raw);
    const expiresIn = this.config.get<string>('JWT_REFRESH_EXPIRES_IN') ?? '7d';
    const days = expiresIn.endsWith('d') ? parseInt(expiresIn, 10) || 7 : 7;
    const expiresAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000);

    // createdAt is set here (not by the database default) so it is comparable with
    // User.mfaEnrolledAt, which is also stamped by this process.
    await this.prisma.refreshToken.create({
      data: { userId, tokenHash, expiresAt, createdAt: new Date() },
    });

    return raw;
  }

  private async tokensFor(
    user: {
      id: string;
      email: string;
      firstName: string;
      lastName: string;
      role: Role;
      tenantId: string;
      locationId: string | null;
      mfaEnabled?: boolean;
    },
    amr: string[] = ['pwd'],
  ) {
    const access_token = this.buildAccessToken(user, amr);
    const refresh_token = await this.issueRefreshToken(user.id);
    return {
      access_token,
      refresh_token,
      token_type: 'Bearer',
      expires_in: this.config.get<string>('JWT_EXPIRES_IN') ?? '15m',
      user: this.sanitizeUser(user),
      mfa_enrollment_required:
        !user.mfaEnabled && mfaRequiredRoles().includes(user.role),
    };
  }

  /**
   * Staff-only registration. Caller must already be SUPER_ADMIN or ADMIN
   * for the target tenant (enforced by controller + RolesGuard).
   */
  async register(dto: RegisterDto, actor: { role: string; tenantId: string }) {
    if (actor.role !== 'SUPER_ADMIN' && actor.tenantId !== dto.tenantId) {
      throw new ForbiddenException('Cannot register users for another tenant');
    }

    const email = dto.email.toLowerCase();
    const existing = await this.prisma.user.findUnique({
      where: {
        tenantId_email: { tenantId: dto.tenantId, email },
      },
    });

    if (existing) {
      throw new UnauthorizedException('User already exists');
    }

    const tenant = await this.prisma.tenant.findUnique({
      where: { id: dto.tenantId },
    });
    if (!tenant) {
      throw new UnauthorizedException('Tenant not found');
    }

    if (dto.locationId) {
      const location = await this.prisma.location.findFirst({
        where: { id: dto.locationId, tenantId: dto.tenantId },
      });
      if (!location) {
        throw new UnauthorizedException('Location not found for tenant');
      }
    }

    const role =
      actor.role === 'SUPER_ADMIN'
        ? ((dto.role as Role | undefined) ?? Role.STAFF)
        : Role.STAFF;

    // Non-super-admins cannot create SUPER_ADMIN
    if (actor.role !== 'SUPER_ADMIN' && role === Role.SUPER_ADMIN) {
      throw new ForbiddenException('Cannot assign SUPER_ADMIN');
    }

    const hashedPassword = await bcrypt.hash(dto.password, 12);

    const user = await this.prisma.user.create({
      data: {
        email,
        password: hashedPassword,
        firstName: dto.firstName,
        lastName: dto.lastName,
        tenantId: dto.tenantId,
        role,
        ...(dto.locationId && { locationId: dto.locationId }),
      },
    });

    await this.prisma.auditLog.create({
      data: {
        tenantId: dto.tenantId,
        userId: actor.role === 'SUPER_ADMIN' ? undefined : undefined,
        action: 'user.register',
        resource: 'User',
        resourceId: user.id,
        metadata: { email, role },
      },
    });

    return { user: this.sanitizeUser(user) };
  }

  /**
   * One-time ops bootstrap: create platform SUPER_ADMIN (+ optional seed tenant).
   * Protected by BOOTSTRAP_SECRET in the request body (not JWT).
   * Becomes unavailable after any SUPER_ADMIN exists, or when BOOTSTRAP_SECRET is unset.
   */
  async bootstrap(input: {
    secret: string;
    tenantName: string;
    tenantSlug: string;
    email: string;
    password: string;
    firstName: string;
    lastName: string;
  }) {
    const expected = this.config.get<string>('BOOTSTRAP_SECRET');
    if (!expected || expected.length < 16) {
      throw new ForbiddenException('Bootstrap is disabled');
    }

    const existingSuperAdmin = await this.prisma.user.count({
      where: { role: Role.SUPER_ADMIN },
    });
    if (existingSuperAdmin > 0) {
      throw new ForbiddenException(
        'Bootstrap is unavailable after platform initialization',
      );
    }

    // Constant-time: digests have equal length whatever was submitted.
    const digest = (v: string) =>
      crypto.createHash('sha256').update(v).digest();
    if (
      typeof input.secret !== 'string' ||
      !crypto.timingSafeEqual(digest(input.secret), digest(expected))
    ) {
      throw new ForbiddenException('Invalid bootstrap secret');
    }

    const existingTenant = await this.prisma.tenant.findUnique({
      where: { slug: input.tenantSlug },
    });
    if (existingTenant) {
      throw new UnauthorizedException('Tenant slug already exists');
    }

    const hashedPassword = await bcrypt.hash(input.password, 12);

    const result = await this.prisma.$transaction(async (tx) => {
      const tenant = await tx.tenant.create({
        data: { name: input.tenantName, slug: input.tenantSlug },
      });
      const user = await tx.user.create({
        data: {
          email: input.email.toLowerCase(),
          password: hashedPassword,
          firstName: input.firstName,
          lastName: input.lastName,
          tenantId: tenant.id,
          role: Role.SUPER_ADMIN,
        },
      });
      await tx.auditLog.create({
        data: {
          tenantId: tenant.id,
          userId: user.id,
          action: 'auth.bootstrap',
          resource: 'Tenant',
          resourceId: tenant.id,
        },
      });
      return { tenant, user };
    });

    return this.tokensFor(result.user);
  }

  /**
   * Staff access audit: a failed sign-in for a KNOWN account is recorded (never the password).
   * Unknown e-mails are not recorded, so the log cannot be used to collect guessed addresses.
   * Best-effort: an audit failure never changes the login response.
   */
  private async auditFailedLogin(
    user: { id: string; tenantId: string },
    reason: 'wrong_password' | 'inactive_account',
  ) {
    try {
      await this.prisma.auditLog.create({
        data: {
          tenantId: user.tenantId,
          userId: user.id,
          action: 'auth.login.failed',
          metadata: { reason },
        },
      });
    } catch {
      /* never affect the login outcome */
    }
  }

  async login(dto: LoginDto, clientIp = 'unknown') {
    const email = dto.email.toLowerCase();
    // Reserved before any lookup, so the answer is the same whether or not an account exists.
    const keys = this.attemptKeys('login', email, clientIp);
    const attempt = await this.reserveAttempt(keys);

    if (dto.tenantSlug) {
      const user = await this.prisma.user.findFirst({
        where: {
          email,
          tenant: { slug: dto.tenantSlug },
        },
      });
      if (!user || !user.isActive) {
        if (user) await this.auditFailedLogin(user, 'inactive_account');
        await this.auditLockout(attempt, 'login', user);
        throw new UnauthorizedException('Invalid credentials');
      }
      const passwordValid = await bcrypt.compare(dto.password, user.password);
      if (!passwordValid) {
        await this.auditFailedLogin(user, 'wrong_password');
        await this.auditLockout(attempt, 'login', user);
        throw new UnauthorizedException('Invalid credentials');
      }
      await this.clearAttempts(keys);
      return this.completePasswordLogin(user);
    }

    const matches = await this.prisma.user.findMany({
      where: { email },
      take: 5,
    });

    if (matches.length === 0) {
      throw new UnauthorizedException('Invalid credentials');
    }

    if (matches.length > 1) {
      throw new UnauthorizedException(
        'Multiple accounts found for this email — provide tenantSlug',
      );
    }

    const user = matches[0];
    if (!user.isActive) {
      await this.auditFailedLogin(user, 'inactive_account');
      await this.auditLockout(attempt, 'login', user);
      throw new UnauthorizedException('Invalid credentials');
    }
    const passwordValid = await bcrypt.compare(dto.password, user.password);
    if (!passwordValid) {
      await this.auditFailedLogin(user, 'wrong_password');
      await this.auditLockout(attempt, 'login', user);
      throw new UnauthorizedException('Invalid credentials');
    }

    await this.clearAttempts(keys);
    return this.completePasswordLogin(user);
  }

  /** Password verified. MFA-enrolled users get a short-lived challenge instead of tokens. */
  private async completePasswordLogin(user: Prisma.UserGetPayload<object>) {
    await this.prisma.auditLog.create({
      data: {
        tenantId: user.tenantId,
        userId: user.id,
        action: user.mfaEnabled
          ? 'auth.login.password_ok_mfa_pending'
          : 'auth.login',
        resource: 'User',
        resourceId: user.id,
      },
    });
    if (user.mfaEnabled) {
      const mfa_token = this.jwt.sign(
        // jti makes every challenge distinct, so misses are counted per challenge.
        { sub: user.id, typ: 'mfa_challenge', jti: crypto.randomUUID() },
        { expiresIn: '5m' },
      );
      return { mfa_required: true, mfa_token };
    }
    return this.tokensFor(user, ['pwd']);
  }

  private hashRecovery(code: string): string {
    return crypto
      .createHash('sha256')
      .update(`amqur-recovery:${code.replace(/[\s-]/g, '').toLowerCase()}`)
      .digest('hex');
  }

  async verifyMfa(mfaToken: string, code: string, clientIp = 'unknown') {
    let payload: { sub?: string; typ?: string; jti?: string };
    try {
      payload = await this.jwt.verifyAsync(mfaToken);
    } catch {
      throw new UnauthorizedException('MFA challenge expired — sign in again');
    }
    if (payload.typ !== 'mfa_challenge' || !payload.sub)
      throw new UnauthorizedException('Invalid MFA challenge');
    const user = await this.prisma.user.findUnique({
      where: { id: payload.sub },
    });
    if (!user || !user.isActive || !user.mfaEnabled || !user.mfaSecretEnc)
      throw new UnauthorizedException('Invalid MFA challenge');
    // A challenge survives a few wrong codes, a client a few more per account: then a new
    // sign-in, or a wait, is required. Each attempt is reserved before the code is checked.
    const challengeKey = `auth:fail:mfachal:${payload.jti ?? this.hashToken(mfaToken)}`;
    const tries = await this.cache.incrBy(
      challengeKey,
      1,
      MFA_CHALLENGE_TTL_SECONDS,
    );
    if (tries > MFA_CHALLENGE_MAX_MISSES)
      throw new UnauthorizedException('MFA challenge expired — sign in again');
    const keys = this.attemptKeys('mfa', user.id, clientIp);
    const attempt = await this.reserveAttempt(keys);
    const factor = await this.consumeSecondFactor(user, code);
    if (factor === 'replayed' || factor === null) {
      await this.auditLockout(attempt, 'mfa', user);
      if (factor === 'replayed')
        throw new UnauthorizedException(
          'Code already used — wait for the next one',
        );
      await this.prisma.auditLog.create({
        data: {
          tenantId: user.tenantId,
          userId: user.id,
          action: 'auth.mfa.failed',
          resource: 'User',
          resourceId: user.id,
        },
      });
      throw new UnauthorizedException('Invalid code');
    }
    await this.clearAttempts(keys);
    await this.prisma.auditLog.create({
      data: {
        tenantId: user.tenantId,
        userId: user.id,
        action: 'auth.login',
        resource: 'User',
        resourceId: user.id,
        metadata: { amr: ['pwd', 'otp'] },
      },
    });
    return this.tokensFor(user, ['pwd', 'otp']);
  }

  /**
   * Checks a code against the user's ACTIVE second factor and spends it: a TOTP time step is
   * usable once, a recovery code is removed. `replayed` = a correct TOTP that was already used.
   */
  private async consumeSecondFactor(
    user: Prisma.UserGetPayload<object>,
    code: string,
  ): Promise<'totp' | 'recovery' | 'replayed' | null> {
    const secret = this.vault.decrypt(user.mfaSecretEnc as EncryptedSecret);
    const counter = verifyTotp(secret, code.trim());
    if (counter !== null) {
      // Replay protection: a code (time step) can be used once.
      const res = await this.prisma.user.updateMany({
        where: {
          id: user.id,
          OR: [{ mfaLastCounter: null }, { mfaLastCounter: { lt: counter } }],
        },
        data: { mfaLastCounter: counter },
      });
      return res.count === 0 ? 'replayed' : 'totp';
    }
    const h = this.hashRecovery(code);
    if (!user.mfaRecoveryHashes.includes(h)) return null;
    // Spent in ONE statement, in the database: of two parallel requests with the same code only
    // one updates a row, and no stale copy of the list can be written back over the removal.
    const spent = await this.prisma.$executeRaw`
      UPDATE "User"
      SET "mfaRecoveryHashes" = array_remove("mfaRecoveryHashes", ${h}::text)
      WHERE "id" = ${user.id} AND ${h}::text = ANY("mfaRecoveryHashes")`;
    if (spent !== 1) return null;
    await this.prisma.auditLog.create({
      data: {
        tenantId: user.tenantId,
        userId: user.id,
        action: 'auth.mfa.recovery_code_used',
        resource: 'User',
        resourceId: user.id,
      },
    });
    return 'recovery';
  }

  /**
   * Starts enrolment. A user who is already enrolled must prove the CURRENT factor (TOTP or a
   * recovery code) first: a stolen session alone cannot replace the authenticator.
   */
  async setupMfa(userId: string, currentCode?: string, clientIp = 'unknown') {
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
    });
    if (!this.vault.isReady())
      throw new ForbiddenException(
        'MFA unavailable: INTEGRATION_ENCRYPTION_KEY not configured',
      );
    const reenrol = user.mfaEnabled;
    if (reenrol) {
      if (!user.mfaSecretEnc)
        throw new ForbiddenException('mfa_reset_required');
      if (!currentCode)
        throw new ForbiddenException('mfa_current_code_required');
      const keys = this.attemptKeys('mfa', user.id, clientIp);
      const attempt = await this.reserveAttempt(keys);
      const factor = await this.consumeSecondFactor(user, currentCode);
      const ok = factor === 'totp' || factor === 'recovery';
      if (ok) await this.clearAttempts(keys);
      else await this.auditLockout(attempt, 'mfa', user);
      await this.prisma.auditLog.create({
        data: {
          tenantId: user.tenantId,
          userId,
          action: ok ? 'auth.mfa.reenroll_started' : 'auth.mfa.reenroll_denied',
          resource: 'User',
          resourceId: userId,
          ...(ok && { metadata: { factor } }),
        },
      });
      if (!ok) throw new UnauthorizedException('Invalid code');
    }
    const secret = generateSecret();
    await this.prisma.user.update({
      where: { id: userId },
      data: {
        // `reauth` records that the current factor was proven for this pending secret.
        mfaPendingSecretEnc: {
          ...this.vault.encrypt(secret),
          ...(reenrol && { reauth: true }),
        } as unknown as Prisma.InputJsonValue,
      },
    });
    const issuer =
      this.config.get<string>('MFA_ISSUER') ?? 'AMQUR Command Center';
    return {
      secret,
      otpauthUri: otpauthUri({ secret, account: user.email, issuer }),
    };
  }

  async confirmMfa(userId: string, code: string) {
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
    });
    if (!user.mfaPendingSecretEnc)
      throw new ForbiddenException('Start MFA setup first');
    const pending = user.mfaPendingSecretEnc as EncryptedSecret & {
      reauth?: boolean;
    };
    // Replacing an active authenticator: only a pending secret that setupMfa issued after the
    // current factor was proven may be promoted.
    const reenrol = user.mfaEnabled;
    if (reenrol && pending.reauth !== true)
      throw new ForbiddenException('Start MFA setup first');
    const secret = this.vault.decrypt({
      ciphertext: pending.ciphertext,
      iv: pending.iv,
      authTag: pending.authTag,
    });
    const counter = verifyTotp(secret, code.trim());
    if (counter === null) throw new UnauthorizedException('Invalid code');
    const recovery = Array.from({ length: 8 }, () =>
      crypto
        .randomBytes(5)
        .toString('hex')
        .replace(/(.{5})/, '$1-'),
    );
    const enrolledAt = new Date();
    await this.prisma.user.update({
      where: { id: userId },
      data: {
        mfaEnabled: true,
        mfaSecretEnc: {
          ciphertext: pending.ciphertext,
          iv: pending.iv,
          authTag: pending.authTag,
        } as Prisma.InputJsonValue,
        mfaPendingSecretEnc: Prisma.DbNull,
        mfaLastCounter: counter,
        mfaEnrolledAt: enrolledAt,
        mfaRecoveryHashes: recovery.map((r) => this.hashRecovery(r)),
      },
    });
    // Every session that exists now was password-only, or bound to the replaced authenticator:
    // none may be refreshed into an OTP session. Deliberately a separate statement AFTER the
    // user update — refresh() re-reads the user after issuing, so a refresh racing this either
    // sees the enrolment and withdraws its token, or its token is revoked here.
    const revoked = await this.prisma.refreshToken.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: enrolledAt },
    });
    await this.prisma.auditLog.create({
      data: {
        tenantId: user.tenantId,
        userId,
        action: reenrol ? 'auth.mfa.reenrolled' : 'auth.mfa.enrolled',
        resource: 'User',
        resourceId: userId,
        metadata: { revokedSessions: revoked.count },
      },
    });
    // Recovery codes are shown ONCE; only hashes are stored.
    return {
      enabled: true,
      recoveryCodes: recovery,
      ...(await this.tokensFor({ ...user, mfaEnabled: true }, ['pwd', 'otp'])),
    };
  }

  /** Revoke every refresh token (all devices). Access tokens expire within JWT_EXPIRES_IN (≤15m). */
  async logoutAll(userId: string) {
    const res = await this.prisma.refreshToken.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { tenantId: true },
    });
    await this.prisma.auditLog.create({
      data: {
        tenantId: user?.tenantId ?? null,
        userId,
        action: 'auth.logout_all',
        resource: 'User',
        resourceId: userId,
        metadata: { revoked: res.count },
      },
    });
    return { ok: true, revokedSessions: res.count };
  }

  /** Admin reset of another user's MFA (lost device) — audited; user must re-enroll. */
  async resetMfa(
    actor: { sub: string; tenantId: string; role: string },
    targetUserId: string,
  ) {
    const target = await this.prisma.user.findUnique({
      where: { id: targetUserId },
    });
    if (
      !target ||
      (actor.role !== 'SUPER_ADMIN' && target.tenantId !== actor.tenantId)
    )
      throw new ForbiddenException('User not found');
    if (target.role === 'SUPER_ADMIN' && actor.role !== 'SUPER_ADMIN')
      throw new ForbiddenException('Cannot reset a super admin');
    await this.prisma.user.update({
      where: { id: targetUserId },
      data: {
        mfaEnabled: false,
        mfaSecretEnc: Prisma.DbNull,
        mfaPendingSecretEnc: Prisma.DbNull,
        mfaRecoveryHashes: [],
        mfaLastCounter: null,
      },
    });
    await this.prisma.refreshToken.updateMany({
      where: { userId: targetUserId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    await this.prisma.auditLog.create({
      data: {
        tenantId: target.tenantId,
        userId: actor.sub,
        action: 'auth.mfa.reset',
        resource: 'User',
        resourceId: targetUserId,
      },
    });
    return { ok: true };
  }

  async refresh(rawRefreshToken: string) {
    const tokenHash = this.hashToken(rawRefreshToken);
    const stored = await this.prisma.refreshToken.findUnique({
      where: { tokenHash },
      include: { user: true },
    });

    if (!stored || stored.revokedAt || stored.expiresAt < new Date()) {
      throw new UnauthorizedException('Invalid refresh token');
    }

    if (!stored.user.isActive) {
      throw new UnauthorizedException('Invalid refresh token');
    }

    // Rotate: revoke old, issue new pair. The claim is atomic, so one token yields one pair.
    const claimed = await this.prisma.refreshToken.updateMany({
      where: { id: stored.id, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    if (claimed.count !== 1) {
      throw new UnauthorizedException('Invalid refresh token');
    }

    const user = stored.user;
    // A refresh never upgrades a session. For an MFA user, only a token issued at or after the
    // enrolment can exist legitimately (confirmMfa revokes all older ones, and password sign-in
    // then yields a challenge, not tokens); anything older is a pre-MFA session.
    if (
      user.mfaEnabled &&
      !(user.mfaEnrolledAt && stored.createdAt >= user.mfaEnrolledAt)
    ) {
      throw new UnauthorizedException('Invalid refresh token');
    }

    const tokens = await this.tokensFor(
      user,
      user.mfaEnabled ? ['pwd', 'otp'] : ['pwd'],
    );
    if (!user.mfaEnabled) {
      // Enrolment may have completed while this refresh was in flight (see confirmMfa).
      const now = await this.prisma.user.findUnique({
        where: { id: user.id },
        select: { mfaEnabled: true },
      });
      if (!now || now.mfaEnabled) {
        await this.prisma.refreshToken.updateMany({
          where: {
            tokenHash: this.hashToken(tokens.refresh_token),
            revokedAt: null,
          },
          data: { revokedAt: new Date() },
        });
        throw new UnauthorizedException('Invalid refresh token');
      }
    }
    return tokens;
  }

  async logout(rawRefreshToken: string) {
    const tokenHash = this.hashToken(rawRefreshToken);
    await this.prisma.refreshToken.updateMany({
      where: { tokenHash, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    return { ok: true };
  }
}
