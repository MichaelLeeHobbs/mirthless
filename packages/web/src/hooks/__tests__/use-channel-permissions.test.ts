import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useAuthStore } from '../../stores/auth.store.js';
import { PERMISSION } from '../../lib/permissions.js';

let memberships: { data?: unknown; error: Error | null };
const asked: Array<boolean | undefined> = [];

vi.mock('../use-channel-groups.js', () => ({
  useChannelGroups: (enabled?: boolean) => { asked.push(enabled); return { data: [{ id: 'g1', name: 'Lab' }], error: null, refetch: vi.fn() }; },
  useGroupMemberships: (enabled?: boolean) => { asked.push(enabled); return { ...memberships, refetch: vi.fn() }; },
}));

import { missingOnChannel, useChannelPermissions } from '../use-channel-permissions.js';

const REPROCESS = PERMISSION.MESSAGES_REPROCESS;

function signIn(grants: ReadonlyArray<{ permission: string; scope: 'all' | readonly string[] }>): void {
  useAuthStore.setState({
    user: { id: 'u1', username: 't', email: 't@example.test', role: null, permissions: grants.map((g) => g.permission), grants } as never,
    accessToken: 'tok', isAuthenticated: true,
  });
}

const may = (channelId: string): boolean | undefined => renderHook(() => useChannelPermissions()).result.current.may(REPROCESS, channelId);

beforeEach(() => {
  asked.length = 0;
  memberships = { data: [{ channelGroupId: 'g1', channelId: 'c1' }], error: null };
});
afterEach(() => { useAuthStore.setState({ user: null, accessToken: null, isAuthenticated: false }); });

describe('useChannelPermissions', () => {
  it('holds a permission scoped to a group on the channels of that group only', () => {
    signIn([{ permission: 'channels:read', scope: 'all' }, { permission: REPROCESS, scope: ['g1'] }]);
    expect([may('c1'), may('c2')]).toEqual([true, false]);
  });

  it('does not know, while the groups are not known, what is held on some channels', () => {
    memberships = { data: undefined, error: new Error('no memberships') };
    signIn([{ permission: 'channels:read', scope: 'all' }, { permission: REPROCESS, scope: ['g1'] }]);
    const { result } = renderHook(() => useChannelPermissions());
    expect(result.current.may(REPROCESS, 'c1')).toBeUndefined();
    expect(result.current.groupsError?.message).toBe('no memberships');
  });

  it('needs no groups for what is held on every channel, or nowhere', () => {
    memberships = { data: undefined, error: new Error('no memberships') };
    signIn([{ permission: 'channels:read', scope: 'all' }, { permission: REPROCESS, scope: 'all' }]);
    expect(may('c1')).toBe(true);
    signIn([{ permission: 'channels:read', scope: 'all' }]);
    expect(may('c1')).toBe(false);
  });

  it('asks for no groups without channels:read, which the server would refuse and record, and leaves it to the server', () => {
    memberships = { data: undefined, error: null };
    signIn([{ permission: 'messages:read', scope: ['g1'] }, { permission: REPROCESS, scope: ['g1'] }]);
    expect(may('c1')).toBe(true);
    expect(new Set(asked)).toEqual(new Set([false]));
  });
});

describe('for someone who reads the channels of one group only', () => {
  it('leaves a channel that the server gives no groups of to the server, and decides on the others', () => {
    signIn([{ permission: 'channels:read', scope: ['g1'] }, { permission: 'messages:read', scope: 'all' }, { permission: REPROCESS, scope: ['g2'] }]);
    expect([may('c1'), may('c2')]).toEqual([false, true]);
  });
});

describe('missingOnChannel', () => {
  it.each([[false, 'Requires messages:reprocess permission on this channel'], [true, ''], [undefined, '']] as const)('for %s says %j', (held, text) => {
    expect(missingOnChannel(REPROCESS, held)).toBe(text);
  });
});
