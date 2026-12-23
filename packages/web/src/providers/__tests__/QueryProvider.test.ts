import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { MutationObserver, QueryObserver, onlineManager } from '@tanstack/react-query';
import { queryClient } from '../QueryProvider.js';
import { useNotificationStore } from '../../stores/notification.store.js';
import { useAuthStore } from '../../stores/auth.store.js';
import { UNIT_WAIT } from '../../../../test-limits.js';

async function toastTextFor(rejection: unknown): Promise<ReadonlyArray<string>> {
  const observer = new MutationObserver(queryClient, {
    mutationFn: (): Promise<never> => Promise.reject(rejection),
  });
  await observer.mutate().catch(() => { /* expected rejection */ });
  return useNotificationStore.getState().notifications
    .filter((n) => n.severity === 'error')
    .map((n) => n.message);
}

describe('what one user read', () => {
  const user = (id: string): Parameters<ReturnType<typeof useAuthStore.getState>['setAuth']>[0] => ({ id, username: id, email: `${id}@example.test`, role: 'viewer', permissions: [] });
  const KEY = ['messages', 'detail', 'm1'];

  beforeEach(() => {
    useAuthStore.getState().setAuth(user('u1'), 't1');
    queryClient.setQueryData(KEY, { content: 'PID|1' });
  });

  it('is gone after they sign out', () => {
    useAuthStore.getState().clearAuth();
    expect(queryClient.getQueryData(KEY)).toBeUndefined();
  });

  it('is gone when a refresh finds someone else signed in', () => {
    useAuthStore.getState().setAuth(user('u2'), 't2');
    expect(queryClient.getQueryData(KEY)).toBeUndefined();
  });

  it('is kept when a refresh renews the same user', () => {
    useAuthStore.getState().setAuth(user('u1'), 't2');
    expect(queryClient.getQueryData(KEY)).toEqual({ content: 'PID|1' });
  });
});

describe('a read while the browser is offline', () => {
  beforeEach(() => { queryClient.clear(); queryClient.mount(); });
  afterEach(() => { onlineManager.setOnline(true); queryClient.unmount(); });

  it('is tried, and tried again once the browser is online', async () => {
    onlineManager.setOnline(false);
    const read = vi.fn(() => Promise.reject<string>(new Error('unreachable')));
    const observer = new QueryObserver(queryClient, { queryKey: ['offline'], queryFn: read, retry: false });
    const stop = observer.subscribe(() => undefined);
    await vi.waitFor(() => { expect(observer.getCurrentResult().error?.message).toBe('unreachable'); }, UNIT_WAIT);
    read.mockImplementation(() => Promise.resolve('answer'));
    onlineManager.setOnline(true);
    await vi.waitFor(() => { expect(observer.getCurrentResult().data).toBe('answer'); }, UNIT_WAIT);
    stop();
  });
});

describe('a change made while the browser is offline', () => {
  beforeEach(() => { queryClient.clear(); queryClient.mount(); useNotificationStore.setState({ notifications: [] }); });
  afterEach(() => { onlineManager.setOnline(true); queryClient.unmount(); });

  // It used to wait without an error, and a Stop was then sent whenever the browser was online again (#635).
  it('fails at once with an error, and is not sent later', async () => {
    onlineManager.setOnline(false);
    const send = vi.fn(() => Promise.reject<string>(new Error('unreachable')));
    const change = new MutationObserver(queryClient, { mutationFn: send }).mutate();
    await expect(Promise.race([change, new Promise((resolve) => { setTimeout(resolve, 50, 'still waiting'); })])).rejects.toThrow('unreachable');
    expect(useNotificationStore.getState().notifications.map((n) => n.message)).toEqual(['unreachable']);

    send.mockImplementation(() => Promise.resolve('sent'));
    onlineManager.setOnline(true);
    await queryClient.resumePausedMutations();
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('global MutationCache onError', () => {
  beforeEach(() => {
    useNotificationStore.setState({ notifications: [] });
  });

  it('toasts a rejected string as-is', async () => {
    expect(await toastTextFor('nope')).toEqual(['nope']);
  });

  it('toasts the fallback text when the Error message is empty', async () => {
    expect(await toastTextFor(new Error(''))).toEqual(['An unexpected error occurred']);
  });

  it('surfaces an error toast for a mutation with no onError handler', async () => {
    const observer = new MutationObserver(queryClient, {
      mutationFn: (): Promise<never> => Promise.reject(new Error('mutation failed')),
    });

    await observer.mutate().catch(() => { /* expected rejection */ });

    const notes = useNotificationStore.getState().notifications;
    expect(notes.some((n) => n.severity === 'error' && n.message === 'mutation failed')).toBe(true);
  });
});
