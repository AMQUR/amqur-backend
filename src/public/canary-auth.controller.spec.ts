import { CanaryAuthController } from './canary-auth.controller';

describe('CanaryAuthController passes the caller to the service', () => {
  const user = { sub: 'user-1', role: 'ADMIN', tenantId: 'tenant-1' };
  const service = {
    issueInvite: jest.fn().mockResolvedValue({}),
    revokeInvite: jest.fn().mockResolvedValue({}),
  };
  const controller = new CanaryAuthController(service as never);

  it('issue: the tenant check runs against the token tenant, not the body', async () => {
    await controller.issueInvite(
      { tenantSlug: 'someone-else', locationSlug: 'store' } as never,
      user,
    );
    expect(service.issueInvite).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantSlug: 'someone-else',
        createdByUserId: 'user-1',
        actor: { role: 'ADMIN', tenantId: 'tenant-1' },
      }),
    );
  });

  it('revoke: scoped to the caller', async () => {
    await controller.revokeInvite({ jti: 'jti-12345678' } as never, user);
    expect(service.revokeInvite).toHaveBeenCalledWith(
      'jti-12345678',
      'user-1',
      {
        role: 'ADMIN',
        tenantId: 'tenant-1',
      },
    );
  });
});
