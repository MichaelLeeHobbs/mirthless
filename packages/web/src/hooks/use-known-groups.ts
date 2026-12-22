import { useCallback, useMemo } from 'react';
import { useChannelGroups, useGroupMemberships, type ChannelGroupSummary, type GroupMembership } from './use-channel-groups.js';

export interface KnownGroups {
  readonly groups: readonly ChannelGroupSummary[];
  readonly memberships: readonly GroupMembership[];
}

export interface KnownGroupsState {
  /** Undefined until both have loaded. A change replaces every group a channel is in, so never offer one without it. */
  readonly known: KnownGroups | undefined;
  /** Why there is nothing to show; null while loading, and while an earlier answer still stands. */
  readonly error: Error | null;
  readonly retry: () => void;
}

/** Not enabled, it asks for nothing and knows nothing. */
export function useKnownGroups(enabled = true): KnownGroupsState {
  const { data: groups, error: groupsError, refetch: refetchGroups } = useChannelGroups(enabled);
  const { data: memberships, error: membershipsError, refetch: refetchMemberships } = useGroupMemberships(enabled);

  const known = useMemo(() => (groups && memberships ? { groups, memberships } : undefined), [groups, memberships]);
  const retry = useCallback((): void => {
    void refetchGroups();
    void refetchMemberships();
  }, [refetchGroups, refetchMemberships]);

  return { known, error: known ? null : groupsError ?? membershipsError, retry };
}

/** The groups a channel is in; none while they are not known. */
export function channelGroupIds(known: KnownGroups | undefined, channelId: string | undefined): readonly string[] {
  return (known?.memberships ?? []).filter((m) => m.channelId === channelId).map((m) => m.channelGroupId);
}
