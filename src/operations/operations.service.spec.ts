import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import {
  filterUnackedMissedRecoveries,
  missedAppointmentRecoveryAcked,
  missedAppointmentRecoveryWhere,
  OperationsService,
} from './operations.service';

function spySurveyProviderConnected(
  svc: OperationsService,
  connected: boolean,
): jest.SpyInstance<boolean, []> {
  return jest
    .spyOn(
      svc as unknown as { surveyProviderConnected: () => boolean },
      'surveyProviderConnected',
    )
    .mockReturnValue(connected);
}

function makeOperationsService(
  prisma: Record<string, unknown>,
  extras?: { inventory?: { browseForStaff: jest.Mock } },
): OperationsService {
  const deps = [
    prisma,
    {},
    {},
    {},
    {},
    {},
    extras?.inventory ?? {},
    {
      operatorStatus: () => ({
        ingestEnabled: false,
        inventorySyncEnabled: false,
        credentialsConfigured: false,
        publishPrices: false,
        publishPhotos: false,
        hostConfigured: false,
        feedSourceCount: 10,
      }),
    },
  ] as unknown as ConstructorParameters<typeof OperationsService>;
  return new OperationsService(...deps);
}

describe('OperationsService.satisfaction', () => {
  const prisma = {
    analyticsEvent: { count: jest.fn().mockResolvedValue(4) },
  };

  let svc: OperationsService;

  beforeEach(() => {
    jest.clearAllMocks();
    svc = makeOperationsService(prisma);
    jest.spyOn(svc, 'overview').mockResolvedValue({
      window: '7d',
      attention: { openHandoffs: 2 },
      aiQuality: {
        replyFeedback: {
          total: 8,
          good: 6,
          goodRate: 0.75,
          neededHuman: 1,
          tooLong: 0,
          robotic: 0,
          wrongFacts: 0,
          wrongQuestion: 0,
          unnecessaryRapport: 0,
          byLabel: {},
        },
        inventoryMisses: 0,
        knowledgeMisses: 0,
      },
    } as Awaited<ReturnType<OperationsService['overview']>>);
  });

  it('returns available:false with proxy signals (no CSAT score)', async () => {
    spySurveyProviderConnected(svc, false);
    const r = await svc.satisfaction({
      tenantId: 'tenant-1',
      locationId: null,
    });
    expect(r.available).toBe(false);
    expect((r as { reason?: string }).reason).toBe(
      'survey_provider_not_connected',
    );
    expect(r.signals.replyFeedback).toEqual({
      total: 8,
      good: 6,
      goodRate: 0.75,
      neededHuman: 1,
    });
    expect(r.signals.handoffs).toEqual({
      openEscalations: 2,
      handoffRequested7d: 4,
    });
    expect(prisma.analyticsEvent.count).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ eventType: 'handoff_requested' }),
      }),
    );
  });

  it('surfaces internal CSAT when CustomerSurvey responses exist', async () => {
    spySurveyProviderConnected(svc, true);
    const prismaWithSurvey = {
      ...prisma,
      customerSurvey: {
        findMany: jest.fn().mockResolvedValue([
          { score: 9, kind: 'SALES' },
          { score: 7, kind: 'SERVICE' },
        ]),
        count: jest.fn().mockResolvedValue(1),
      },
    };
    const svc2 = makeOperationsService(prismaWithSurvey);
    jest.spyOn(svc2, 'overview').mockResolvedValue({
      window: '7d',
      attention: { openHandoffs: 2 },
      aiQuality: {
        replyFeedback: {
          total: 8,
          good: 6,
          goodRate: 0.75,
          neededHuman: 1,
          tooLong: 0,
          robotic: 0,
          wrongFacts: 0,
          wrongQuestion: 0,
          unnecessaryRapport: 0,
          byLabel: {},
        },
        inventoryMisses: 0,
        knowledgeMisses: 0,
      },
    } as Awaited<ReturnType<OperationsService['overview']>>);
    spySurveyProviderConnected(svc2, true);

    const r = await svc2.satisfaction({
      tenantId: 'tenant-1',
      locationId: null,
    });
    expect(r.available).toBe(true);
    expect((r as { csat?: { average: number; count: number } }).csat).toEqual({
      average: 8,
      count: 2,
      scale: '1-10',
    });
    expect(
      (r as { byKind?: Record<string, { average: number; count: number }> })
        .byKind,
    ).toEqual({
      SALES: { average: 9, count: 1 },
      SERVICE: { average: 7, count: 1 },
    });
  });
});

