import { ALL_CHANNELS, type ChannelGroupId, type GrantEntry, type Permission } from '@galvanigraph/core-models';
import { useAuthStore } from '../../../stores/auth.store.js';

export type Scope = typeof ALL_CHANNELS | readonly string[];

/** Someone who reads every channel, unless it is said otherwise, and holds the others where they are named. */
export function signIn(held: Partial<Record<Permission, Scope>>): void {
  const grants = Object.entries({ 'channels:read': ALL_CHANNELS, ...held })
    .map(([permission, scope]) => ({ permission, scope }) as { permission: Permission; scope: typeof ALL_CHANNELS | readonly ChannelGroupId[] } satisfies GrantEntry);
  useAuthStore.setState({
    user: { id: 'u1', username: 'tester', email: 't@example.test', role: 'custom', permissions: grants.map((g) => g.permission), grants },
    accessToken: 'token', isAuthenticated: true,
  });
}

export function signOut(): void {
  useAuthStore.setState({ user: null, accessToken: null, isAuthenticated: false });
}
