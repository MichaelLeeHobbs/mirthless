import { tryCatch, type Result } from 'stderr-lib';
import { eq, and, count, asc, inArray, isNull } from 'drizzle-orm';
import { DEFAULT_GROUP_NAME, type CreateChannelGroupInput, type UpdateChannelGroupInput } from '@galvanigraph/core-models';
import { ServiceError } from '../lib/service-error.js';
import { emitEvent, type AuditContext } from '../lib/event-emitter.js';
import { db } from '../lib/db.js';
import { PG_ERROR, pgCode, uniqueConstraint } from '../lib/pg-error.js';
import { channelGroups, channelGroupMembers, channels } from '../db/schema/index.js';
import { GrantService, lockAccess } from './grant.service.js';

function nameTaken(name: string): ServiceError {
  return new ServiceError('ALREADY_EXISTS', `Channel group "${name}" already exists`);
}

export interface ChannelGroupSummary {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  readonly revision: number;
  readonly memberCount: number;
  /** A live assignment is scoped to this group: adding a channel to it gives access (D-310). */
  readonly givesAccess: boolean;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface ChannelGroupDetail extends ChannelGroupSummary {
  readonly channels: ReadonlyArray<{ readonly id: string; readonly name: string }>;
}

export interface ChannelGroupSet {
  readonly channelId: string;
  readonly groupIds: readonly string[];
}

type GroupTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Two sets on one channel run one after the other. FOR NO KEY UPDATE leaves
 * inserts into tables that reference the channel free.
 */
async function lockLiveChannel(tx: GroupTx, channelId: string): Promise<void> {
  const [channel] = await tx
    .select({ id: channels.id })
    .from(channels)
    .where(and(eq(channels.id, channelId), isNull(channels.deletedAt)))
    .for('no key update');
  if (!channel) {
    throw new ServiceError('NOT_FOUND', `Channel ${channelId} not found`);
  }
}

/**
 * FOR KEY SHARE, so a group deleted at the same time is either gone here (a
 * clean NOT_FOUND) or waits for this transaction, never failing the INSERT
 * after the old memberships were removed.
 */
async function assertGroupsExist(tx: GroupTx, groupIds: readonly string[]): Promise<void> {
  if (groupIds.length === 0) return;
  const found = await tx
    .select({ id: channelGroups.id })
    .from(channelGroups)
    .where(inArray(channelGroups.id, [...groupIds]))
    .orderBy(asc(channelGroups.id))
    .for('key share');
  const foundIds = new Set(found.map((g) => g.id));
  const missing = groupIds.filter((id) => !foundIds.has(id));
  if (missing.length > 0) {
    throw new ServiceError('NOT_FOUND', `Channel group not found: ${missing.join(', ')}`);
  }
}

/** A deleted channel keeps its memberships, for a restore, and is in no group on screen. */
async function memberCountOf(groupId: string): Promise<number> {
  const [row] = await db
    .select({ value: count() })
    .from(channelGroupMembers)
    .innerJoin(channels, eq(channelGroupMembers.channelId, channels.id))
    .where(and(eq(channelGroupMembers.channelGroupId, groupId), isNull(channels.deletedAt)));
  return row?.value ?? 0;
}

export class ChannelGroupService {
  static async listGroups(): Promise<Result<readonly ChannelGroupSummary[]>> {
    return tryCatch(async () => {
      const groups = await db
        .select()
        .from(channelGroups)
        .orderBy(asc(channelGroups.name));

      const summaries: ChannelGroupSummary[] = [];
      const giving = await GrantService.groupsGivingAccess();

      for (const group of groups) {
        summaries.push({
          id: group.id,
          name: group.name,
          description: group.description,
          revision: group.revision,
          memberCount: await memberCountOf(group.id),
          givesAccess: giving.has(group.id),
          createdAt: group.createdAt,
          updatedAt: group.updatedAt,
        });
      }

      return summaries;
    });
  }

  static async listMemberships(): Promise<Result<ReadonlyArray<{ readonly channelGroupId: string; readonly channelId: string }>>> {
    return tryCatch(async () => {
      const rows = await db
        .select({
          channelGroupId: channelGroupMembers.channelGroupId,
          channelId: channelGroupMembers.channelId,
        })
        .from(channelGroupMembers);

      return rows;
    });
  }