describe('OperationsService.staffReply and note', () => {
  const scope = { tenantId: 'tenant-1', locationId: 'loc-1' };
  const conversationId = 'conv-1';
  const userId = 'user-staff';

  const prisma = {
    conversation: {
      findFirst: jest.fn(),
      update: jest.fn().mockResolvedValue({}),
    },
    user: { findUnique: jest.fn() },
    message: { create: jest.fn() },
    auditLog: { create: jest.fn().mockResolvedValue({}) },
  };

  let svc: OperationsService;

  beforeEach(() => {
    jest.clearAllMocks();
    prisma.auditLog.create.mockResolvedValue({});
    svc = makeOperationsService(prisma);
    prisma.conversation.findFirst.mockResolvedValue({
      id: conversationId,
      aiPaused: true,
      assignedUserId: userId,
    });
    prisma.user.findUnique.mockResolvedValue({ firstName: 'Alex' });
    prisma.message.create.mockImplementation(async ({ data }) => ({
      id: 'msg-1',
      ...data,
    }));
  });

  it('staffReply writes conversation.staff_reply audit log', async () => {
    const msg = await svc.staffReply(
      scope,
      conversationId,
      userId,
      'We can order that part today.',
    );

    expect(msg.id).toBe('msg-1');
    expect(prisma.auditLog.create).toHaveBeenCalledWith({
      data: {
        tenantId: scope.tenantId,
        userId,
        action: 'conversation.staff_reply',
        resource: 'Conversation',
        resourceId: conversationId,
        metadata: { messageId: 'msg-1', chars: 29 },
      },
    });
  });

  it('staffReply rejects when conversation is not taken over', async () => {
    prisma.conversation.findFirst.mockResolvedValue({
      id: conversationId,
      aiPaused: false,
      assignedUserId: null,
    });

    await expect(
      svc.staffReply(scope, conversationId, userId, 'Hello'),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
  });

  it('note writes conversation.note audit log', async () => {
    prisma.conversation.findFirst.mockResolvedValue({ id: conversationId });
    prisma.message.create.mockResolvedValue({ id: 'note-1' });

    const row = await svc.note(
      scope,
      conversationId,
      userId,
      'Customer prefers OEM only.',
    );

    expect(row.id).toBe('note-1');
    expect(prisma.auditLog.create).toHaveBeenCalledWith({
      data: {
        tenantId: scope.tenantId,
        userId,
        action: 'conversation.note',
        resource: 'Conversation',
        resourceId: conversationId,
        metadata: { messageId: 'note-1' },
      },
    });
  });

  it('note throws when conversation is missing', async () => {
    prisma.conversation.findFirst.mockResolvedValue(null);

    await expect(
      svc.note(scope, conversationId, userId, 'Internal'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
  });
});

describe('OperationsService.takeover', () => {
  const scope = { tenantId: 'tenant-1', locationId: 'loc-1' };
  const conversationId = 'conv-1';
  const ownerId = 'user-owner';
  const otherStaffId = 'user-other';

  const prisma = {
    conversation: {
      findFirst: jest.fn(),
      update: jest.fn().mockResolvedValue({}),
    },
    message: { create: jest.fn().mockResolvedValue({}) },
    escalation: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
    auditLog: { create: jest.fn().mockResolvedValue({}) },
    lead: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    $transaction: jest.fn((ops: Promise<unknown>[]) => Promise.all(ops)),
  };

  let svc: OperationsService;

  beforeEach(() => {
    jest.clearAllMocks();
    svc = makeOperationsService(prisma);
  });

  it('throws ConflictException when another staff member already owns an active takeover', async () => {
    prisma.conversation.findFirst.mockResolvedValue({
      id: conversationId,
      aiPaused: true,
      assignedUserId: ownerId,
    });

    await expect(
      svc.takeover(scope, conversationId, otherStaffId),
    ).rejects.toMatchObject({
      response: {
        message:
          'Another team member owns this conversation — transfer it first',
        statusCode: 409,
      },
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('assigns ownership and writes conversation.takeover audit when unclaimed', async () => {
    prisma.conversation.findFirst.mockResolvedValue({
      id: conversationId,
      aiPaused: false,
      assignedUserId: null,
    });

    const result = await svc.takeover(scope, conversationId, ownerId);

    expect(result).toEqual({ ok: true });
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.conversation.update).toHaveBeenCalledWith({
      where: { id: conversationId },
      data: {
        aiPaused: true,
        handoffState: 'JOINED',
        assignedUserId: ownerId,
      },
    });
    expect(prisma.auditLog.create).toHaveBeenCalledWith({
      data: {
        tenantId: scope.tenantId,
        userId: ownerId,
        action: 'conversation.takeover',
        resource: 'Conversation',
        resourceId: conversationId,
      },
    });
    expect(prisma.lead.updateMany).toHaveBeenCalledWith({
      where: { conversationId },
      data: { assignedUserId: ownerId },
    });
  });
});

describe('OperationsService.transfer', () => {
  const scope = { tenantId: 'tenant-1', locationId: 'loc-1' };
  const conversationId = 'conv-1';
  const ownerId = 'user-owner';
  const otherStaffId = 'user-other';
  const managerId = 'user-manager';

  const prisma = {
    conversation: {
      findFirst: jest.fn(),
      update: jest.fn().mockResolvedValue({}),
    },
    user: { findFirst: jest.fn() },
    message: { create: jest.fn().mockResolvedValue({}) },
    auditLog: { create: jest.fn().mockResolvedValue({}) },
    lead: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    $transaction: jest.fn((ops: Promise<unknown>[]) => Promise.all(ops)),
  };

  let svc: OperationsService;

  beforeEach(() => {
    jest.clearAllMocks();
    svc = makeOperationsService(prisma);
    prisma.conversation.findFirst.mockResolvedValue({
      id: conversationId,
      locationId: 'loc-1',
      aiPaused: true,
      assignedUserId: ownerId,
    });
    prisma.user.findFirst.mockResolvedValue({
      id: otherStaffId,
      firstName: 'Jordan',
      lastName: 'Lee',
    });
  });

  it('reassigns ownership when the current owner transfers', async () => {
    const result = await svc.transfer(
      scope,
      conversationId,
      ownerId,
      otherStaffId,
      'STAFF',
    );

    expect(result).toEqual({ ok: true });
    expect(prisma.conversation.update).toHaveBeenCalledWith({
      where: { id: conversationId },
      data: {
        assignedUserId: otherStaffId,
        aiPaused: true,
        handoffState: 'JOINED',
      },
    });
    expect(prisma.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: 'conversation.transfer',
        metadata: { fromUserId: ownerId, toUserId: otherStaffId },
      }),
    });
    expect(prisma.lead.updateMany).toHaveBeenCalledWith({
      where: { conversationId },
      data: { assignedUserId: otherStaffId },
    });
  });

  it('allows a manager to reassign without being the current owner', async () => {
    await svc.transfer(
      scope,
      conversationId,
      managerId,
      otherStaffId,
      'MANAGER',
    );

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });

  it('forbids a non-owner staff member from transferring', async () => {
    await expect(
      svc.transfer(scope, conversationId, otherStaffId, managerId, 'STAFF'),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('rejects transfer when the conversation is not taken over', async () => {
    prisma.conversation.findFirst.mockResolvedValue({
      id: conversationId,
      locationId: 'loc-1',
      aiPaused: false,
      assignedUserId: null,
    });

    await expect(
      svc.transfer(scope, conversationId, ownerId, otherStaffId, 'STAFF'),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('rejects transfer to self', async () => {
    await expect(
      svc.transfer(scope, conversationId, ownerId, ownerId, 'STAFF'),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('OperationsService.recordReplyFeedback', () => {
  const scope = { tenantId: 'tenant-1', locationId: 'loc-1' };
  const userId = 'user-staff';

  const prisma = {
    conversation: { findFirst: jest.fn() },
    message: { findFirst: jest.fn() },
    $transaction: jest.fn((ops: Promise<unknown>[]) => Promise.all(ops)),
    analyticsEvent: { create: jest.fn().mockResolvedValue({}) },
    auditLog: { create: jest.fn().mockResolvedValue({}) },
    conversationPlaybook: {
      findFirst: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
  };

  let svc: OperationsService;

  beforeEach(() => {
    jest.clearAllMocks();
    prisma.auditLog.create.mockResolvedValue({});
    svc = makeOperationsService(prisma);
    prisma.conversation.findFirst.mockResolvedValue({
      id: 'conv-1',
      locationId: 'loc-1',
      externalKey: 'ext-key-1',
    });
    prisma.message.findFirst.mockResolvedValue({ id: 'asst-msg-1' });
    prisma.conversationPlaybook.findFirst.mockResolvedValue({ version: 2 });
    prisma.conversationPlaybook.create.mockResolvedValue({
      id: 'draft-pb-1',
      status: 'DRAFT',
    });
  });

  it('creates DRAFT coaching playbook for too_long and does not publish', async () => {
    const result = await svc.recordReplyFeedback(scope, userId, {
      conversationId: 'conv-1',
      messageId: 'asst-msg-1',
      label: 'too_long',
      note: 'Cut the intro fluff',
    });

    expect(result).toEqual({
      ok: true,
      label: 'too_long',
      draftPlaybookId: 'draft-pb-1',
    });
    expect(prisma.conversationPlaybook.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        tenantId: scope.tenantId,
        locationId: 'loc-1',
        locationScope: 'loc-1',
        key: 'staff-feedback-coaching',
        title: 'Staff feedback: too_long',
        status: 'DRAFT',
        version: 3,
        tone: 'concise',
        brevity: 'short',
        oneQuestion: true,
        allowRapport: false,
        createdBy: userId,
        coachingNotes: expect.stringContaining('too long'),
      }),
    });
    expect(prisma.conversationPlaybook.update).not.toHaveBeenCalled();
    expect(prisma.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'ai.reply_feedback',
          metadata: expect.objectContaining({ label: 'too_long' }),
        }),
      }),
    );
    expect(prisma.auditLog.create).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: 'playbook.publish' }),
      }),
    );
    expect(prisma.analyticsEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          eventType: 'studio.feedback_draft_created',
          properties: expect.objectContaining({
            playbookId: 'draft-pb-1',
            label: 'too_long',
          }),
        }),
      }),
    );
  });

  it('skips draft playbook for good feedback labels', async () => {
    const result = await svc.recordReplyFeedback(scope, userId, {
      conversationId: 'conv-1',
      label: 'good',
    });

    expect(result).toEqual({
      ok: true,
      label: 'good',
      draftPlaybookId: null,
    });
    expect(prisma.conversationPlaybook.create).not.toHaveBeenCalled();
    expect(prisma.conversationPlaybook.update).not.toHaveBeenCalled();
  });
});

