import {
  DeliveryEvidence,
  DeliveryStatus,
  LEAD_DELIVERY_STATUSES,
  PROVIDER_FAILURE_REASONS,
  transitionDelivery,
} from './lead-delivery-state';

const delivered: DeliveryEvidence = {
  kind: 'provider_delivery_callback',
  providerEventId: 'msg_fake_1',
};
const failure = (
  reason: (typeof PROVIDER_FAILURE_REASONS)[number],
  retryable = reason === 'soft_bounce',
): DeliveryEvidence => ({
  kind: 'provider_failure',
  providerEventId: 'msg_fake_2',
  reason,
  retryable,
});

describe('provider evidence in the delivery state machine', () => {
  it('every typed provider failure moves an ACCEPTED delivery to FAILED', () => {
    for (const r of PROVIDER_FAILURE_REASONS)
      expect(transitionDelivery('ACCEPTED', 'FAILED', failure(r))).toEqual({
        ok: true,
        noop: false,
        to: 'FAILED',
      });
  });

  it('only a soft bounce may be marked retryable', () => {
    expect(
      transitionDelivery('ACCEPTED', 'FAILED', failure('hard_bounce', true)).ok,
    ).toBe(false);
    expect(
      transitionDelivery('ACCEPTED', 'FAILED', failure('soft_bounce', false))
        .ok,
    ).toBe(false);
    expect(
      transitionDelivery('ACCEPTED', 'FAILED', {
        kind: 'provider_failure',
        providerEventId: '',
        reason: 'hard_bounce',
        retryable: false,
      }).ok,
    ).toBe(false);
  });

  it('an older bounce arriving after DELIVERED never downgrades it', () => {
    for (const r of ['hard_bounce', 'soft_bounce', 'provider_failed'] as const)
      expect(transitionDelivery('DELIVERED', 'FAILED', failure(r))).toEqual({
        ok: true,
        noop: true,
        reason: 'stale',
      });
  });

  it('a complaint is the one failure that can follow DELIVERED', () => {
    expect(
      transitionDelivery('DELIVERED', 'FAILED', failure('complaint')),
    ).toEqual({
      ok: true,
      noop: false,
      to: 'FAILED',
    });
  });

  it('no provider failure can undo CRM evidence', () => {
    for (const from of ['CRM_PARSED', 'CRM_MATCHED', 'CRM_REJECTED'] as const)
      for (const r of PROVIDER_FAILURE_REASONS)
        expect(transitionDelivery(from, 'FAILED', failure(r))).toEqual({
          ok: true,
          noop: true,
          reason: 'stale',
        });
  });

  it('a late "delivered" is a no-op after later evidence and illegal after a failure', () => {
    for (const from of ['DELIVERED', 'CRM_PARSED', 'CRM_MATCHED'] as const)
      expect(transitionDelivery(from, 'DELIVERED', delivered)).toMatchObject({
        ok: true,
        noop: true,
      });
    for (const from of [
      'FAILED',
      'DEAD',
      'BLOCKED',
      'QUEUED',
      'SENT',
      'CRM_REJECTED',
    ] as const)
      expect(transitionDelivery(from, 'DELIVERED', delivered).ok).toBe(false);
  });

  it('provider evidence is never accepted for a delivery no provider acknowledged', () => {
    for (const from of [null, 'QUEUED', 'SENT', 'BLOCKED', 'DEAD'] as const)
      expect(
        transitionDelivery(from, 'FAILED', failure('hard_bounce')).ok,
      ).toBe(false);
  });

  it('a transport error still cannot regress an acknowledged delivery', () => {
    expect(
      transitionDelivery('ACCEPTED', 'FAILED', {
        kind: 'transport_error',
        code: 'smtp_timeout',
        retryable: true,
      }),
    ).toEqual({ ok: true, noop: true, reason: 'stale' });
  });

  it('automatic re-queue exists only for a soft bounce, only from FAILED', () => {
    const retry = (
      reason: (typeof PROVIDER_FAILURE_REASONS)[number],
      attempt = 1,
    ) => ({ kind: 'provider_retry', reason, attempt }) as DeliveryEvidence;
    expect(
      transitionDelivery('FAILED', 'QUEUED', retry('soft_bounce')),
    ).toEqual({
      ok: true,
      noop: false,
      to: 'QUEUED',
    });
    for (const r of ['hard_bounce', 'complaint', 'provider_failed'] as const)
      expect(transitionDelivery('FAILED', 'QUEUED', retry(r)).ok).toBe(false);
    expect(
      transitionDelivery('FAILED', 'QUEUED', retry('soft_bounce', 0)).ok,
    ).toBe(false);
    for (const from of LEAD_DELIVERY_STATUSES.filter(
      (s) => s !== 'FAILED' && s !== 'QUEUED',
    ))
      expect(
        transitionDelivery(
          from as DeliveryStatus,
          'QUEUED',
          retry('soft_bounce'),
        ),
      ).not.toMatchObject({ noop: false });
  });

  it('CRM states are still reachable only from staff reconciliation evidence', () => {
    for (const to of ['CRM_PARSED', 'CRM_MATCHED'] as const) {
      expect(transitionDelivery('DELIVERED', to, delivered).ok).toBe(false);
      expect(transitionDelivery('ACCEPTED', to, failure('complaint')).ok).toBe(
        false,
      );
    }
    expect(
      transitionDelivery('DELIVERED', 'CRM_MATCHED', {
        kind: 'crm_reconciliation',
        result: 'MATCHED',
        crmRecordRef: null,
        actor: 'user_fake_1',
      }).ok,
    ).toBe(false);
  });
});
