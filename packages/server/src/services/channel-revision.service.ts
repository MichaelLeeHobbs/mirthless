import { tryCatch, type Result } from 'stderr-lib';
import { eq, and, desc } from 'drizzle-orm';
import { ServiceError } from '../lib/service-error.js';
import { db, type DbTransaction } from '../lib/db.js';
import type { AuditContext } from '../lib/event-emitter.js';
import { channelRevisions } from '../db/schema/index.js';
import type { ChannelDetail, ChannelImportState } from './channel.service.js';

export interface RevisionSummary {
  readonly id: string;
  readonly channelId: string;
  readonly revision: number;
  readonly userId: string | null;
  readonly comment: string | null;
  readonly createdAt: Date;
}

export interface RevisionDetail extends RevisionSummary {
  readonly snapshot: Record<string, unknown>;
}

interface ChannelToKeep {
  readonly detail: ChannelDetail;
  /** What an export of the channel has and its detail has not, but for its test cases (D-604). */
  readonly importState: ChannelImportState;
}

export class ChannelRevisionService {
  /**
   * Keeps what a transaction made of a channel. It throws, so that no change is saved without its revision.
   * `channel`: read in `tx`, after the last write to it.
   */
  static async keep(tx: DbTransaction, channel: ChannelToKeep, comment: string | null, context?: AuditContext): Promise<void> {
    const { detail, importState: { nextMetaDataId, pending } } = channel;
    const importState = { nextMetaDataId, pending: { source: pending.source, destinations: Object.fromEntries(pending.destinations) } };
    await tx.insert(channelRevisions).values({
      channelId: detail.id,
      revision: detail.revision,
      snapshot: { ...detail, importState },
      userId: context?.userId ?? null,
      comment,
    });
  }

  static async listRevisions(channelId: string): Promise<Result<readonly RevisionSummary[]>> {
    return tryCatch(async () => {
      const rows = await db
        .select({
          id: channelRevisions.id,
          channelId: channelRevisions.channelId,
          revision: channelRevisions.revision,
          userId: channelRevisions.userId,
          comment: channelRevisions.comment,
          createdAt: channelRevisions.createdAt,
        })
        .from(channelRevisions)
        .where(eq(channelRevisions.channelId, channelId))
        .orderBy(desc(channelRevisions.revision));

      return rows;
    });
  }

  static async getRevision(
    channelId: string,
    revision: number,
  ): Promise<Result<RevisionDetail>> {
    return tryCatch(async () => {
      const [row] = await db
        .select()
        .from(channelRevisions)
        .where(
          and(
            eq(channelRevisions.channelId, channelId),
            eq(channelRevisions.revision, revision),
          ),
        );

      if (!row) {
        throw new ServiceError('NOT_FOUND', `Revision ${String(revision)} not found for channel ${channelId}`);
      }

      return {
        id: row.id,
        channelId: row.channelId,
        revision: row.revision,
        userId: row.userId,
        comment: row.comment,
        snapshot: row.snapshot,
        createdAt: row.createdAt,
      };
    });
  }
}