  static async getById(id: string): Promise<Result<ChannelGroupDetail>> {
    return tryCatch(async () => {
      const [group] = await db
        .select()
        .from(channelGroups)
        .where(eq(channelGroups.id, id));

      if (!group) {
        throw new ServiceError('NOT_FOUND', `Channel group ${id} not found`);
      }

      const members = await db
        .select({
          id: channels.id,
          name: channels.name,
        })
        .from(channelGroupMembers)
        .innerJoin(channels, eq(channelGroupMembers.channelId, channels.id))
        .where(and(eq(channelGroupMembers.channelGroupId, id), isNull(channels.deletedAt)));

      return {
        id: group.id,
        name: group.name,
        description: group.description,
        revision: group.revision,
        memberCount: members.length,
        givesAccess: (await GrantService.groupsGivingAccess()).has(group.id),
        createdAt: group.createdAt,
        updatedAt: group.updatedAt,
        channels: members,
      };
    });
  }

  static async create(
    input: CreateChannelGroupInput,
    context?: AuditContext,
  ): Promise<Result<ChannelGroupSummary>> {
    return tryCatch(async () => {
      const [existing] = await db
        .select({ id: channelGroups.id })
        .from(channelGroups)
        .where(eq(channelGroups.name, input.name));

      if (existing) {
        throw nameTaken(input.name);
      }

      // Two requests at once can both pass the check above; the one that loses gets its answer.
      const [row] = await db
        .insert(channelGroups)
        .values({
          name: input.name,
          description: input.description,
        })
        .returning()
        .catch((err: unknown) => { throw uniqueConstraint(err) === channelGroups.name.uniqueName ? nameTaken(input.name) : err; });

      emitEvent({
        level: 'INFO', name: 'CHANNEL_GROUP_UPDATED', outcome: 'SUCCESS',
        userId: context?.userId ?? null, channelId: null,
        serverId: null, ipAddress: context?.ipAddress ?? null,
        attributes: { action: 'create', groupName: input.name },
      });

      return {
        id: row!.id,
        name: row!.name,
        description: row!.description,
        revision: row!.revision,
        memberCount: 0,
        givesAccess: false,
        createdAt: row!.createdAt,
        updatedAt: row!.updatedAt,
      };
    });
  }

  static async update(
    id: string,
    input: UpdateChannelGroupInput,
    context?: AuditContext,
  ): Promise<Result<ChannelGroupSummary>> {
    return tryCatch(async () => {
      const [existing] = await db
        .select()
        .from(channelGroups)
        .where(eq(channelGroups.id, id));

      if (!existing) {
        throw new ServiceError('NOT_FOUND', `Channel group ${id} not found`);
      }

      if (existing.revision !== input.revision) {
        throw new ServiceError('CONFLICT', 'Channel group has been modified by another user');
      }

      // Default is the group new channels join, and it cannot be a scope (D-310):
      // renaming another group to it, or it to something else, would move both.
      if (input.name !== undefined && input.name !== existing.name && (input.name === DEFAULT_GROUP_NAME || existing.name === DEFAULT_GROUP_NAME)) {
        throw new ServiceError('INVALID_INPUT', `The ${DEFAULT_GROUP_NAME} group keeps its name, and no other group can take it`);
      }

      if (input.name && input.name !== existing.name) {
        const [dup] = await db
          .select({ id: channelGroups.id })
          .from(channelGroups)
          .where(eq(channelGroups.name, input.name));

        if (dup) {
          throw nameTaken(input.name);
        }
      }

      const updates: Record<string, unknown> = {
        revision: existing.revision + 1,
        updatedAt: new Date(),
      };
      if (input.name !== undefined) updates['name'] = input.name;
      if (input.description !== undefined) updates['description'] = input.description;

      // The revision check above gives a clear early error; the lock itself is the
      // revision in this WHERE. No row matched means a concurrent writer won.
      const [row] = await db
        .update(channelGroups)
        .set(updates)
        .where(and(eq(channelGroups.id, id), eq(channelGroups.revision, input.revision)))
        .returning()
        .catch((err: unknown) => { throw input.name && uniqueConstraint(err) === channelGroups.name.uniqueName ? nameTaken(input.name) : err; });

      if (!row) {
        throw new ServiceError('CONFLICT', 'Channel group has been modified by another user');
      }

      emitEvent({
        level: 'INFO', name: 'CHANNEL_GROUP_UPDATED', outcome: 'SUCCESS',
        userId: context?.userId ?? null, channelId: null,
        serverId: null, ipAddress: context?.ipAddress ?? null,
        attributes: { action: 'update', groupId: id },
      });

      return {
        id: row!.id,
        name: row!.name,
        description: row!.description,
        revision: row!.revision,
        memberCount: await memberCountOf(id),
        givesAccess: (await GrantService.groupsGivingAccess()).has(id),
        createdAt: row!.createdAt,
        updatedAt: row!.updatedAt,
      };
    });
  }

