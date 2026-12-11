import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma, TestRunPurpose } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import type { AuthUser } from '../common/decorators/current-user.decorator';
import {
  allowedTestLeadDestination,
  signTestRunToken,
  TEST_RUN_DEFAULT_TTL_MINUTES,
  TEST_RUN_MAX_TTL_MINUTES,
  TEST_RUN_MIN_TTL_MINUTES,
  testRunKey,
  verifyTestRunToken,
} from './test-run-token';
import type { SyntheticMark } from './traffic-context';

export const TEST_RUN_PURPOSES: readonly TestRunPurpose[] = [
  'EVALUATION',
  'PRODUCTION_PROBE',
  'QA',
  'LOAD',
];

const clean = (v: unknown, max: number): string =>
  typeof v === 'string' ? v.trim().slice(0, max) : '';

/**
 * Test runs and the classification of conversations as test traffic (docs/TEST_TRAFFIC.md).
 * There is deliberately NO bulk or heuristic classification here: a conversation is test
 * traffic because it was created with a valid test-run token, or because an admin classified
 * that one conversation with a reason and an evidence note.
 */
@Injectable()
export class TestRunService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  private key(): Buffer | null {
    return testRunKey({
      TEST_RUN_TOKEN_SECRET: this.config.get<string>('TEST_RUN_TOKEN_SECRET'),
      JWT_SECRET: this.config.get<string>('JWT_SECRET'),
    });
  }

  /** SUPER_ADMIN: any tenant, or platform-wide. ADMIN: own tenant only. */
  private scopeFor(
    user: AuthUser,
    requested: string | null | undefined,
    platformWide: boolean,
  ): string | null {
    if (user.role === 'SUPER_ADMIN')
      return platformWide ? null : requested?.trim() || user.tenantId;
    if (user.role !== 'ADMIN') throw new ForbiddenException();
    if (platformWide)
      throw new ForbiddenException('Platform-wide test runs are SUPER_ADMIN');
    if (requested && requested !== user.tenantId)
      throw new ForbiddenException('Cross-tenant access denied');
    return user.tenantId;
  }

  async create(
    user: AuthUser,
    input: {
      label?: unknown;
      purpose?: unknown;
      tenantId?: string | null;
      platformWide?: boolean;
      ttlMinutes?: unknown;
      testLeadDestination?: unknown;
    },
    now: Date = new Date(),
  ) {
    const label = clean(input.label, 120);
    if (!label) throw new BadRequestException('label is required');
    const purpose = TEST_RUN_PURPOSES.find((p) => p === input.purpose);
    if (!purpose)
      throw new BadRequestException(
        `purpose must be one of ${TEST_RUN_PURPOSES.join(', ')}`,
      );
    const ttlRaw =
      input.ttlMinutes === undefined || input.ttlMinutes === null
        ? TEST_RUN_DEFAULT_TTL_MINUTES
        : Number(input.ttlMinutes);
    if (
      !Number.isInteger(ttlRaw) ||
      ttlRaw < TEST_RUN_MIN_TTL_MINUTES ||
      ttlRaw > TEST_RUN_MAX_TTL_MINUTES
    )
      throw new BadRequestException(
        `ttlMinutes must be a whole number from ${TEST_RUN_MIN_TTL_MINUTES} to ${TEST_RUN_MAX_TTL_MINUTES}`,
      );
    const tenantId = this.scopeFor(user, input.tenantId, !!input.platformWide);
    if (tenantId) {
      const t = await this.prisma.tenant.findUnique({
        where: { id: tenantId },
        select: { id: true },
      });
      if (!t) throw new NotFoundException('Tenant not found');
    }
    // A named destination is only ever accepted when the server-side allow-list has it.
    const named = clean(input.testLeadDestination, 254).toLowerCase();
    if (named && !allowedTestLeadDestination(named))
      throw new BadRequestException(
        'testLeadDestination is not on the server allow-list (TEST_LEAD_DESTINATIONS)',
      );
    const key = this.key();
    if (!key)
      throw new BadRequestException(
        'Test-run signing secret is not configured',
      );

    const expiresAt = new Date(now.getTime() + ttlRaw * 60_000);
    const run = await this.prisma.$transaction(async (tx) => {
      const created = await tx.testRun.create({
        data: {
          label,
          purpose,
          tenantId,
          testLeadDestination: named || null,
          createdByUserId: user.sub,
          expiresAt,
        },
      });
      await tx.auditLog.create({
        data: {
          tenantId,
          userId: user.sub,
          action: 'test_run.create',
          resource: 'TestRun',
          resourceId: created.id,
          // Never the token. The destination is recorded as "named or not" only.
          metadata: {
            purpose,
            platformWide: tenantId === null,
            ttlMinutes: ttlRaw,
            testLeadDestinationNamed: !!named,
          },
        },
      });
      return created;
    });
    return {
      run: this.publicRun(run, now),
      // Shown once. It is not stored and cannot be retrieved again.
      token: signTestRunToken(key, run.id, expiresAt),
      header: 'X-AMQUR-Test-Run',
    };
  }

  private publicRun(
    r: {
      id: string;
      label: string;
      purpose: TestRunPurpose;
      tenantId: string | null;
      testLeadDestination: string | null;
      createdByUserId: string | null;
      createdAt: Date;
      expiresAt: Date;
      revokedAt: Date | null;
    },
    now: Date,
  ) {
    return {
      id: r.id,
      label: r.label,
      purpose: r.purpose,
      tenantId: r.tenantId,
      platformWide: r.tenantId === null,
      hasTestLeadDestination: !!r.testLeadDestination,
      createdByUserId: r.createdByUserId,
      createdAt: r.createdAt,
      expiresAt: r.expiresAt,
      revokedAt: r.revokedAt,
      state: r.revokedAt
        ? ('REVOKED' as const)
        : r.expiresAt.getTime() <= now.getTime()
          ? ('EXPIRED' as const)
          : ('ACTIVE' as const),
    };
  }

  private listWhere(
    user: AuthUser,
    tenantId?: string,
  ): Prisma.TestRunWhereInput {
    if (user.role === 'SUPER_ADMIN') return tenantId ? { tenantId } : {};
    if (user.role !== 'ADMIN') throw new ForbiddenException();
    if (tenantId && tenantId !== user.tenantId)
      throw new ForbiddenException('Cross-tenant access denied');
    return { tenantId: user.tenantId };
  }

  /** Test runs with how many conversations and leads each produced. */
  async list(user: AuthUser, tenantId?: string, now: Date = new Date()) {
    const runs = await this.prisma.testRun.findMany({
      where: this.listWhere(user, tenantId),
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
    const ids = runs.map((r) => r.id);
    const [conversations, leads] = ids.length
      ? await Promise.all([
          this.prisma.conversation.groupBy({
            by: ['testRunId'],
            where: { testRunId: { in: ids } },
            _count: { _all: true },
          }),
          this.prisma.lead.groupBy({
            by: ['testRunId'],
            where: { testRunId: { in: ids } },
            _count: { _all: true },
          }),
        ])
      : [[], []];
    const count = (
      rows: Array<{ testRunId: string | null; _count: { _all: number } }>,
      id: string,
    ) => rows.find((r) => r.testRunId === id)?._count._all ?? 0;
    return runs.map((r) => ({
      ...this.publicRun(r, now),
      conversations: count(conversations, r.id),
      leads: count(leads, r.id),
    }));
  }

  async revoke(user: AuthUser, id: string, now: Date = new Date()) {
    const run = await this.prisma.testRun.findFirst({
      where: { id, ...this.listWhere(user) },
    });
    if (!run) throw new NotFoundException('Test run not found');
    if (run.revokedAt) return this.publicRun(run, now);
    const updated = await this.prisma.$transaction(async (tx) => {
      const u = await tx.testRun.update({
        where: { id: run.id },
        data: { revokedAt: now, revokedByUserId: user.sub },
      });
      await tx.auditLog.create({
        data: {
          tenantId: run.tenantId,
          userId: user.sub,
          action: 'test_run.revoke',
          resource: 'TestRun',
          resourceId: run.id,
        },
      });
      return u;
    });
    return this.publicRun(updated, now);
  }

  /**
   * Chat entry point. Returns the mark for a valid, unexpired, unrevoked token whose run covers
   * this tenant — otherwise null. NEVER throws and never reports why: the caller answers the
   * customer identically either way.
   */
  async resolveForChat(
    tenantId: string,
    header: unknown,
    now: Date = new Date(),
  ): Promise<SyntheticMark | null> {
    try {
      const token = Array.isArray(header) ? header[0] : header;
      const verified = verifyTestRunToken(this.key(), token, now);
      if (!verified) return null;
      const run = await this.prisma.testRun.findUnique({
        where: { id: verified.runId },
        select: { id: true, tenantId: true, expiresAt: true, revokedAt: true },
      });
      if (!run || run.revokedAt) return null;
      if (run.expiresAt.getTime() <= now.getTime()) return null;
      if (run.tenantId !== null && run.tenantId !== tenantId) return null;
      return { testRunId: run.id };
    } catch {
      return null;
    }
  }

  // ───────────────────────────────────────── manual classification (one conversation)

  private async conversationFor(user: AuthUser, id: string, tenantId?: string) {
    const scoped =
      user.role === 'SUPER_ADMIN' ? tenantId?.trim() || null : user.tenantId;
    if (user.role !== 'SUPER_ADMIN' && user.role !== 'ADMIN')
      throw new ForbiddenException();
    if (user.role !== 'SUPER_ADMIN' && tenantId && tenantId !== user.tenantId)
      throw new ForbiddenException('Cross-tenant access denied');
    const conv = await this.prisma.conversation.findFirst({
      where: { id, ...(scoped ? { tenantId: scoped } : {}) },
      select: {
        id: true,
        tenantId: true,
        externalKey: true,
        isSynthetic: true,
        testRunId: true,
        trafficClass: true,
      },
    });
    if (!conv) throw new NotFoundException('Conversation not found');
    return conv;
  }

  /** Flip the flag on ONE conversation and the rows that came out of it. */
  private async setConversationRows(
    tx: Prisma.TransactionClient,
    conv: { id: string; tenantId: string; externalKey: string },
    isSynthetic: boolean,
  ) {
    const leads = await tx.lead.findMany({
      where: { tenantId: conv.tenantId, conversationId: conv.id },
      select: { id: true },
    });
    const leadIds = leads.map((l) => l.id);
    const of = { tenantId: conv.tenantId, conversationId: conv.id };
    const [messages, leadRows, deliveries, escalations, appointments, events] =
      await Promise.all([
        tx.message.updateMany({
          where: { conversationId: conv.id },
          data: { isSynthetic },
        }),
        tx.lead.updateMany({ where: of, data: { isSynthetic } }),
        leadIds.length
          ? tx.leadDelivery.updateMany({
              where: { tenantId: conv.tenantId, leadId: { in: leadIds } },
              data: { isSynthetic },
            })
          : { count: 0 },
        tx.escalation.updateMany({ where: of, data: { isSynthetic } }),
        tx.appointment.updateMany({ where: of, data: { isSynthetic } }),
        tx.analyticsEvent.updateMany({
          where: {
            tenantId: conv.tenantId,
            conversationExternalKey: conv.externalKey,
          },
          data: { isSynthetic },
        }),
      ]);
    return {
      messages: messages.count,
      leads: leadRows.count,
      leadDeliveries: deliveries.count,
      escalations: escalations.count,
      appointments: appointments.count,
      analyticsEvents: events.count,
    };
  }

  async classifyConversation(
    user: AuthUser,
    conversationId: string,
    input: { reason?: unknown; evidence?: unknown },
    tenantId?: string,
  ) {
    const reason = clean(input.reason, 300);
    const evidence = clean(input.evidence, 2000);
    if (reason.length < 5)
      throw new BadRequestException(
        'reason is required (at least 5 characters)',
      );
    if (evidence.length < 10)
      throw new BadRequestException(
        'evidence note is required (at least 10 characters)',
      );
    const conv = await this.conversationFor(user, conversationId, tenantId);
    if (conv.isSynthetic)
      throw new BadRequestException(
        'Conversation is already classified as test',
      );
    const rows = await this.prisma.$transaction(async (tx) => {
      await tx.conversation.update({
        where: { id: conv.id },
        data: { isSynthetic: true, trafficClass: 'MANUAL' },
      });
      const counts = await this.setConversationRows(tx, conv, true);
      await tx.auditLog.create({
        data: {
          tenantId: conv.tenantId,
          userId: user.sub,
          action: 'conversation.classify_test',
          resource: 'Conversation',
          resourceId: conv.id,
          metadata: { reason, evidence, rows: counts },
        },
      });
      return counts;
    });
    return { conversationId: conv.id, isSynthetic: true, rows };
  }

  async unclassifyConversation(
    user: AuthUser,
    conversationId: string,
    input: { reason?: unknown },
    tenantId?: string,
  ) {
    const reason = clean(input.reason, 300);
    if (reason.length < 5)
      throw new BadRequestException(
        'reason is required (at least 5 characters)',
      );
    const conv = await this.conversationFor(user, conversationId, tenantId);
    if (!conv.isSynthetic)
      throw new BadRequestException('Conversation is not classified as test');
    // A conversation created with a test-run token was never real traffic.
    if (conv.trafficClass !== 'MANUAL')
      throw new BadRequestException(
        'Only a manual classification can be removed; this conversation was created by a test run',
      );
    const rows = await this.prisma.$transaction(async (tx) => {
      await tx.conversation.update({
        where: { id: conv.id },
        data: { isSynthetic: false, trafficClass: null },
      });
      const counts = await this.setConversationRows(tx, conv, false);
      await tx.auditLog.create({
        data: {
          tenantId: conv.tenantId,
          userId: user.sub,
          action: 'conversation.unclassify_test',
          resource: 'Conversation',
          resourceId: conv.id,
          metadata: { reason, rows: counts },
        },
      });
      return counts;
    });
    return { conversationId: conv.id, isSynthetic: false, rows };
  }

  /** Manually classified conversations (the audited exceptions), newest first. */
  async manualClassifications(user: AuthUser, tenantId?: string) {
    const where =
      user.role === 'SUPER_ADMIN'
        ? tenantId
          ? { tenantId }
          : {}
        : { tenantId: user.tenantId };
    if (user.role !== 'SUPER_ADMIN' && user.role !== 'ADMIN')
      throw new ForbiddenException();
    const rows = await this.prisma.conversation.findMany({
      where: { ...where, isSynthetic: true, trafficClass: 'MANUAL' },
      orderBy: { updatedAt: 'desc' },
      take: 100,
      select: {
        id: true,
        tenantId: true,
        locationId: true,
        channel: true,
        createdAt: true,
        lastActivityAt: true,
      },
    });
    return rows;
  }
}
