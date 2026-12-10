import {
  CrmWfActionService,
  EXECUTING_LEASE_MS,
  executingLeaseMs,
} from './action.service';

const NOW = new Date('2026-12-09T12:00:00Z');

function setup(
  stuck: Array<{ id: string; tenantId: string }>,
  wonIds = stuck.map((s) => s.id),
) {
  const adapter = { executeWrite: jest.fn(), verifyWrite: jest.fn() };
  const prisma = {
    crmWfAction: {
      findMany: jest.fn().mockResolvedValue(stuck),
      updateMany: jest.fn(async ({ where }: { where: { id: string } }) => ({
        count: wonIds.includes(where.id) ? 1 : 0,
      })),
    },
    auditLog: { create: jest.fn().mockResolvedValue({}) },
  };
  const svc = new CrmWfActionService(
    prisma as never,
    { get: () => adapter } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  return { svc, prisma, adapter };
}

describe('CrmWfActionService.sweepStuckExecuting', () => {
  it('moves EXECUTING actions older than the lease to UNCERTAIN so reconcile can settle them', async () => {
    const s = setup([{ id: 'a1', tenantId: 't1' }]);
    expect(await s.svc.sweepStuckExecuting(NOW)).toBe(1);
    expect(s.prisma.crmWfAction.findMany.mock.calls[0][0].where).toEqual({
      status: 'EXECUTING',
      updatedAt: { lt: new Date(NOW.getTime() - EXECUTING_LEASE_MS) },
    });
    expect(s.prisma.crmWfAction.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'a1',
        status: 'EXECUTING',
        updatedAt: { lt: new Date(NOW.getTime() - EXECUTING_LEASE_MS) },
      },
      data: {
        status: 'UNCERTAIN',
        statusReason: 'executing_lease_expired_result_unknown',
      },
    });
    expect(s.prisma.auditLog.create.mock.calls[0][0].data).toMatchObject({
      tenantId: 't1',
      action: 'crmwf.action.uncertain',
      resource: 'CrmWfAction',
      resourceId: 'a1',
    });
  });

  it('never sends, retries or verifies anything itself', async () => {
    const s = setup([{ id: 'a1', tenantId: 't1' }]);
    await s.svc.sweepStuckExecuting(NOW);
    expect(s.adapter.executeWrite).not.toHaveBeenCalled();
    expect(s.adapter.verifyWrite).not.toHaveBeenCalled();
  });

  it('leaves an action alone when its own executor finished first', async () => {
    const s = setup([{ id: 'a1', tenantId: 't1' }], []);
    expect(await s.svc.sweepStuckExecuting(NOW)).toBe(0);
    expect(s.prisma.auditLog.create).not.toHaveBeenCalled();
  });

  it('does not touch APPROVED actions: nothing was sent, so nothing is uncertain', async () => {
    const s = setup([]);
    await s.svc.sweepStuckExecuting(NOW);
    expect(s.prisma.crmWfAction.findMany.mock.calls[0][0].where.status).toBe(
      'EXECUTING',
    );
  });

  it('never accepts a lease shorter than the execution lock', () => {
    expect(executingLeaseMs({})).toBe(EXECUTING_LEASE_MS);
    expect(executingLeaseMs({ CRM_WORKFORCE_EXECUTING_LEASE_MS: '1000' })).toBe(
      120_000,
    );
    expect(
      executingLeaseMs({ CRM_WORKFORCE_EXECUTING_LEASE_MS: '1800000' }),
    ).toBe(1_800_000);
  });
});
