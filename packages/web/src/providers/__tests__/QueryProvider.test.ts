import { describe, it, expect, beforeEach } from 'vitest';
import { MutationObserver } from '@tanstack/react-query';
import { queryClient } from '../QueryProvider.js';
import { useNotificationStore } from '../../stores/notification.store.js';
import { useAuthStore } from '../../stores/auth.store.js';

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
