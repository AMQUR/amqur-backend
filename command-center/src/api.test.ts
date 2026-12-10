import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ApiError, session, clearSession, tryRestore, setupMfa, isMfaCurrentCodeRequired } from './api';

if (typeof globalThis.sessionStorage === 'undefined') {
  const store = new Map<string, string>();
  globalThis.sessionStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
    removeItem: (k: string) => store.delete(k),
    clear: () => store.clear(),
    get length() {
      return store.size;
    },
    key: (i: number) => Array.from(store.keys())[i] ?? null,
  };
}

describe('Command Center API client', () => {
  beforeEach(() => {
    clearSession();
    vi.restoreAllMocks();
    sessionStorage.clear();
  });

  it('ApiError instantiates with status and message', () => {
    const err = new ApiError(403, 'Forbidden action');
    expect(err.status).toBe(403);
    expect(err.message).toBe('Forbidden action');
    expect(err).toBeInstanceOf(Error);
  });

  it('session manages listeners and user state cleanly', () => {
    let callCount = 0;
    const unsub = session.subscribe(() => {
      callCount++;
    });
    expect(session.user).toBeNull();
    clearSession();
    expect(callCount).toBe(1);
    unsub();
    clearSession();
    expect(callCount).toBe(1);
  });

  it('tryRestore returns false when no refresh token stored', async () => {
    const restored = await tryRestore();
    expect(restored).toBe(false);
  });
});

describe('acting dealership', () => {
  it('adds tenantId only to CRM Workforce calls, never to switching or group stop', async () => {
    const { setActingTenant, withActingTenant } = await import('./api');
    expect(withActingTenant('/ops/crm-workforce/status?locationId=a')).toBe('/ops/crm-workforce/status?locationId=a');
    setActingTenant('t2');
    expect(withActingTenant('/ops/crm-workforce/status?locationId=a')).toBe('/ops/crm-workforce/status?locationId=a&tenantId=t2');
    expect(withActingTenant('/ops/crm-workforce/admin/staff')).toBe('/ops/crm-workforce/admin/staff?tenantId=t2');
    expect(withActingTenant('/ops/crm-workforce/admin/my-dealerships')).toBe('/ops/crm-workforce/admin/my-dealerships');
    expect(withActingTenant('/ops/crm-workforce/admin/group-stop')).toBe('/ops/crm-workforce/admin/group-stop');
    expect(withActingTenant('/leads?x=1')).toBe('/leads?x=1');
    expect(withActingTenant('/ops/crm-workforce/status?tenantId=t9')).toBe('/ops/crm-workforce/status?tenantId=t9');
    setActingTenant(null);
  });

  it('first MFA enrolment sends no body; re-enrolment sends the current code', async () => {
    const calls: RequestInit[] = [];
    vi.stubGlobal('fetch', (_url: string, init: RequestInit) => {
      calls.push(init);
      return Promise.resolve(new Response(JSON.stringify({ secret: 'S', otpauthUri: 'otpauth://x' }), { status: 200 }));
    });
    await setupMfa();
    expect(calls[0].body).toBeUndefined();
    await setupMfa(' 123456 ');
    expect(calls[1].body).toBe(JSON.stringify({ code: '123456' }));
    vi.unstubAllGlobals();
  });

  it('recognises the "current code required" answer and nothing else', async () => {
    vi.stubGlobal('fetch', () =>
      Promise.resolve(new Response(JSON.stringify({ message: 'mfa_current_code_required' }), { status: 403 })),
    );
    const err = await setupMfa().catch((e: unknown) => e);
    expect(isMfaCurrentCodeRequired(err)).toBe(true);
    expect(isMfaCurrentCodeRequired(new ApiError(403, 'Forbidden'))).toBe(false);
    expect(isMfaCurrentCodeRequired(new ApiError(401, 'mfa_current_code_required'))).toBe(false);
    vi.unstubAllGlobals();
  });
});
