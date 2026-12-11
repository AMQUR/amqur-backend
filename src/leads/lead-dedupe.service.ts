import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
  DEDUPE_FLAG_KEY,
  DedupeCandidate,
  DedupeConfig,
  DedupeDecision,
  DedupeFacts,
  DedupeIncoming,
  decideDedupe,
  fullContactMatch,
  judgeCandidate,
  normalizeContact,
  parseDedupeFacts,
  readDedupeConfig,
  validateDedupeConfigInput,
} from './lead-dedupe';
import { SYNTHETIC_BLOCK_REASON } from '../test-traffic/test-run-token';

/** A delivery row in one of these states is still moving (or has arrived). */
const DELIVERY_IN_MOTION = [
  'QUEUED',
  'SENT',
  'ACCEPTED',
  'DELIVERED',
  'CRM_PARSED',
  'CRM_MATCHED',
] as const;

const CANDIDATE_SELECT = {
  id: true,
  tenantId: true,
  locationId: true,
  phone: true,
  email: true,
  createdAt: true,
  dedupeFacts: true,
  isSynthetic: true,
  crmSyncStatus: true,
  deliveries: { select: { status: true, blockedReason: true } },
} as const;

type CandidateRow = Prisma.LeadGetPayload<{ select: typeof CANDIDATE_SELECT }>;

export type SuppressedOutcome = {
  outcome: 'suppressed';
  engagementId: string;
  matchedLeadId: string;
  reason: string;
};

@Injectable()
export class LeadDedupeService {
  constructor(private readonly prisma: PrismaService) {}

  // ───────────────────────────────────────── per-tenant setting

