import { PrismaService } from '../prisma/prisma.service';

/**
 * Read-side support for a test-traffic marker.
 *
 * Primary marker (docs/TEST_TRAFFIC.md): the `isSynthetic` column on Conversation, Message, Lead,
 * LeadDelivery, Escalation, Appointment and AnalyticsEvent, written when a conversation is
 * created with a valid test-run token or classified by an admin. Reports add `REAL_TRAFFIC`
 * (`isSynthetic: false`) to their filters — an indexed-range predicate, no extra lookup.
 *
 * Legacy marker, still honoured: a conversation whose state JSON carries `synthetic: true`, an
 * analytics event whose properties carry `synthetic: true`. The lookups below serve only that.
 *
 * Cost: one conversation lookup bounded by the (tenantId, lastActivityAt) index range for the
 * report window — the JSON predicate is only evaluated on rows in that range — plus one lead
 * lookup when something synthetic exists. No full-table JSON scan and no new index.
 */
export const SYNTHETIC_LOOKUP_CAP = 2000;

export type SyntheticTraffic = { conversationIds: string[]; leadIds: string[] };

export const NO_SYNTHETIC: SyntheticTraffic = {
  conversationIds: [],
  leadIds: [],
};

export const SYNTHETIC_FLAG = { path: ['synthetic'], equals: true };

export async function findSyntheticTraffic(
  prisma: PrismaService,
  tenantId: string,
  since: Date,
): Promise<SyntheticTraffic> {
  const conversations = await prisma.conversation.findMany({
    where: { tenantId, lastActivityAt: { gte: since }, state: SYNTHETIC_FLAG },
    select: { id: true },
    take: SYNTHETIC_LOOKUP_CAP,
  });
  if (!conversations.length) return NO_SYNTHETIC;
  const conversationIds = conversations.map((c) => c.id);
  const leads = await prisma.lead.findMany({
    where: { tenantId, conversationId: { in: conversationIds } },
    select: { id: true },
    take: SYNTHETIC_LOOKUP_CAP,
  });
  return { conversationIds, leadIds: leads.map((l) => l.id) };
}

/** Where-fragment for Conversation rows. */
export const exceptConversations = (s: SyntheticTraffic) =>
  s.conversationIds.length ? { id: { notIn: s.conversationIds } } : {};

/**
 * Where-fragment for rows that point at a conversation (Lead, Appointment). A row with no
 * conversation is real traffic, so NULL is kept explicitly — SQL `NOT IN` alone would drop it.
 */
export const exceptOfConversations = (s: SyntheticTraffic) =>
  s.conversationIds.length
    ? {
        AND: [
          {
            OR: [
              { conversationId: null },
              { conversationId: { notIn: s.conversationIds } },
            ],
          },
        ],
      }
    : {};

/** Where-fragment for rows that point at a lead (LeadDelivery). */
export const exceptOfLeads = (s: SyntheticTraffic) =>
  s.leadIds.length ? { leadId: { notIn: s.leadIds } } : {};

/** Where-fragment that keeps real traffic only. Spread into any model that has `isSynthetic`. */
export const REAL_TRAFFIC = { isSynthetic: false } as const;

/** `REAL_TRAFFIC` unless the caller asked to include test traffic (`?includeSynthetic=true`). */
export const realTraffic = (includeSynthetic?: boolean) =>
  includeSynthetic ? {} : REAL_TRAFFIC;
