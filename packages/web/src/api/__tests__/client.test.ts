import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { accessKey, apiFetch, checkAccess, isChannelPath, resetAccessCheck } from '../client.js';
import { useAuthStore } from '../../stores/auth.store.js';
import { useIdentityCheckStore } from '../../stores/identity-check.store.js';
import type { ChannelGroupId } from '@galvanigraph/core-models';
import { UNIT_WAIT } from '../../../../test-limits.js';

const SIGNED_IN = {
  id: 'u1', username: 'kpatel', email: 'kpatel@example.test', role: 'deployer',
  permissions: ['channels:read', 'channels:deploy'],
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function stubFetch(refreshBody: unknown): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(json(401, { success: false, error: { code: 'UNAUTHORIZED', message: 'expired' } }))
    .mockResolvedValueOnce(json(200, refreshBody))
    .mockResolvedValueOnce(json(200, { success: true, data: { ok: true } }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

beforeEach(() => {
  localStorage.clear();
  useAuthStore.getState().setAuth(SIGNED_IN, 'old-token');
});

afterEach(() => {
  vi.unstubAllGlobals();
  useAuthStore.getState().clearAuth();
});

describe('apiFetch refresh', () => {
  it('replaces the stored user and permissions with the ones the refresh returns', async () => {
    const fetchMock = stubFetch({
      success: true,
      data: {
        accessToken: 'new-token',
        user: { ...SIGNED_IN, role: 'viewer', permissions: ['channels:read'], mustChangePassword: false },
      },
    });

    const result = await apiFetch('/channels');

    expect(result.success).toBe(true);
    const state = useAuthStore.getState();
    expect(state.accessToken).toBe('new-token');
    expect(state.user?.role).toBe('viewer');
    expect(state.user?.permissions).toEqual(['channels:read']);
    expect(fetchMock).toHaveBeenLastCalledWith('/api/v1/channels', expect.objectContaining({
      headers: expect.objectContaining({ Authorization: 'Bearer new-token' }) as unknown,
    }));
  });

  it('keeps the scoped grants the refresh returns, so screens that depend on scope keep working', async () => {
    const grants = [{ permission: 'channels:write', scope: ['g1', 'g2'] }, { permission: 'channels:read', scope: 'all' }];
    stubFetch({ success: true, data: { accessToken: 'new-token', user: { ...SIGNED_IN, grants } } });
    await apiFetch('/channels');
    expect(useAuthStore.getState().user?.grants).toEqual(grants);
  });

  it('drops grants it cannot read rather than storing them half-read', async () => {
    stubFetch({ success: true, data: { accessToken: 'new-token', user: { ...SIGNED_IN, grants: [{ permission: 'channels:write', scope: 7 }] } } });
    await apiFetch('/channels');
    expect(useAuthStore.getState().user?.grants).toBeUndefined();
    expect(useAuthStore.getState().user?.permissions).toEqual(SIGNED_IN.permissions);
  });

  it('takes the forced password change flag from the refresh', async () => {
    stubFetch({ success: true, data: { accessToken: 'new-token', user: { ...SIGNED_IN, mustChangePassword: true } } });

    await apiFetch('/channels');

    expect(useAuthStore.getState().mustChangePassword).toBe(true);
  });

  it('keeps the stored user when the refresh answer carries none', async () => {
    stubFetch({ success: true, data: { accessToken: 'new-token' } });

    await apiFetch('/channels');

    expect(useAuthStore.getState().accessToken).toBe('new-token');
    expect(useAuthStore.getState().user?.permissions).toEqual(SIGNED_IN.permissions);
  });

  it('signs out when the refresh is refused', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(json(401, { success: false }))
      .mockResolvedValueOnce(json(401, { success: false }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await apiFetch('/channels');

    expect(result.success).toBe(false);
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
  });

  // The server cannot check the session, which says nothing about it (#473).
  it.each([
    ['answers 503', (): Promise<Response> => Promise.resolve(json(503, { success: false, error: { code: 'UNAVAILABLE', message: 'try again' } }))],
    ['is rate limited', (): Promise<Response> => Promise.resolve(json(429, { success: false }))],
    ['cannot be reached', (): Promise<Response> => Promise.reject(new TypeError('Failed to fetch'))],
  ])('stays signed in, with the same token, when the refresh %s', async (_label, refreshAnswer) => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(json(401, { success: false }))
      .mockImplementationOnce(refreshAnswer);
    vi.stubGlobal('fetch', fetchMock);

    const result = await apiFetch('/channels');

    expect(result).toEqual({ success: false, error: { code: 'UNAVAILABLE', message: expect.any(String) } });
    expect(useAuthStore.getState().isAuthenticated).toBe(true);
    expect(useAuthStore.getState().accessToken).toBe('old-token');
  });

  it('signs out when the refresh is refused with another 4xx', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(json(401, { success: false }))
      .mockResolvedValueOnce(json(403, { success: false })));

    await apiFetch('/channels');

    expect(useAuthStore.getState().isAuthenticated).toBe(false);
  });

  it('stays signed in when a request answers 503', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(json(503, { success: false, error: { code: 'UNAVAILABLE', message: 'try again' } })));

    const result = await apiFetch('/channels');

    expect(result).toEqual({ success: false, error: { code: 'UNAVAILABLE', message: 'try again' } });
    expect(useAuthStore.getState().isAuthenticated).toBe(true);
  });
});