  static async delete(id: string, context?: AuditContext): Promise<Result<void>> {
    return tryCatch(async () => {
      const [existing] = await db
        .select({ id: channelGroups.id, name: channelGroups.name })
        .from(channelGroups)
        .where(eq(channelGroups.id, id));

      if (!existing) {
        throw new ServiceError('NOT_FOUND', `Channel group ${id} not found`);
      }

      if (existing.name === DEFAULT_GROUP_NAME) {
        throw new ServiceError('FORBIDDEN', `The "${DEFAULT_GROUP_NAME}" channel group cannot be deleted`);
      }

      // A group an assignment scopes to cannot go (assignment_groups restricts it):
      // deleting it would silently take that access away (D-310). Its
      // memberships are taken out and recorded first, so the access replay
      // does not keep them (D-319); the delete refuses, and rolls that back,
      // when an assignment uses the group.
      await db.transaction(async (tx) => {
        await GrantService.removeGroupMemberships(tx, id, { userId: context?.userId ?? null, ipAddress: context?.ipAddress ?? null });
        await tx.delete(channelGroups).where(eq(channelGroups.id, id));
      })
        .catch((err: unknown) => {
          const pg = (err as { cause?: { table?: unknown; constraint?: unknown } }).cause ?? (err as { table?: unknown; constraint?: unknown });
          const fromAssignments = pg.table === 'assignment_groups' || (typeof pg.constraint === 'string' && pg.constraint.startsWith('assignment_groups_'));
          if (pgCode(err) === PG_ERROR.FOREIGN_KEY_VIOLATION && fromAssignments) {
            throw new ServiceError('CONFLICT', 'This group is the scope of an assignment; change those assignments first');
          }
          throw err;
        });

      emitEvent({
        level: 'INFO', name: 'CHANNEL_GROUP_UPDATED', outcome: 'SUCCESS',
        userId: context?.userId ?? null, channelId: null,
        serverId: null, ipAddress: context?.ipAddress ?? null,
        attributes: { action: 'delete', groupId: id },
      });
    });
  }

  /** Replaces every membership: an empty list takes the channel out of every group. */
  static async setChannelGroups(
    channelId: string,
    groupIds: readonly string[],
    context?: AuditContext,
  ): Promise<Result<ChannelGroupSet>> {
    return tryCatch(async () => {
      const wanted = [...new Set(groupIds)];
      const previous = await db.transaction(async (tx) => {
        await lockLiveChannel(tx, channelId);
        // Removing narrows what others reach, so every membership change takes it.
        await lockAccess(tx);
        await assertGroupsExist(tx, wanted);
        return GrantService.applyChannelGroups(tx, channelId, wanted, { userId: context?.userId ?? null, ipAddress: context?.ipAddress ?? null });
      });

      // The channel column is set so filtering events by channel shows the change.
      emitEvent({
        level: 'INFO', name: 'CHANNEL_GROUP_UPDATED', outcome: 'SUCCESS',
        userId: context?.userId ?? null, channelId,
        serverId: null, ipAddress: context?.ipAddress ?? null,
        attributes: { action: 'setChannelGroups', groupIds: wanted, previousGroupIds: previous },
      });
      return { channelId, groupIds: wanted };
    });
  }
}
