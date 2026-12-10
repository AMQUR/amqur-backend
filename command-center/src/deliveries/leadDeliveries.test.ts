import { describe, it, expect } from 'vitest';
import { LADDER, appointmentUpdateText, type AppointmentUpdate, assertAcceptedBody, deliveryModeLabel, actorLabel, blockedReasonText, capability, isConfirmedInCrm, listPath, needsAttention, reconcileBody, routeReadiness, statusLabel, statusSummary, statusTone, tally, type LeadDeliveryRoute, type LeadDeliveryStatus } from './leadDeliveries';

const ALL: LeadDeliveryStatus[] = ['QUEUED', 'SENT', 'ACCEPTED', 'DELIVERED', 'CRM_PARSED', 'CRM_MATCHED', 'CRM_REJECTED', 'FAILED', 'DEAD', 'BLOCKED'];

describe('lead delivery ledger helpers', () => {
  it('only CRM_MATCHED counts as in the CRM, and only it gets the success tone', () => {
    for (const s of ALL) {
      expect(isConfirmedInCrm(s)).toBe(s === 'CRM_MATCHED');
      expect(statusTone(s) === 'ok').toBe(s === 'CRM_MATCHED');
    }
  });
  it('never words an unproven state as delivered to or in the CRM', () => {
    for (const s of ['QUEUED', 'SENT', 'ACCEPTED', 'DELIVERED', 'CRM_PARSED'] as LeadDeliveryStatus[]) {
      expect(statusSummary(s)).not.toMatch(/^Confirmed in CRM$/);
    }
    expect(statusSummary('ACCEPTED')).toMatch(/not confirmed in CRM/);
    expect(statusSummary('DELIVERED')).toMatch(/not confirmed in CRM/);
    expect(LADDER.find((l) => l.status === 'ACCEPTED')!.evidence).toMatch(/Not proof of delivery/);
  });
  it('keeps the ladder in evidence order', () => {
    expect(LADDER.map((l) => l.status)).toEqual(['QUEUED', 'SENT', 'ACCEPTED', 'DELIVERED', 'CRM_PARSED', 'CRM_MATCHED']);
  });
  it('flags the states staff must chase by hand', () => {
    expect(ALL.filter(needsAttention)).toEqual(['CRM_REJECTED', 'FAILED', 'DEAD', 'BLOCKED']);
  });
  it('explains block reasons in plain language and falls back to the code', () => {
    expect(blockedReasonText('route_unverified')).toMatch(/not been verified/);
    expect(blockedReasonText('something_new')).toBe('Reason code: something_new');
    expect(blockedReasonText(null)).toBe('No reason recorded.');
  });
  it('mirrors the server role rules', () => {
    expect(capability({ status: 'FAILED' }, 'ADMIN')).toEqual({
      canReplay: true,
      canReconcile: false,
      canAssertAccepted: false,
    });
    expect(capability({ status: 'FAILED' }, 'MANAGER').canReplay).toBe(false);
    expect(capability({ status: 'ACCEPTED' }, 'MANAGER')).toEqual({
      canReplay: false,
      canReconcile: true,
      canAssertAccepted: false,
    });
    expect(capability({ status: 'ACCEPTED' }, 'STAFF').canReconcile).toBe(false);
    expect(capability({ status: 'CRM_MATCHED' }, 'SUPER_ADMIN')).toEqual({
      canReplay: false,
      canReconcile: false,
      canAssertAccepted: false,
    });
    expect(
      capability(
        {
          status: 'SENT',
          providerMessageId: '<lead-delivery.d1@amqur.example.invalid>',
          lastErrorCode: 'send_dispatched',
        },
        'ADMIN',
      ).canAssertAccepted,
    ).toBe(true);
    expect(
      capability(
        {
          status: 'SENT',
          providerMessageId: '<lead-delivery.d1@amqur.example.invalid>',
          lastErrorCode: 'send_dispatched',
        },
        'MANAGER',
      ).canAssertAccepted,
    ).toBe(false);
  });
  it('requires a CRM record reference to mark a lead as in the CRM', () => {
    expect(() => reconcileBody('CRM_MATCHED', '  ')).toThrow(/record reference/);
    expect(reconcileBody('CRM_MATCHED', ' OPP-1 ', ' checked ')).toEqual({ result: 'CRM_MATCHED', crmRecordRef: 'OPP-1', note: 'checked' });
    expect(reconcileBody('CRM_REJECTED')).toEqual({ result: 'CRM_REJECTED' });
  });
  it('requires matching external evidence and attestation to assert acceptance without resending', () => {
    const mid = '<lead-delivery.d1@amqur.example.invalid>';
    expect(() =>
      assertAcceptedBody({
        note: 'short',
        evidenceKind: 'mailbox_message_id',
        evidenceReference: mid,
        durableMessageId: mid,
        externalAttestation: true,
      }),
    ).toThrow(/8 characters/);
    expect(() =>
      assertAcceptedBody({
        note: 'Seen in sandbox mailbox capture',
        evidenceKind: 'mailbox_message_id',
        evidenceReference: mid,
        durableMessageId: mid,
        externalAttestation: false,
      }),
    ).toThrow(/outside AMQUR/);
    expect(() =>
      assertAcceptedBody({
        note: 'Seen in sandbox mailbox capture',
        evidenceKind: 'mailbox_message_id',
        evidenceReference: '<other@x>',
        durableMessageId: mid,
        externalAttestation: true,
      }),
    ).toThrow(/exactly match/);
    expect(
      assertAcceptedBody({
        note: '  Seen in sandbox mailbox capture  ',
        evidenceKind: 'mailbox_message_id',
        evidenceReference: mid,
        durableMessageId: mid,
        externalAttestation: true,
      }),
    ).toEqual({
      note: 'Seen in sandbox mailbox capture',
      evidenceKind: 'mailbox_message_id',
      evidenceReference: mid,
      externalAttestation: true,
    });
  });
  it('builds list paths', () => {
    expect(listPath('ALL')).toBe('/ops/lead-deliveries');
    expect(listPath('BLOCKED', 'loc1')).toBe('/ops/lead-deliveries?status=BLOCKED&locationId=loc1');
  });
  it('describes route readiness without overstating it', () => {
    const base: LeadDeliveryRoute = { id: 'r', locationId: 'l', department: 'SALES', environment: 'PRODUCTION', enabled: true, destinationMasked: 'l***@d***.net', format: 'XML_BODY', verified: false, verifiedAt: null, productionEnabled: false };
    expect(routeReadiness(base)).toEqual({ label: 'Not verified — cannot send', tone: 'warn' });
    expect(routeReadiness({ ...base, verified: true }).label).toMatch(/not approved for live/);
    expect(routeReadiness({ ...base, verified: true, productionEnabled: true }).tone).toBe('ok');
    expect(routeReadiness({ ...base, environment: 'SANDBOX', verified: true }).label).toMatch(/Sandbox only/);
  });
  it('tallies without counting unproven deliveries as in the CRM', () => {
    expect(tally([{ status: 'ACCEPTED' }, { status: 'CRM_MATCHED' }, { status: 'BLOCKED' }, { status: 'DELIVERED' }])).toEqual({ total: 4, inCrm: 1, unconfirmed: 2, attention: 1 });
  });
  it('labels pipeline steps as automatic and only real staff actions as staff', () => {
    expect(actorLabel(null)).toBe('automatic');
    expect(actorLabel('system')).toBe('automatic');
    expect(actorLabel('system:outbox')).toBe('automatic');
    expect(actorLabel('cli:adf-sandbox-demo')).toBe('automatic');
    expect(actorLabel('cmwmxuser0001')).toBe('by staff');
  });
  it('labels a test hand-off so it cannot be read as a real one, and explains the newer block reasons', () => {
    expect(deliveryModeLabel('sandbox')).toMatch(/not sent to the store/);
    expect(deliveryModeLabel('live')).toBe('Live delivery');
    expect(deliveryModeLabel(null)).toBeNull();
    expect(deliveryModeLabel(undefined)).toBeNull();
    expect(blockedReasonText('sandbox_in_production')).toMatch(/Nothing was sent/);
    expect(blockedReasonText('lead_location_changed')).toMatch(/another rooftop/);
  });
  it('appointment updates keep what happened apart from whether the CRM was told, and never call a demo booking real', () => {
    const base: AppointmentUpdate = { id: 'u', appointmentId: 'a', state: 'CONFIRMED', status: 'NOT_SENT', reason: 'destination_does_not_accept_updates', sandboxReceipt: false, deliveryMode: null, sentAt: null, acceptedAt: null, createdAt: '2026-11-19T00:00:00Z' };
    expect(appointmentUpdateText(base)).toEqual({ what: 'Confirmed by the scheduling provider', delivery: expect.stringMatching(/^Not sent/) });
    expect(appointmentUpdateText({ ...base, sandboxReceipt: true }).what).toMatch(/Demo scheduler booking \(not a real appointment\)/);
    expect(appointmentUpdateText({ ...base, state: 'SCHEDULED' }).what).toMatch(/no scheduler confirmation/);
    const accepted = appointmentUpdateText({ ...base, status: 'ACCEPTED', deliveryMode: 'sandbox', reason: null });
    expect(accepted.delivery).toMatch(/not confirmed in the CRM/);
    expect(accepted.delivery).toMatch(/Test delivery/);
    expect(appointmentUpdateText({ ...base, status: 'BLOCKED', reason: 'no_consent_basis' }).delivery).toMatch(/no_consent_basis/);
  });

  it('list labels keep every delivery state distinct and never say "Success"', () => {
    const all: LeadDeliveryStatus[] = ['QUEUED', 'SENT', 'ACCEPTED', 'DELIVERED', 'CRM_PARSED', 'CRM_MATCHED', 'CRM_REJECTED', 'FAILED', 'DEAD', 'BLOCKED'];
    const labels = all.map(statusLabel);
    expect(new Set(labels).size).toBe(all.length);
    expect(labels.join(' ')).not.toMatch(/success/i);
    expect(statusLabel('QUEUED')).toBe('Queued');
    expect(statusLabel('SENT')).toBe('Sent');
    expect(statusLabel('ACCEPTED')).toBe('Accepted by mail provider');
    expect(statusLabel('DELIVERED')).toBe('Delivered');
    expect(statusLabel('CRM_MATCHED')).toBe('CRM matched');
    expect(statusLabel('FAILED')).toBe('Failed');
    expect(statusLabel('BLOCKED')).toBe('Blocked');
  });
});