describe('OperationsService.customerLifecycle', () => {
  it('rollup counts leads, appointments, sold events, and CSI follow-ups from real tables', async () => {
    const prisma = {
      lead: {
        count: jest
          .fn()
          .mockResolvedValueOnce(8)
          .mockResolvedValueOnce(3)
          .mockResolvedValueOnce(2),
      },
      analyticsEvent: { count: jest.fn().mockResolvedValue(4) },
      appointment: {
        groupBy: jest
          .fn()
          .mockResolvedValueOnce([
            { status: 'REQUESTED', _count: { _all: 5 } },
            { status: 'CONFIRMED', _count: { _all: 2 } },
          ])
          .mockResolvedValueOnce([
            { status: 'CONFIRMED', _count: { _all: 1 } },
          ]),
      },
      customerSurvey: {
        count: jest.fn().mockResolvedValueOnce(2).mockResolvedValueOnce(1),
      },
    };
    const svc = makeOperationsService(prisma);
    spySurveyProviderConnected(svc, true);

    const r = await svc.customerLifecycle({
      tenantId: 'tenant-1',
      locationId: 'loc-1',
    });

    expect(r.leads).toEqual({ new: 8, qualified: 3, converted: 2 });
    expect(r.sold).toEqual({ convertedLeads: 2, dealSoldRecorded: 4 });
    expect(r.appointments.active).toBe(7);
    expect(r.service.activeVisits).toBe(1);
    expect(r.surveys.serviceFollowUpsOpen).toBe(2);
    expect(r.stages.find((s) => s.key === 'sold_deal_recorded')?.count).toBe(4);
    expect(r.note).toMatch(/deal\.sold_recorded/);
    expect(prisma.analyticsEvent.count).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ eventType: 'deal.sold_recorded' }),
      }),
    );
  });
});