describe('a request belongs to the sign-in it was started under', () => {
  const NEXT = { ...SIGNED_IN, id: 'u2', username: 'mrossi' };
  const PATH = '/api/v1/channels/deploy';
  const refusal = (): Response => json(401, { success: false, error: { code: 'UNAUTHORIZED', message: 'expired' } });
  const signInAs = (user: typeof SIGNED_IN): void => {
    useAuthStore.getState().clearAuth();
    useAuthStore.getState().setAuth(user, 'next-token');
  };
  const deploy = (): ReturnType<typeof apiFetch> => apiFetch('/channels/deploy', { method: 'POST', body: { ids: ['c1'] } });

  /** The first answer of each route is its first entry, and so on. */
  function answering(routes: Readonly<Record<string, ReadonlyArray<() => Response>>>): ReturnType<typeof vi.fn> {
    const asked = new Map<string, number>();
    const fetchMock = vi.fn(async (url: string) => {
      const n = asked.get(url) ?? 0;
      asked.set(url, n + 1);
      return Promise.resolve(routes[url]?.[n]?.() ?? json(200, { success: true, data: {} }));
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }
  const sentTo = (fetchMock: ReturnType<typeof vi.fn>, url: string): unknown[] => fetchMock.mock.calls.filter((c) => c[0] === url).map((c) => c[1] as unknown);

  it.each([
    ['someone else signed in', NEXT],
    ['the same person signed out and in again', SIGNED_IN],
  ])('is not sent again after a 401 once %s', async (_when, user) => {
    const fetchMock = answering({ [PATH]: [() => { signInAs(user); return refusal(); }] });

    expect(await deploy()).toMatchObject({ success: false, error: { code: 'UNAUTHORIZED' } });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(useAuthStore.getState().accessToken).toBe('next-token');
  });

  it('is not sent again when someone else signs in while the session is being renewed', async () => {
    const fetchMock = answering({
      [PATH]: [refusal],
      '/api/v1/auth/refresh': [() => { signInAs(NEXT); return json(200, { success: true, data: { accessToken: 'late-token', user: SIGNED_IN } }); }],
    });

    expect(await deploy()).toMatchObject({ success: false, error: { code: 'UNAUTHORIZED' } });

    expect(sentTo(fetchMock, PATH)).toHaveLength(1);
  });

  it('is not sent again when the renewal finds that another tab signed in as someone else', async () => {
    const fetchMock = answering({
      [PATH]: [refusal],
      '/api/v1/auth/refresh': [() => json(200, { success: true, data: { accessToken: 'their-token', user: NEXT } })],
    });

    expect(await deploy()).toMatchObject({ success: false, error: { code: 'UNAUTHORIZED' } });

    expect(sentTo(fetchMock, PATH)).toHaveLength(1);
    expect(useAuthStore.getState().user?.id).toBe('u2');
  });

  it('is sent again, once and as it was, when the same sign-in is renewed', async () => {
    const fetchMock = answering({
      [PATH]: [refusal],
      '/api/v1/auth/refresh': [() => json(200, { success: true, data: { accessToken: 'new-token', user: SIGNED_IN } })],
    });

    expect((await deploy()).success).toBe(true);

    expect(sentTo(fetchMock, PATH)).toMatchObject([
      { method: 'POST', body: '{"ids":["c1"]}', headers: { Authorization: 'Bearer old-token' } },
      { method: 'POST', body: '{"ids":["c1"]}', headers: { Authorization: 'Bearer new-token' } },
    ]);
  });

  it.each([
    ['before the server answered', null],
    ['while its answer was being read', 200],
    ['while the reason of a failure was being read', 500],
  ])('ends at a sign-out %s, and says so', async (_when, status) => {
    const ended = (signal: AbortSignal): Promise<never> => new Promise((_resolve, reject) => { signal.addEventListener('abort', () => { reject(signal.reason as Error); }); });
    let reached = (): void => undefined;
    const underWay = new Promise<void>((resolve) => { reached = resolve; });
    vi.stubGlobal('fetch', vi.fn((_url: string, { signal }: { readonly signal: AbortSignal }) => {
      if (status === null) { reached(); return ended(signal); }
      return Promise.resolve({ ok: status === 200, status, json: () => { reached(); return ended(signal); } });
    }));
    const request = deploy();
    const outcome = expect(request).rejects.toThrow('You were signed out before the server answered.');
    await underWay;

    useAuthStore.getState().clearAuth();

    await outcome;
  });

  it('still ends when its caller gives it up', async () => {
    vi.stubGlobal('fetch', vi.fn((_url: string, { signal }: { readonly signal: AbortSignal }) => { signal.throwIfAborted(); return Promise.resolve(json(200, {})); }));

    await expect(apiFetch('/channels', { signal: AbortSignal.abort(new Error('given up')) })).rejects.toThrow('given up');
  });
});

describe('a change that needs the person to confirm who they are (D-631)', () => {
  const refusal = (): Response => json(401, { success: false, error: { code: 'REAUTH_REQUIRED', message: 'Confirm that it is you.' } });
  const done = (): Response => json(200, { success: true, data: { ok: true } });
  const answer = async (confirmed: boolean): Promise<void> => {
    await vi.waitFor(() => { expect(useIdentityCheckStore.getState().answer).not.toBeNull(); }, UNIT_WAIT);
    useIdentityCheckStore.getState().answer?.(confirmed);
  };

  it('asks, and sends the change once more with the same body, without renewing the session', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(refusal()).mockResolvedValueOnce(done());
    vi.stubGlobal('fetch', fetchMock);

    const sent = apiFetch('/roles', { method: 'POST', body: { name: 'Lab' } });
    await answer(true);

    expect(await sent).toEqual({ success: true, data: { ok: true } });
    expect(fetchMock.mock.calls.map(([url]) => url as string)).toEqual(['/api/v1/roles', '/api/v1/roles']);
    expect(fetchMock).toHaveBeenLastCalledWith('/api/v1/roles', expect.objectContaining({ method: 'POST', body: '{"name":"Lab"}' }));
    expect(useIdentityCheckStore.getState().answer).toBeNull();
  });

  it('sends nothing more when they cancel, says so, and asks again the next time', async () => {
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(refusal()));
    vi.stubGlobal('fetch', fetchMock);

    const sent = apiFetch('/roles', { method: 'POST', body: {} });
    await answer(false);

    expect(await sent).toMatchObject({ success: false, error: { code: 'REAUTH_REQUIRED', message: expect.stringContaining('not done') as unknown } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const next = apiFetch('/roles', { method: 'POST', body: {} });
    await answer(false);
    await next;
  });

  it('asks once for several changes refused at the same time', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(refusal()).mockResolvedValueOnce(refusal()).mockImplementation(() => Promise.resolve(done()));
    vi.stubGlobal('fetch', fetchMock);

    const both = Promise.all([apiFetch('/roles/1', { method: 'DELETE' }), apiFetch('/roles/2', { method: 'DELETE' })]);
    await vi.waitFor(() => { expect(fetchMock).toHaveBeenCalledTimes(2); }, UNIT_WAIT);
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    await answer(true);

    expect((await both).map((r) => r.success)).toEqual([true, true]);
  });

  it('gives up when the person signs out meanwhile, and sends nothing for the next one', async () => {
    const fetchMock = vi.fn().mockResolvedValue(refusal());
    vi.stubGlobal('fetch', fetchMock);

    const sent = apiFetch('/roles', { method: 'POST', body: {} });
    await vi.waitFor(() => { expect(useIdentityCheckStore.getState().answer).not.toBeNull(); }, UNIT_WAIT);
    useAuthStore.getState().clearAuth();

    expect((await sent).success).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(useIdentityCheckStore.getState().answer).toBeNull();
  });

  it('renews an expired token first, and asks when the renewed session needs it', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(json(401, { success: false, error: { code: 'UNAUTHORIZED', message: 'expired' } }))
      .mockResolvedValueOnce(json(200, { success: true, data: { accessToken: 'new-token', user: SIGNED_IN } }))
      .mockResolvedValueOnce(refusal())
      .mockResolvedValueOnce(done());
    vi.stubGlobal('fetch', fetchMock);

    const sent = apiFetch('/roles', { method: 'POST', body: {} });
    await answer(true);

    expect((await sent).success).toBe(true);
    expect(fetchMock).toHaveBeenLastCalledWith('/api/v1/roles', expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer new-token' }) as unknown }));
  });
});

describe('access check (D-310)', () => {
  const groups = (...ids: string[]): readonly ChannelGroupId[] => ids as ChannelGroupId[];
  const refreshed = (grants: unknown): Response => json(200, { success: true, data: { accessToken: 'new-token', user: { ...SIGNED_IN, grants } } });

  beforeEach(() => { resetAccessCheck(); });

  it('refreshes after a 404 and notes that the access changed', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(json(404, { success: false, error: { code: 'NOT_FOUND', message: 'Channel not found' } }))
      .mockResolvedValueOnce(refreshed([{ permission: 'channels:read', scope: ['g1'] }]));
    vi.stubGlobal('fetch', fetchMock);

    const result = await apiFetch('/channels/0b6f1c2e-1111-4222-8333-944445555666');

    expect(result.success).toBe(false);
    await vi.waitFor(() => { expect(useAuthStore.getState().accessChangedAt).not.toBeNull(); }, UNIT_WAIT);
    expect(fetchMock).toHaveBeenLastCalledWith('/api/v1/auth/refresh', expect.anything());
  });

  it('notes nothing when a refresh finds the same access', async () => {
    useAuthStore.getState().setAccessChanged(null);
    useAuthStore.getState().setAuth({ ...SIGNED_IN, grants: [{ permission: 'channels:read', scope: groups('g1') }] }, 'old-token');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(refreshed([{ permission: 'channels:read', scope: ['g1'] }])));

    await checkAccess(true);

    expect(useAuthStore.getState().accessChangedAt).toBeNull();
  });

  it('checks only after a 404 from a route for one channel', () => {
    expect(isChannelPath('/channels/0b6f1c2e-1111-4222-8333-944445555666')).toBe(true);
    expect(isChannelPath('/channels/0b6f1c2e-1111-4222-8333-944445555666/messages?limit=25')).toBe(true);
    expect(isChannelPath('/channels')).toBe(false);
    expect(isChannelPath('/channels/statistics')).toBe(false);
    expect(isChannelPath('/alerts/0b6f1c2e-1111-4222-8333-944445555666')).toBe(false);
  });

  it('retries a 401 with a token a refresh stored meanwhile, before rotating the session again', async () => {
    const fetchMock = vi.fn().mockImplementationOnce(async () => {
      // A refresh elsewhere finished while this request was in flight.
      useAuthStore.getState().setAccessToken('rotated-token');
      return json(401, { success: false });
    }).mockResolvedValueOnce(json(200, { success: true, data: { ok: true } }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await apiFetch('/channels');

    expect(result.success).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenLastCalledWith('/api/v1/channels', expect.objectContaining({
      headers: expect.objectContaining({ Authorization: 'Bearer rotated-token' }) as unknown,
    }));
  });

  it('compares scopes regardless of order', () => {
    const a = accessKey({ ...SIGNED_IN, grants: [{ permission: 'channels:read', scope: groups('g2', 'g1') }] });
    const b = accessKey({ ...SIGNED_IN, grants: [{ permission: 'channels:read', scope: groups('g1', 'g2') }] });
    expect(a).toBe(b);
    expect(a).not.toBe(accessKey({ ...SIGNED_IN, grants: [{ permission: 'channels:read', scope: 'all' }] }));
  });
});
