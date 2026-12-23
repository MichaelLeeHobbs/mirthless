import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { refreshOrSignOut } from '../../api/client.js';
import { useAuthStore } from '../../stores/auth.store.js';
import { useNotificationStore } from '../../stores/notification.store.js';
import { signOut } from '../sign-out.js';
import { UNIT_WAIT } from '../../../../test-limits.js';

const USER = { id: 'u1', username: 'kpatel', email: 'k@example.test', role: 'viewer', permissions: [] } as const;
const STORAGE_KEY = 'galvanigraph_auth';

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status });
const refused = (status: number, code: string, message: string): Response => json(status, { success: false, error: { code, message } });

function answers(...responses: ReadonlyArray<Response | Error>): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn();
  for (const r of responses) {
    if (r instanceof Error) fetchMock.mockRejectedValueOnce(r);
    else fetchMock.mockResolvedValueOnce(r);
  }
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const signedIn = (): boolean => useAuthStore.getState().isAuthenticated && localStorage.getItem(STORAGE_KEY) !== null;

let otherTab: BroadcastChannel;

beforeEach(() => {
  otherTab = new BroadcastChannel('galvanigraph_signed_out');
  useAuthStore.getState().setAuth(USER, 't1');
});

afterEach(() => {
  otherTab.close();
  vi.unstubAllGlobals();
});

describe('signOut', () => {
  it('ends the session on the server, then forgets the user and tells the other tabs', async () => {
    const fetchMock = answers(json(200, { success: true, data: {} }));
    const told = new Promise((resolve) => { otherTab.onmessage = resolve; });

    expect(await signOut()).toBeNull();

    expect(fetchMock).toHaveBeenCalledExactlyOnceWith('/api/v1/auth/logout', expect.objectContaining({
      method: 'POST', headers: expect.objectContaining({ Authorization: 'Bearer t1' }) as unknown,
    }));
    expect(signedIn()).toBe(false);
    await told;
  });

  it.each([
    ['cannot end the session', refused(503, 'UNAVAILABLE', 'The session could not be ended.'), 'The session could not be ended.'],
    ['does not answer', new TypeError('Failed to fetch'), 'The server did not answer.'],
  ])('keeps the user signed in and says why when the server %s', async (_case, answer, why) => {
    answers(answer);
    expect(await signOut()).toBe(why);
    expect(signedIn()).toBe(true);
  });

  it('ends the session a refresh made while it was asking', async () => {
    const fetchMock = answers(
      refused(401, 'UNAUTHORIZED', 'Session expired or revoked'),
      json(200, { success: true, data: { accessToken: 't2', user: { ...USER } } }),
      json(200, { success: true, data: {} }),
    );

    expect(await signOut()).toBeNull();

    expect(fetchMock).toHaveBeenLastCalledWith('/api/v1/auth/logout', expect.objectContaining({
      headers: expect.objectContaining({ Authorization: 'Bearer t2' }) as unknown,
    }));
    expect(signedIn()).toBe(false);
  });

  it('is signed out when the server had already ended the session', async () => {
    answers(refused(401, 'UNAUTHORIZED', 'Session expired or revoked'), refused(401, 'UNAUTHORIZED', 'Invalid refresh token'));
    expect(await signOut()).toBeNull();
    expect(signedIn()).toBe(false);
  });

  it('is signed out when the account was disabled, which ended its sessions', async () => {
    answers(refused(403, 'ACCOUNT_DEACTIVATED', 'Account is deactivated'));
    expect(await signOut()).toBeNull();
    expect(signedIn()).toBe(false);
  });

  it('is signed out when another tab signs out while the server is being asked', async () => {
    vi.stubGlobal('fetch', vi.fn((_url: string, { signal, credentials }: RequestInit) => (credentials === 'omit'
      ? Promise.resolve(json(200, { success: true, data: {} }))
      : new Promise((_resolve, reject) => { signal?.addEventListener('abort', () => { reject(signal.reason as Error); }); }))));
    const leaving = signOut();

    otherTab.postMessage(null);

    expect(await leaving).toBeNull();
    expect(signedIn()).toBe(false);
  });
});

describe('a sign-out in another tab', () => {
  const ENDED = (token: string): unknown[] => ['/api/v1/auth/logout', expect.objectContaining({
    method: 'POST', headers: { Authorization: `Bearer ${token}` }, credentials: 'omit',
  })];

  beforeEach(() => { useNotificationStore.setState({ notifications: [] }); });

  it('signs this one out, ends the session it held, and leaves the storage to whoever signed in since', async () => {
    const fetchMock = answers(refused(401, 'UNAUTHORIZED', 'Session expired or revoked'));

    otherTab.postMessage(null);

    await vi.waitFor(() => { expect(fetchMock.mock.calls).toEqual([ENDED('t1')]); }, UNIT_WAIT);
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
    expect(localStorage.getItem(STORAGE_KEY)).toContain('"t1"');
    expect(useNotificationStore.getState().notifications).toEqual([]);
  });

  it('is not undone by a refresh on its way, whose new session is ended', async () => {
    let answerRefresh: (response: Response) => void = () => undefined;
    const fetchMock = vi.fn((url: string) => (url.endsWith('/auth/refresh')
      ? new Promise<Response>((resolve) => { answerRefresh = resolve; })
      : Promise.resolve(json(200, { success: true, data: {} }))));
    vi.stubGlobal('fetch', fetchMock);
    const refresh = refreshOrSignOut();
    otherTab.postMessage(null);
    await vi.waitFor(() => { expect(useAuthStore.getState().isAuthenticated).toBe(false); }, UNIT_WAIT);

    answerRefresh(json(200, { success: true, data: { accessToken: 't2', user: { ...USER } } }));

    expect(await refresh).toBeNull();
    expect(fetchMock.mock.calls.slice(1)).toEqual([ENDED('t1'), ENDED('t2')]);
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
    expect(localStorage.getItem(STORAGE_KEY)).not.toContain('"t2"');
  });

  it('leaves the next sign-in of the same person alone when a refresh of the one before is answered', async () => {
    let answerRefresh: (response: Response) => void = () => undefined;
    vi.stubGlobal('fetch', vi.fn((url: string) => (url.endsWith('/auth/refresh')
      ? new Promise<Response>((resolve) => { answerRefresh = resolve; })
      : Promise.resolve(json(200, { success: true, data: {} })))));
    const refresh = refreshOrSignOut();
    useAuthStore.getState().clearAuth();
    useAuthStore.getState().setAuth(USER, 't3');

    answerRefresh(refused(401, 'UNAUTHORIZED', 'Session expired or revoked'));

    expect(await refresh).toBeNull();
    expect(useAuthStore.getState().accessToken).toBe('t3');
  });

  it('says so when the session of this tab could not be ended', async () => {
    answers(refused(503, 'UNAVAILABLE', 'The session could not be ended.'));

    otherTab.postMessage(null);

    await vi.waitFor(() => {
      expect(useNotificationStore.getState().notifications).toEqual([
        expect.objectContaining({ severity: 'error', message: expect.stringContaining('may still be open') as unknown }),
      ]);
    }, UNIT_WAIT);
  });
});