  async config(tenantId: string): Promise<DedupeConfig> {
    const t = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { featureFlags: true },
    });
    return readDedupeConfig(t?.featureFlags);
  }

  async setConfig(
    tenantId: string,
    actorUserId: string,
    input: { enabled?: unknown; windowHours?: unknown },
  ): Promise<DedupeConfig> {
    const v = validateDedupeConfigInput(input);
    if (!v.ok) throw new BadRequestException(v.error);
    return this.prisma.$transaction(async (tx) => {
      const t = await tx.tenant.findUnique({
        where: { id: tenantId },
        select: { featureFlags: true },
      });
      if (!t) throw new NotFoundException('Tenant not found');
      const before = readDedupeConfig(t.featureFlags);
      const after = { ...before, ...v.value };
      const flags =
        t.featureFlags && typeof t.featureFlags === 'object'
          ? (t.featureFlags as Record<string, unknown>)
          : {};
      await tx.tenant.update({
        where: { id: tenantId },
        data: {
          featureFlags: {
            ...flags,
            [DEDUPE_FLAG_KEY]: after,
          } as Prisma.InputJsonValue,
        },
      });
      await tx.auditLog.create({
        data: {
          tenantId,
          userId: actorUserId,
          action: 'lead_dedupe.config_update',
          resource: 'Tenant',
          resourceId: tenantId,
          metadata: { before, after },
        },
      });
      return after;
    });
  }

  // ───────────────────────────────────────── decision

  private toCandidate(r: CandidateRow): DedupeCandidate {
    const c = normalizeContact(r);
    return {
      id: r.id,
      tenantId: r.tenantId,
      locationId: r.locationId,
      phone: c.phone,
      email: c.email,
      createdAt: r.createdAt,
      facts: parseDedupeFacts(r.dedupeFacts),
      isSynthetic: r.isSynthetic,
      deliveryInMotion:
        r.crmSyncStatus === 'PENDING' ||
        r.crmSyncStatus === 'SYNCED' ||
        r.deliveries.some(
          (d) =>
            (DELIVERY_IN_MOTION as readonly string[]).includes(d.status) ||
            // A test lead's delivery is always held back; for test traffic that is "handled".
            (r.isSynthetic &&
              d.status === 'BLOCKED' &&
              d.blockedReason === SYNTHETIC_BLOCK_REASON),
        ),
    };
  }

  /** Leads of the SAME tenant and the SAME traffic class that share a contact value. */
  private async candidates(
    inc: DedupeIncoming,
    excludeConversationId: string,
    cfg: DedupeConfig,
    now: Date,
  ): Promise<DedupeCandidate[]> {
    const or: Prisma.LeadWhereInput[] = [];
    if (inc.email) or.push({ email: inc.email });
    if (inc.phone) {
      or.push({ phone: inc.phone });
      // Rows stored before normalisation: same last ten digits (re-checked after normalising).
      if (inc.phone.length >= 12)
        or.push({ phone: { endsWith: inc.phone.slice(-10) } });
    }
    if (!or.length) return [];
    const rows = await this.prisma.lead.findMany({
      where: {
        tenantId: inc.tenantId,
        isSynthetic: inc.isSynthetic,
        status: { notIn: ['SPAM'] },
        createdAt: {
          gte: new Date(now.getTime() - cfg.windowHours * 3_600_000),
        },
        NOT: { conversationId: excludeConversationId },
        OR: or,
      },
      select: CANDIDATE_SELECT,
      orderBy: { createdAt: 'desc' },
      take: 25,
    });
    return rows.map((r) => this.toCandidate(r));
  }

  /**
   * Called when a conversation that has no lead of its own is about to create one.
   * Returns the decision and, for a suppressed duplicate, the engagement row linking this
   * conversation to the lead the store already has.
   */
  async evaluate(p: {
    tenantId: string;
    locationId: string | null;
    conversationId: string;
    phone?: string | null;
    email?: string | null;
    facts: DedupeFacts;
    isSynthetic: boolean;
    summary: string;
    snapshot: Record<string, unknown>;
    now?: Date;
  }): Promise<
    | { outcome: 'new'; hint?: { kind: string; leadId: string } }
    | (SuppressedOutcome & { leadId: string })
  > {
    const now = p.now ?? new Date();
    const cfg = await this.config(p.tenantId);
    const contact = normalizeContact(p);
    const inc: DedupeIncoming = {
      tenantId: p.tenantId,
      locationId: p.locationId,
      phone: contact.phone,
      email: contact.email,
      facts: p.facts,
      isSynthetic: p.isSynthetic,
    };
    if (!cfg.enabled || (!inc.phone && !inc.email)) return { outcome: 'new' };

    // An admin already decided this conversation is its own lead: never suppress it again.
    const prior = await this.prisma.leadEngagement.findMany({
      where: { tenantId: p.tenantId, conversationId: p.conversationId },
      orderBy: { createdAt: 'desc' },
      take: 5,
    });
    if (prior.some((e) => e.resolution)) return { outcome: 'new' };

    const active = prior[0];
    if (active) {
      // Already linked: it stays linked only while nothing material has changed.
      const row = await this.prisma.lead.findFirst({
        where: { id: active.leadId, tenantId: p.tenantId },
        select: CANDIDATE_SELECT,
      });
      const cand = row ? this.toCandidate(row) : null;
      const same =
        !!cand &&
        fullContactMatch(inc, cand) &&
        judgeCandidate(inc, cand, cfg, active.firstSeenAt) === 'duplicate';
      if (same) {
        await this.prisma.leadEngagement.update({
          where: { id: active.id },
          data: {
            lastSeenAt: now,
            summary: p.summary.slice(0, 500),
            snapshot: p.snapshot as Prisma.InputJsonValue,
          },
        });
        return {
          outcome: 'suppressed',
          engagementId: active.id,
          matchedLeadId: active.leadId,
          leadId: active.leadId,
          reason: active.reason,
        };
      }
      // Material new information (new vehicle, department, channel, request…): a NEW
      // opportunity. The engagement is kept as history and closed.
      await this.prisma.leadEngagement.update({
        where: { id: active.id },
        data: { resolution: 'NEW_OPPORTUNITY', resolvedAt: now },
      });
      return {
        outcome: 'new',
        hint: { kind: 'related:material_change', leadId: active.leadId },
      };
    }

    const decision: DedupeDecision = decideDedupe(
      inc,
      await this.candidates(inc, p.conversationId, cfg, now),
      cfg,
      now,
    );
    if (decision.outcome === 'new') return decision;

    const engagement = await this.prisma.leadEngagement.upsert({
      where: {
        tenantId_conversationId_leadId: {
          tenantId: p.tenantId,
          conversationId: p.conversationId,
          leadId: decision.leadId,
        },
      },
      create: {
        tenantId: p.tenantId,
        locationId: p.locationId,
        leadId: decision.leadId,
        conversationId: p.conversationId,
        reason: decision.reason,
        matchedOn: decision.matchedOn,
        summary: p.summary.slice(0, 500),
        snapshot: p.snapshot as Prisma.InputJsonValue,
        isSynthetic: p.isSynthetic,
        firstSeenAt: now,
        lastSeenAt: now,
      },
      update: { lastSeenAt: now },
    });
    await this.prisma.auditLog
      .create({
        data: {
          tenantId: p.tenantId,
          action: 'lead_dedupe.suppressed',
          resource: 'LeadEngagement',
          resourceId: engagement.id,
          metadata: {
            leadId: decision.leadId,
            conversationId: p.conversationId,
            reason: decision.reason,
            matchedOn: decision.matchedOn,
          },
        },
      })
      .catch(() => undefined);
    return {
      outcome: 'suppressed',
      engagementId: engagement.id,
      matchedLeadId: decision.leadId,
      leadId: decision.leadId,
      reason: decision.reason,
    };
  }

  /** The engagement that links a conversation to another conversation's lead, if still open. */
  activeEngagement(tenantId: string, conversationId: string) {
    return this.prisma.leadEngagement.findFirst({
      where: { tenantId, conversationId, resolution: null },
      orderBy: { createdAt: 'desc' },
    });
  }

  // ───────────────────────────────────────── admin visibility

  async listSuppressed(
    tenantId: string,
    locationId: string | null,
    opts: { includeSynthetic?: boolean; includeResolved?: boolean } = {},
  ) {
    const rows = await this.prisma.leadEngagement.findMany({
      where: {
        tenantId,
        ...(locationId ? { locationId } : {}),
        ...(opts.includeSynthetic ? {} : { isSynthetic: false }),
        ...(opts.includeResolved ? {} : { resolution: null }),
      },
      orderBy: { createdAt: 'desc' },
      take: 200,
      select: {
        id: true,
        locationId: true,
        leadId: true,
        conversationId: true,
        kind: true,
        reason: true,
        matchedOn: true,
        summary: true,
        isSynthetic: true,
        resolution: true,
        resolvedAt: true,
        resultLeadId: true,
        firstSeenAt: true,
        lastSeenAt: true,
        lead: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            source: true,
            status: true,
            createdAt: true,
            conversationId: true,
          },
        },
      },
    });
    const hints = await this.prisma.lead.findMany({
      where: {
        tenantId,
        ...(locationId ? { locationId } : {}),
        ...(opts.includeSynthetic ? {} : { isSynthetic: false }),
        possibleDuplicateOfId: { not: null },
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
      select: {
        id: true,
        firstName: true,
        lastName: true,
        locationId: true,
        possibleDuplicateOfId: true,
        duplicateHint: true,
        createdAt: true,
      },
    });
    return { suppressed: rows, hints };
  }

  async engagementForOverride(
    tenantId: string,
    locationId: string | null,
    id: string,
  ) {
    const e = await this.prisma.leadEngagement.findFirst({
      where: { id, tenantId, ...(locationId ? { locationId } : {}) },
    });
    if (!e) throw new NotFoundException('Suppressed duplicate not found');
    if (e.resolution)
      throw new BadRequestException(
        `Already resolved (${e.resolution.toLowerCase()})`,
      );
    return e;
  }

  async markResolved(p: {
    tenantId: string;
    engagementId: string;
    resolution: 'DELIVER_ANYWAY' | 'SPLIT';
    actorUserId: string;
    metadata?: Record<string, unknown>;
  }) {
    return this.prisma.$transaction(async (tx) => {
      // Compare-and-set: two operators cannot both resolve the same row.
      const res = await tx.leadEngagement.updateMany({
        where: { id: p.engagementId, tenantId: p.tenantId, resolution: null },
        data: {
          resolution: p.resolution,
          resolvedAt: new Date(),
          resolvedByUserId: p.actorUserId,
        },
      });
      if (res.count !== 1)
        throw new BadRequestException('Already resolved by someone else');
      await tx.auditLog.create({
        data: {
          tenantId: p.tenantId,
          userId: p.actorUserId,
          action:
            p.resolution === 'DELIVER_ANYWAY'
              ? 'lead_dedupe.deliver_anyway'
              : 'lead_dedupe.split',
          resource: 'LeadEngagement',
          resourceId: p.engagementId,
          metadata: (p.metadata ?? {}) as Prisma.InputJsonValue,
        },
      });
    });
  }

  setResultLead(tenantId: string, engagementId: string, leadId: string) {
    return this.prisma.leadEngagement.updateMany({
      where: { id: engagementId, tenantId },
      data: { resultLeadId: leadId },
    });
  }
}
