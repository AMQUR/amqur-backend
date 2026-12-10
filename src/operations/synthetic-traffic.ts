import { PrismaService } from '../prisma/prisma.service';

/**
 * Read-side support for a test-traffic marker.
 *
 * A conversation is synthetic when its state JSON carries `synthetic: true`; an analytics event
 * when its properties carry `synthetic: true`. Nothing writes these flags yet (see
 * docs/OBSERVABILITY.md) — until then every lookup here returns "none" and reports are unchanged.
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
