// UI gating only: the server enforces authorization on every request.

import { useMemo } from 'react';
import { ALL_CHANNELS, can, foldGrants, holdsPermission, type ChannelGroupId } from '@galvanigraph/core-models';
import { useAuthStore } from '../stores/auth.store.js';
import type { PermissionString } from '../lib/permissions.js';

export interface PermissionApi {
  readonly permissions: ReadonlySet<string>;
  /** On every channel or on some. */
  readonly has: (permission: PermissionString) => boolean;
  readonly hasEverywhere: (permission: PermissionString) => boolean;
  /** On a channel in these groups. */
  readonly hasOnGroups: (permission: PermissionString, groupIds: readonly string[]) => boolean;
  readonly hasAny: (permissions: readonly PermissionString[]) => boolean;
  readonly hasAll: (permissions: readonly PermissionString[]) => boolean;
}

export function usePermissions(): PermissionApi {
  const user = useAuthStore((state) => state.user);

  return useMemo((): PermissionApi => {
    const held = user?.permissions;
    const grants = user?.grants;
    const folded = grants && foldGrants(grants.map((g) => ({ permissions: [g.permission], scope: g.scope })), new Date());
    const has = (permission: PermissionString): boolean => holdsPermission(held, permission);
    return {
      permissions: new Set<string>(held ?? []),
      has,
      // A server that sends no grants gave every permission on every channel.
      hasEverywhere: (permission): boolean => (grants ? grants.some((g) => g.permission === permission && g.scope === ALL_CHANNELS) : has(permission)),
      hasOnGroups: (permission, groupIds): boolean => (folded
        ? can(folded, permission, { groupIds: groupIds as readonly ChannelGroupId[] })
        : has(permission)),
      hasAny: (perms): boolean => perms.some(has),
      hasAll: (perms): boolean => perms.every(has),
    };
  }, [user]);
}
