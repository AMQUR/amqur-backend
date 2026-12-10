import { LeadFunnelService } from './lead-funnel.service';

function setup(synthetic: { conversations: string[]; leads: string[] }) {
  const prisma = {
    conversation: {
      findMany: jest
        .fn()
        .mockResolvedValue(synthetic.conversations.map((id) => ({ id }))),
    },
    lead: {
      count: jest.fn().mockResolvedValue(5),
      findMany: jest
        .fn()
        .mockResolvedValue(synthetic.leads.map((id) => ({ id }))),
    },
    leadDelivery: { count: jest.fn().mockResolvedValue(0) },
    appointment: {
      count: jest.fn().mockResolvedValue(0),
      findMany: jest.fn().mockResolvedValue([]),
    },
  };
  return { prisma, svc: new LeadFunnelService(prisma as never) };
}
const scope = { tenantId: 't1', locationId: null };

describe('LeadFunnelService synthetic traffic', () => {
  it('excludes synthetic conversations’ leads, deliveries and appointments by default', async () => {
    const s = setup({ conversations: ['c-syn'], leads: ['lead-syn'] });
    const out = await s.svc.funnel(scope, 7);
    expect(out.syntheticExcluded).toBe(true);
    const keepNull = {
      AND: [
        {
          OR: [
            { conversationId: null },
            { conversationId: { notIn: ['c-syn'] } },
          ],
        },
      ],
    };
    expect(s.prisma.lead.count.mock.calls[0][0].where).toMatchObject(keepNull);
    expect(s.prisma.appointment.count.mock.calls[0][0].where).toMatchObject(
      keepNull,
    );
    expect(s.prisma.leadDelivery.count.mock.calls.length).toBeGreaterThan(0);
    for (const call of s.prisma.leadDelivery.count.mock.calls)
      expect(call[0].where).toMatchObject({ leadId: { notIn: ['lead-syn'] } });
  });

  it('adds no filter at all when nothing is marked synthetic', async () => {
    const s = setup({ conversations: [], leads: [] });
    await s.svc.funnel(scope, 7);
    expect(s.prisma.lead.findMany).not.toHaveBeenCalled();
    expect(s.prisma.lead.count.mock.calls[0][0].where).not.toHaveProperty(
      'AND',
    );
    expect(
      s.prisma.leadDelivery.count.mock.calls[0][0].where,
    ).not.toHaveProperty('leadId');
  });

  it('includeSynthetic skips the lookup and counts everything', async () => {
    const s = setup({ conversations: ['c-syn'], leads: ['lead-syn'] });
    const out = await s.svc.funnel(scope, 7, new Date(), {
      includeSynthetic: true,
    });
    expect(out.syntheticExcluded).toBe(false);
    expect(s.prisma.conversation.findMany).not.toHaveBeenCalled();
    expect(s.prisma.lead.count.mock.calls[0][0].where).not.toHaveProperty(
      'AND',
    );
  });
});
