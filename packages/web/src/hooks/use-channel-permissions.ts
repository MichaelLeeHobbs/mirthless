// UI gating only: the server enforces authorization on every request.

import { useCallback } from 'react';
import { PERMISSION, type PermissionString } from '../lib/permissions.js';
import { channelGroupIds, useKnownGroups } from './use-known-groups.js';
import { usePermissions } from './use-permissions.js';

export interface ChannelPermissions {
  /** Whether it is held on this channel. Undefined while that hangs on the channel's groups and they are not known. */
  readonly may: (permission: PermissionString, channelId: string) => boolean | undefined;
  /** Why the groups are not known; null while they load. */
  readonly groupsError: Error | null;
  readonly retryGroups: () => void;
}

export function useChannelPermissions(): ChannelPermissions {
  const { has, hasEverywhere, hasOnGroups } = usePermissions();
  const readsGroups = has(PERMISSION.CHANNELS_READ);
  const readsEveryChannel = hasEverywhere(PERMISSION.CHANNELS_READ);
  const { known, error, retry } = useKnownGroups(readsGroups);

  const may = useCallback((permission: PermissionString, channelId: string): boolean | undefined => {
    if (!has(permission)) return false;
    if (hasOnGroups(permission, [])) return true;
    // The server gives the groups of a channel only to someone with channels:read on it. For anyone else only the server
    // can tell, so offer what it may refuse.
    if (!readsGroups) return true;
    if (!known) return undefined;
    const groupIds = channelGroupIds(known, channelId);
    return (groupIds.length === 0 && !readsEveryChannel) || hasOnGroups(permission, groupIds);
  }, [has, hasOnGroups, readsGroups, readsEveryChannel, known]);

  return { may, groupsError: error, retryGroups: retry };
}

/** The tooltip of an action that is not offered; nothing while it is not known whether it is. */
export function missingOnChannel(permission: PermissionString, held: boolean | undefined): string {
  return held === false ? `Requires ${permission} permission on this channel` : '';
}

/** The same for an action on a page that shows no other notice of groups that could not be read. */
export function refusedOnChannel(permission: PermissionString, held: boolean | undefined, groupsFailed: boolean, action: string): string {
  if (held === undefined && groupsFailed) return `Couldn't load the channel groups, so it is not known whether you may ${action}`;
  return missingOnChannel(permission, held);
}

/** For someone whose rights on a channel hang on its groups, when these could not be read. */
export const UNKNOWN_MESSAGE_ACTIONS = "Couldn't load the channel groups, so what you may do with these messages is not known";