describe('OperationsService.appointmentOutcomes', () => {
  it('returns show rate from persisted completed and no-show counts', async () => {
    const prisma = {
      appointment: {
        count: jest
          .fn()
          .mockResolvedValueOnce(3)
          .mockResolvedValueOnce(1)
          .mockResolvedValueOnce(5)
          .mockResolvedValueOnce(2)
          .mockResolvedValueOnce(0),
      },
    };
    const svc = makeOperationsService(prisma);
    const r = await svc.appointmentOutcomes({
      tenantId: 'tenant-1',
      locationId: 'loc-1',
    });
    expect(r.counts).toEqual({
      completed: 3,
      noShow: 1,
      confirmedOnBook: 5,
      awaitingConfirmation: 2,
      cancelled: 0,
    });
    expect(r.showRate).toBe(0.75);
    expect(r.window).toBe('7d');
    expect(prisma.appointment.count).toHaveBeenCalledTimes(5);
  });

  it('returns null show rate when no recorded outcomes', async () => {
    const prisma = {
      appointment: { count: jest.fn().mockResolvedValue(0) },
    };
    const svc = makeOperationsService(prisma);
    const r = await svc.appointmentOutcomes({
      tenantId: 'tenant-1',
      locationId: null,
    });
    expect(r.showRate).toBeNull();
  });
});

describe('OperationsService.missedOpportunities', () => {
  it('aggregates queue lengths and analytics miss counts without synthetic scores', async () => {
    const svc = makeOperationsService({});
    jest.spyOn(svc, 'overview').mockResolvedValue({
      window: '7d',
      since: '2026-10-01T00:00:00.000Z',
      aiQuality: { inventoryMisses: 2, knowledgeMisses: 1, replyFeedback: {} },
      attention: { partsOpen: 3, financeOpen: 2 },
    } as Awaited<ReturnType<OperationsService['overview']>>);
    jest.spyOn(svc, 'queues').mockResolvedValue({
      prioritized: {
        unansweredInbound: [{ id: 'c1' }],
        aiUncertain: [{ id: 'c2' }, { id: 'c3' }],
        overdueLeads: [],
        missedAppointments: [{ id: 'a1' }],
      },
    } as unknown as Awaited<ReturnType<OperationsService['queues']>>);

    const r = await svc.missedOpportunities({
      tenantId: 'tenant-1',
      locationId: null,
    });

    expect(r.prioritized).toEqual({
      unansweredInbound: 1,
      aiUncertainReplies: 2,
      overdueLeads: 0,
      missedAppointments: 1,
      partsOpen: 3,
      financeOpen: 2,
    });
    expect(r.aiMissSignals).toEqual({
      zeroInventoryResults: 2,
      knowledgeMiss: 1,
      unansweredInbound: 1,
    });
    expect(r.totals).toEqual({
      prioritizedQueueItems: 9,
      analyticsMissEvents: 3,
      combinedAttention: 12,
    });
    expect(r.note).toMatch(/persisted queues and analytics/);
  });
});

