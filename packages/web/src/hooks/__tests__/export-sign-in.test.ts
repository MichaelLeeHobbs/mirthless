// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '../../stores/auth.store.js';
import { useEventExport } from '../use-event-export.js';
import { useMessageExport } from '../use-message-export.js';

const saved = vi.hoisted(() => vi.fn());
vi.mock('../../lib/download.js', () => ({ saveBlob: saved }));

const USER = { id: 'u1', username: 'kpatel', email: 'k@example.test', role: 'viewer', permissions: [] } as const;
const ENDED = 'You were signed out before the server answered.';

beforeEach(() => { useAuthStore.getState().setAuth(USER, 't1'); });
afterEach(() => { vi.unstubAllGlobals(); useAuthStore.getState().clearAuth(); saved.mockReset(); });

/** A fetch whose file is still on the way until its signal ends it. */
function stubDownload(): Promise<void> {
  return new Promise((underWay) => {
    vi.stubGlobal('fetch', vi.fn((_url: string, { signal }: { readonly signal: AbortSignal }) => Promise.resolve({
      ok: true,
      headers: new Headers(),
      blob: () => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => { reject(signal.reason as Error); });
        underWay();
      }),
    })));
  });
}

describe('an export under way at a sign-out', () => {
  it('of events ends, saves nothing and says so', async () => {
    const underWay = stubDownload();
    const { result } = renderHook(() => useEventExport());
    await act(async () => {
      const done = result.current.exportEvents({ format: 'csv', reason: 'audit' });
      await underWay;
      useAuthStore.getState().clearAuth();
      await done;
    });
    expect(result.current).toMatchObject({ isExporting: false, error: ENDED });
    expect(saved).not.toHaveBeenCalled();
  });

  it('of messages ends, saves nothing and says so', async () => {
    const underWay = stubDownload();
    const { result } = renderHook(() => useMessageExport());
    await act(async () => {
      const done = expect(result.current.exportMessages({ channelId: 'c1', channelName: 'ADT', format: 'csv', filters: {}, reason: 'audit' })).rejects.toThrow(ENDED);
      await underWay;
      useAuthStore.getState().clearAuth();
      await done;
    });
    expect(result.current).toMatchObject({ isExporting: false, error: ENDED });
    expect(saved).not.toHaveBeenCalled();
  });
});
