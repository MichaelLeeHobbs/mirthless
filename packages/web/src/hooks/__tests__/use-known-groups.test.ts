import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';

const GROUPS = [{ id: 'g1', name: 'Lab' }];
const MEMBERSHIPS = [{ channelGroupId: 'g1', channelId: 'c1' }];
const refetchGroups = vi.fn();
const refetchMemberships = vi.fn();
let groups: { data?: unknown; error: Error | null };
let memberships: { data?: unknown; error: Error | null };

vi.mock('../use-channel-groups.js', () => ({
  useChannelGroups: () => ({ ...groups, refetch: refetchGroups }),
  useGroupMemberships: () => ({ ...memberships, refetch: refetchMemberships }),
}));

import { useKnownGroups } from '../use-known-groups.js';

beforeEach(() => {
  refetchGroups.mockClear();
  refetchMemberships.mockClear();
  groups = { data: GROUPS, error: null };
  memberships = { data: MEMBERSHIPS, error: null };
});

describe('useKnownGroups', () => {
  it('knows the groups once both requests have answered', () => {
    const { result } = renderHook(() => useKnownGroups());
    expect(result.current.known).toEqual({ groups: GROUPS, memberships: MEMBERSHIPS });
    expect(result.current.error).toBeNull();
  });

  it.each(['groups', 'memberships'] as const)('knows nothing and gives the reason when the %s request fails', (failing) => {
    const failed = { data: undefined, error: new Error(`no ${failing}`) };
    if (failing === 'groups') groups = failed;
    else memberships = failed;
    const { result } = renderHook(() => useKnownGroups());
    expect(result.current.known).toBeUndefined();
    expect(result.current.error?.message).toBe(`no ${failing}`);
  });

  it('asks for both again on a retry', () => {
    const { result } = renderHook(() => useKnownGroups());
    result.current.retry();
    expect(refetchGroups).toHaveBeenCalledTimes(1);
    expect(refetchMemberships).toHaveBeenCalledTimes(1);
  });
});