describe('OperationsService.executiveExplain', () => {
  it('answers lead questions from overview counts only', async () => {
    const svc = makeOperationsService({});
    jest.spyOn(svc, 'overview').mockResolvedValue({
      window: '7d',
      outcomes: {
        leadsCaptured: 12,
        creditLinksOffered: 0,
        creditLinksClicked: 0,
      },
      attention: {
        hotLeads: 3,
        partsOpen: 0,
        financeOpen: 0,
        tradesOpen: 0,
        openHandoffs: 0,
        appointmentsAwaitingConfirmation: 0,
      },
      aiQuality: {
        inventoryMisses: 0,
        knowledgeMisses: 0,
        replyFeedback: { total: 0, good: 0 },
      },
      technical: { inventory: { freshness: { FRESH: 10 } } },
    } as unknown as Awaited<ReturnType<OperationsService['overview']>>);
    jest.spyOn(svc, 'dailyBrief').mockResolvedValue({
      today: { appointmentsOnBook: 0 },
      priorities: [],
    } as unknown as Awaited<ReturnType<OperationsService['dailyBrief']>>);

    const r = await svc.executiveExplain(
      { tenantId: 'tenant-1', locationId: null },
      'How are leads?',
    );

    expect(r.source).toBe('platform_records');
    expect(r.metrics).toEqual({
      window: '7d',
      leadsCaptured7d: 12,
      hotLeads: 3,
    });
    expect(r.answer).toContain('12');
    expect(r.answer).toContain('3');
    expect(r.links).toContain('#/inbox');
  });

  it('answers knowledge questions from analytics miss counts', async () => {
    const svc = makeOperationsService({});
    jest.spyOn(svc, 'overview').mockResolvedValue({
      window: '7d',
      outcomes: {
        leadsCaptured: 0,
        creditLinksOffered: 0,
        creditLinksClicked: 0,
      },
      attention: {
        hotLeads: 0,
        partsOpen: 0,
        financeOpen: 0,
        tradesOpen: 0,
        openHandoffs: 0,
        appointmentsAwaitingConfirmation: 0,
      },
      aiQuality: {
        inventoryMisses: 0,
        knowledgeMisses: 5,
        replyFeedback: { total: 0, good: 0 },
      },
      technical: { inventory: { freshness: {} } },
    } as unknown as Awaited<ReturnType<OperationsService['overview']>>);
    jest.spyOn(svc, 'dailyBrief').mockResolvedValue({
      today: { appointmentsOnBook: 0 },
      priorities: [],
    } as unknown as Awaited<ReturnType<OperationsService['dailyBrief']>>);

    const r = await svc.executiveExplain(
      { tenantId: 'tenant-1', locationId: 'loc-1' },
      'knowledge gaps',
    );

    expect((r.metrics as Record<string, number>).knowledgeMisses7d).toBe(5);
    expect(r.answer).toContain('5');
    expect(r.links).toEqual(['#/knowledge']);
  });
});

describe('missed appointment recovery helpers', () => {
  it('detects recovery ack in appointment provenance', () => {
    expect(missedAppointmentRecoveryAcked(null)).toBe(false);
    expect(
      missedAppointmentRecoveryAcked({
        recoveryAcknowledgedAt: '2026-10-01T00:00:00.000Z',
      }),
    ).toBe(true);
  });

  it('filters acked rows out of the recovery queue', () => {
    const rows = filterUnackedMissedRecoveries([
      { id: 'a1', provenance: null },
      {
        id: 'a2',
        provenance: { recoveryAcknowledgedAt: '2026-10-01T00:00:00.000Z' },
      },
    ]);
    expect(rows.map((r) => r.id)).toEqual(['a1']);
  });

  it('builds prisma where for NO_SHOW and recent CANCELLED', () => {
    const since = new Date('2026-10-10T00:00:00.000Z');
    expect(
      missedAppointmentRecoveryWhere(
        { tenantId: 'tenant-1', locationId: 'loc-1' },
        since,
      ),
    ).toEqual({
      tenantId: 'tenant-1',
      locationId: 'loc-1',
      OR: [
        { status: 'NO_SHOW', updatedAt: { gte: since } },
        { status: 'CANCELLED', canceledAt: { gte: since } },
        { status: 'CANCELLED', canceledAt: null, updatedAt: { gte: since } },
      ],
    });
  });
});

