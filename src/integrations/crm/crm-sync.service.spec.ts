import { CrmSyncService } from './crm-sync.service';

type Enqueue =
  | { status: 'enqueued'; deliveryId: string }
  | { status: 'exists'; deliveryId: string }
  | { status: 'skipped'; reason: string };

function make(opts: {
  adf: Enqueue | Error;
  deliveryStatus?: string;
  tekionFlag?: boolean;
  leadRow?: boolean;
}) {
  const prisma = {
    lead: {
      updateMany: jest.fn(),
      findFirst: jest.fn(async () => (opts.leadRow ? { id: 'lead-1' } : null)),
    },
    integrationConnection: { findFirst: jest.fn(async () => null) },
    leadDelivery: {
      findFirst: jest.fn(async () =>
        opts.deliveryStatus ? { status: opts.deliveryStatus } : null,
      ),
    },
  };
  const outbox = { enqueue: jest.fn(async () => ({ id: 'ev-1' })) };
  const flags = {
    resolve: jest.fn(async () => ({ tekionIntegration: !!opts.tekionFlag })),
  };
  const leadDelivery = {
    enqueueForLead: jest.fn(async () => {
      if (opts.adf instanceof Error) throw opts.adf;
      return opts.adf;
    }),
  };
  const Ctor = CrmSyncService as unknown as new (
    ...a: unknown[]
  ) => CrmSyncService;
  const svc = new Ctor(
    prisma,
    outbox,
    { registerHandler: jest.fn() },
    flags,
    { isLiveConfigured: () => false },
    {},
    { increment: jest.fn() },
    leadDelivery,
  );
  return { svc, outbox };
}

const call = (svc: CrmSyncService) =>
  svc.onLeadChanged('tenant-a', 'loc-a', 'lead-1', 'lead.created');

describe('CrmSyncService.onLeadChanged outcome', () => {
  const env = process.env.CRM_WEBHOOK_URL;
  beforeEach(() => delete process.env.CRM_WEBHOOK_URL);
  afterAll(() => {
    if (env === undefined) delete process.env.CRM_WEBHOOK_URL;
    else process.env.CRM_WEBHOOK_URL = env;
  });

  it('reports a newly queued ADF delivery', async () => {
    const { svc } = make({ adf: { status: 'enqueued', deliveryId: 'd-1' } });
    expect(await call(svc)).toEqual({ queued: true, routes: ['adf'] });
  });

  it.each(['QUEUED', 'SENT', 'ACCEPTED', 'DELIVERED', 'CRM_MATCHED'])(
    'reports an existing delivery in %s as queued',
    async (deliveryStatus) => {
      const { svc } = make({
        adf: { status: 'exists', deliveryId: 'd-1' },
        deliveryStatus,
      });
      expect(await call(svc)).toEqual({ queued: true, routes: ['adf'] });
    },
  );

  it.each(['BLOCKED', 'DEAD', 'FAILED', 'CRM_REJECTED'])(
    'does not report an existing delivery in %s as queued',
    async (deliveryStatus) => {
      const { svc } = make({
        adf: { status: 'exists', deliveryId: 'd-1' },
        deliveryStatus,
      });
      expect(await call(svc)).toEqual({ queued: false, routes: [] });
    },
  );

  it('reports nothing queued when every route is off', async () => {
    const { svc, outbox } = make({
      adf: { status: 'skipped', reason: 'flag_off' },
    });
    expect(await call(svc)).toEqual({ queued: false, routes: [] });
    expect(outbox.enqueue).not.toHaveBeenCalled();
  });

  it('reports nothing queued, and does not throw, when the enqueue fails', async () => {
    const { svc } = make({ adf: new Error('db down') });
    expect(await call(svc)).toEqual({ queued: false, routes: [] });
  });

  it('reports the generic CRM webhook as a route when it is enqueued', async () => {
    process.env.CRM_WEBHOOK_URL = 'https://crm.invalid/hook';
    const { svc, outbox } = make({
      adf: { status: 'skipped', reason: 'flag_off' },
      leadRow: true,
    });
    expect(await call(svc)).toEqual({ queued: true, routes: ['webhook'] });
    expect(outbox.enqueue).toHaveBeenCalledTimes(1);
  });
});