describe('OperationsService.dailyBrief', () => {
  it('surfaces missed appointment recovery with queues deep link', async () => {
    const prisma = {
      appointment: { count: jest.fn().mockResolvedValue(0) },
    };
    const svc = makeOperationsService(prisma);
    jest.spyOn(svc, 'overview').mockResolvedValue({
      window: '7d',
      outcomes: { leadsCaptured: 0, confirmedAppointments: 0 },
      attention: {
        openHandoffs: 0,
        appointmentsAwaitingConfirmation: 0,
        partsOpen: 0,
        financeOpen: 0,
      },
      aiQuality: {
        inventoryMisses: 0,
        knowledgeMisses: 0,
        replyFeedback: { total: 0 },
      },
    } as Awaited<ReturnType<OperationsService['overview']>>);
    jest.spyOn(svc, 'queues').mockResolvedValue({
      prioritized: {
        unansweredInbound: [],
        aiUncertain: [],
        overdueLeads: [],
        missedAppointments: [{ id: 'a1' }, { id: 'a2' }],
      },
    } as unknown as Awaited<ReturnType<OperationsService['queues']>>);
    spySurveyProviderConnected(svc, false);

    const r = await svc.dailyBrief({ tenantId: 'tenant-1', locationId: null });

    expect(r.priorities).toContainEqual({
      key: 'missed_appointment_recovery',
      count: 2,
      href: '#/queues',
    });
  });

  it('surfaces AI miss analytics as brief priorities with deep links', async () => {
    const prisma = {
      appointment: { count: jest.fn().mockResolvedValue(0) },
    };
    const svc = makeOperationsService(prisma);
    jest.spyOn(svc, 'overview').mockResolvedValue({
      window: '7d',
      outcomes: { leadsCaptured: 0, confirmedAppointments: 0 },
      attention: {
        openHandoffs: 0,
        appointmentsAwaitingConfirmation: 0,
        partsOpen: 0,
        financeOpen: 0,
      },
      aiQuality: {
        inventoryMisses: 4,
        knowledgeMisses: 2,
        replyFeedback: { total: 0 },
      },
    } as Awaited<ReturnType<OperationsService['overview']>>);
    jest.spyOn(svc, 'queues').mockResolvedValue({
      prioritized: {
        unansweredInbound: [],
        aiUncertain: [],
        overdueLeads: [],
        missedAppointments: [],
      },
    } as unknown as Awaited<ReturnType<OperationsService['queues']>>);
    spySurveyProviderConnected(svc, false);

    const r = await svc.dailyBrief({ tenantId: 'tenant-1', locationId: null });

    expect(r.priorities).toEqual(
      expect.arrayContaining([
        { key: 'knowledge_misses', count: 2, href: '#/knowledge' },
        { key: 'inventory_misses', count: 4, href: '#/inventory' },
      ]),
    );
  });
});

describe('OperationsService.recentKnowledgeMisses', () => {
  it('returns persisted knowledge_miss rows without conversation identifiers', async () => {
    const occurredAt = new Date('2026-10-10T12:00:00.000Z');
    const prisma = {
      analyticsEvent: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'ev-1',
            occurredAt,
            locationId: 'loc-1',
            properties: { count: 0 },
          },
        ]),
      },
    };
    const svc = makeOperationsService(prisma);
    const r = await svc.recentKnowledgeMisses({
      tenantId: 'tenant-1',
      locationId: 'loc-1',
    });
    expect(r.window).toBe('7d');
    expect(r.total).toBe(1);
    expect(r.events).toEqual([
      {
        id: 'ev-1',
        occurredAt,
        locationId: 'loc-1',
        kbHits: 0,
      },
    ]);
    expect(prisma.analyticsEvent.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          tenantId: 'tenant-1',
          locationId: 'loc-1',
          eventType: 'knowledge_miss',
        }),
        select: expect.not.objectContaining({
          conversationExternalKey: expect.anything(),
        }),
      }),
    );
  });

  it('returns empty for scoped tenant when rows exist only under another tenant', async () => {
    const otherTenantRow = {
      id: 'ev-other-tenant',
      occurredAt: new Date('2026-10-10T12:00:00.000Z'),
      locationId: 'loc-other',
      properties: { count: 3 },
    };
    const prisma = {
      analyticsEvent: {
        findMany: jest
          .fn()
          .mockImplementation(({ where }: { where: { tenantId: string } }) =>
            where.tenantId === 'tenant-a'
              ? Promise.resolve([otherTenantRow])
              : Promise.resolve([]),
          ),
      },
    };
    const svc = makeOperationsService(prisma);
    const r = await svc.recentKnowledgeMisses({
      tenantId: 'tenant-b',
      locationId: null,
    });
    expect(r.total).toBe(0);
    expect(r.events).toEqual([]);
    expect(prisma.analyticsEvent.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ tenantId: 'tenant-b' }),
      }),
    );
  });
});

describe('OperationsService.listInventory', () => {
  it('delegates GET /ops/inventory to browseForStaff with scope and filters', async () => {
    const browseForStaff = jest.fn().mockResolvedValue([]);
    const svc = makeOperationsService({}, { inventory: { browseForStaff } });
    await svc.listInventory(
      { tenantId: 'tenant-1', locationId: 'loc-1' },
      {
        vin: '1C4',
        stock: 'STK',
        make: 'Jeep',
        model: 'Wrangler',
        q: 'rubicon',
      },
    );
    expect(browseForStaff).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      locationId: 'loc-1',
      vin: '1C4',
      stock: 'STK',
      make: 'Jeep',
      model: 'Wrangler',
      q: 'rubicon',
    });
  });
});

describe('OperationsService inbox appointment priority wording', () => {
  const priority = (
    svc: OperationsService,
    handoff: string,
    stage: string | null,
    appointmentStatus: string | null,
  ) =>
    (
      svc as unknown as {
        priority: (
          h: string,
          s: string | null,
          a: string | null,
        ) => { rank: number; reason: string };
      }
    ).priority(handoff, stage, appointmentStatus);

  it('does not label confirmed appointments as awaiting confirmation', () => {
    const svc = makeOperationsService({});
    expect(priority(svc, 'NONE', null, 'REQUESTED').reason).toBe(
      'Appointment request awaiting confirmation',
    );
    expect(priority(svc, 'NONE', null, 'PENDING_CONFIRMATION').reason).toBe(
      'Appointment request awaiting confirmation',
    );
    expect(priority(svc, 'NONE', null, 'CONFIRMED')).toEqual({
      rank: 6,
      reason: 'Confirmed appointment on file',
    });
  });
});

/** Every model method answers "nothing" unless a test overrides it. */
function emptyPrisma(over: Record<string, Record<string, jest.Mock>> = {}) {
  const model = (name: string) => ({
    count: jest.fn().mockResolvedValue(0),
    findMany: jest.fn().mockResolvedValue([]),
    groupBy: jest.fn().mockResolvedValue([]),
    ...(over[name] ?? {}),
  });
  return {
    conversation: model('conversation'),
    lead: model('lead'),
    appointment: model('appointment'),
    escalation: model('escalation'),
    partsInquiry: model('partsInquiry'),
    financeRequest: model('financeRequest'),
    tradeRequest: model('tradeRequest'),
    sourceConflict: model('sourceConflict'),
    inventoryImportRun: model('inventoryImportRun'),
    vehicle: model('vehicle'),
    analyticsEvent: model('analyticsEvent'),
    integrationConnection: model('integrationConnection'),
    webhookInbox: model('webhookInbox'),
    leadDelivery: model('leadDelivery'),
  };
}

function overviewService(prisma: ReturnType<typeof emptyPrisma>) {
  const deps = [
    prisma,
    { stats: jest.fn().mockResolvedValue({ DEAD: 1 }) },
    { tekionGate: jest.fn().mockResolvedValue({ allowed: false }) },
    { health: jest.fn().mockResolvedValue([]) },
    {
      healthCheck: jest.fn().mockResolvedValue({ status: 'x', detail: 'y' }),
      capabilities: () => ({}),
    },
    {},
    {},
    { operatorStatus: () => ({ feedSourceCount: 10 }) },
  ] as unknown as ConstructorParameters<typeof OperationsService>;
  const svc = new OperationsService(...deps);
  jest
    .spyOn(svc, 'customerLifecycle')
    .mockResolvedValue({} as Awaited<ReturnType<typeof svc.customerLifecycle>>);
  return svc;
}

describe('OperationsService.overview metrics', () => {
  const scope = { tenantId: 't1', locationId: 'l1' };

  it('counts only zero-result inventory answers as misses, not every inventory answer', async () => {
    const prisma = emptyPrisma({
      analyticsEvent: {
        // 40 inventory answers in the window; 3 of them found nothing.
        groupBy: jest
          .fn()
          .mockResolvedValue([
            { eventType: 'inventory_result', _count: { _all: 40 } },
          ]),
        count: jest.fn(async (args: { where: { AND?: unknown } }) =>
          args.where.AND ? 0 : 3,
        ),
      },
    });
    const out = await overviewService(prisma).overview(scope);
    expect(out.aiQuality.inventoryMisses).toBe(3);
    expect(prisma.analyticsEvent.count.mock.calls[0][0].where).toMatchObject({
      tenantId: 't1',
      locationId: 'l1',
      eventType: 'inventory_result',
      properties: { path: ['count'], equals: 0 },
    });
  });

  it('labels the window it actually queried: 7 days, with a matching since', async () => {
    const before = Date.now();
    const prisma = emptyPrisma();
    const out = await overviewService(prisma).overview(scope);
    expect(out.window).toBe('7d');
    const since = Date.parse(out.since);
    expect(before - since).toBeGreaterThanOrEqual(7 * 86_400_000 - 5_000);
    expect(before - since).toBeLessThanOrEqual(7 * 86_400_000 + 5_000);
    const queried = prisma.conversation.count.mock.calls[0][0].where.createdAt
      .gte as Date;
    expect(queried.toISOString()).toBe(out.since);
  });

  it('says which numbers stay tenant-wide when a rooftop is selected', async () => {
    const out = await overviewService(emptyPrisma()).overview(scope);
    expect(out.attention.sourceConflictsScope).toBe('tenant');
    expect(out.technical.outboxScope).toBe('tenant');
  });

  it('leaves synthetic conversations, their leads and synthetic events out by default', async () => {
    const prisma = emptyPrisma({
      conversation: {
        count: jest.fn().mockResolvedValue(9),
        findMany: jest.fn().mockResolvedValue([{ id: 'c-syn' }]),
      },
      lead: {
        count: jest.fn().mockResolvedValue(4),
        findMany: jest.fn().mockResolvedValue([{ id: 'lead-syn' }]),
      },
      analyticsEvent: {
        groupBy: jest.fn(async (args: { where: { properties?: unknown } }) =>
          args.where.properties
            ? [{ eventType: 'message_sent', _count: { _all: 6 } }]
            : [{ eventType: 'message_sent', _count: { _all: 20 } }],
        ),
        count: jest.fn(async (args: { where: { AND?: unknown } }) =>
          args.where.AND ? 1 : 5,
        ),
      },
    });
    const out = await overviewService(prisma).overview(scope);
    expect(out.syntheticExcluded).toBe(true);
    expect(out.engagement.messages).toBe(14);
    expect(out.aiQuality.inventoryMisses).toBe(4);
    expect(prisma.conversation.findMany.mock.calls[0][0].where).toMatchObject({
      tenantId: 't1',
      state: { path: ['synthetic'], equals: true },
    });
    expect(prisma.conversation.count.mock.calls[0][0].where).toMatchObject({
      id: { notIn: ['c-syn'] },
    });
    // A lead with no conversation is real traffic and must stay counted.
    expect(prisma.lead.count.mock.calls[0][0].where).toMatchObject({
      AND: [
        {
          OR: [
            { conversationId: null },
            { conversationId: { notIn: ['c-syn'] } },
          ],
        },
      ],
    });
  });

  it('includeSynthetic counts everything and does no extra lookups', async () => {
    const prisma = emptyPrisma({
      analyticsEvent: {
        groupBy: jest
          .fn()
          .mockResolvedValue([
            { eventType: 'message_sent', _count: { _all: 20 } },
          ]),
        count: jest.fn().mockResolvedValue(5),
      },
    });
    const out = await overviewService(prisma).overview(scope, {
      includeSynthetic: true,
    });
    expect(out.syntheticExcluded).toBe(false);
    expect(out.engagement.messages).toBe(20);
    expect(prisma.conversation.findMany).not.toHaveBeenCalled();
    expect(prisma.analyticsEvent.groupBy).toHaveBeenCalledTimes(1);
    expect(prisma.analyticsEvent.count).toHaveBeenCalledTimes(1);
  });
});

describe('OperationsService.integrations', () => {
  const conn = (o: Record<string, unknown>) => ({
    id: 'c',
    provider: 'TWILIO',
    capability: 'messaging',
    enabled: true,
    liveReady: true,
    healthStatus: 'HEALTHY',
    lastSuccessAt: null,
    lastError: null,
    lastHealthAt: null,
    syncCursor: null,
    circuitOpenUntil: null,
    locationId: null,
    config: {},
    secrets: [{ id: 's' }],
    ...o,
  });

  it('reports SMS as awaiting configuration only when no live Twilio connection exists', async () => {
    const none = await overviewService(emptyPrisma()).integrations({
      tenantId: 't1',
      locationId: null,
    });
    expect(none.messaging.sms).toBe('awaiting_provider_configuration');

    const prisma = emptyPrisma({
      integrationConnection: {
        findMany: jest.fn().mockResolvedValue([conn({})]),
      },
    });
    const live = await overviewService(prisma).integrations({
      tenantId: 't1',
      locationId: null,
    });
    expect(live.messaging.sms).toBe('configured');
    // No customer email adapter and no live voice provider are wired: still honest.
    expect(live.messaging.email).toBe('awaiting_provider_configuration');
    expect(live.messaging.voice).toBe('awaiting_provider_configuration');
  });

  it('a connection that is disabled, not live-ready or has no credential is not "configured"', async () => {
    for (const bad of [
      { enabled: false },
      { liveReady: false },
      { secrets: [] },
    ]) {
      const prisma = emptyPrisma({
        integrationConnection: {
          findMany: jest.fn().mockResolvedValue([conn(bad)]),
        },
      });
      const out = await overviewService(prisma).integrations({
        tenantId: 't1',
        locationId: null,
      });
      expect(out.messaging.sms).toBe('awaiting_provider_configuration');
    }
  });

  it('shows only the selected rooftop’s connections plus tenant-wide ones', async () => {
    const prisma = emptyPrisma();
    await overviewService(prisma).integrations({
      tenantId: 't1',
      locationId: 'l1',
    });
    expect(
      prisma.integrationConnection.findMany.mock.calls[0][0].where,
    ).toEqual({
      tenantId: 't1',
      OR: [{ locationId: 'l1' }, { locationId: null }],
    });
    const all = emptyPrisma();
    await overviewService(all).integrations({
      tenantId: 't1',
      locationId: null,
    });
    expect(all.integrationConnection.findMany.mock.calls[0][0].where).toEqual({
      tenantId: 't1',
    });
  });
});

describe('OperationsService.leadDeliveryStatus', () => {
  it('returns the latest delivery per lead with its real status, scoped to the caller', async () => {
    const at = new Date('2026-12-09T10:00:00Z');
    const prisma = emptyPrisma({
      leadDelivery: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'd2',
            leadId: 'lead-1',
            status: 'ACCEPTED',
            deliveryMode: 'live',
            createdAt: at,
          },
          {
            id: 'd3',
            leadId: 'lead-2',
            status: 'BLOCKED',
            deliveryMode: null,
            createdAt: at,
          },
        ]),
      },
    });
    const out = await overviewService(prisma).leadDeliveryStatus({
      tenantId: 't1',
      locationId: 'l1',
    });
    expect(out).toEqual({
      'lead-1': {
        deliveryId: 'd2',
        status: 'ACCEPTED',
        deliveryMode: 'live',
        at,
      },
      'lead-2': { deliveryId: 'd3', status: 'BLOCKED', deliveryMode: null, at },
    });
    expect(prisma.leadDelivery.findMany.mock.calls[0][0]).toMatchObject({
      where: { tenantId: 't1', locationId: 'l1' },
      distinct: ['leadId'],
      orderBy: { createdAt: 'desc' },
    });
  });
});
