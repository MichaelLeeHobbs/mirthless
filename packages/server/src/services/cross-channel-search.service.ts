import { tryCatch, type Result } from 'stderr-lib';
import { and, gte, lte, inArray, desc, sql, type SQL } from 'drizzle-orm';
import { db, type DbTransaction } from '../lib/db.js';
import { messages, connectorMessages, channels } from '../db/schema/index.js';
import { ALL_CHANNELS } from '@galvanigraph/core-models';
import { FIND_FIRST_LIMIT, matchedMessages } from '../lib/message-filter.js';
import { channelIdIn, type ChannelScope } from '../lib/channel-scope.js';

export interface SearchItem {
  readonly messageId: number;
  readonly channelId: string;
  readonly channelName: string;
  /** Its messages are kept. */
  readonly channelDeleted: boolean;
  readonly receivedAt: string;
  readonly processed: boolean;
  readonly status: string | null;
  readonly connectorName: string | null;
}

export interface SearchResult {
  readonly items: readonly SearchItem[];
  readonly total: number;
  readonly limit: number;
  readonly offset: number;
}

export interface SearchFilters {
  readonly status?: string;
  readonly dateFrom?: string;
  readonly dateTo?: string;
  readonly channelIds?: string;
  readonly limit: number;
  readonly offset: number;
}

interface ShownConnector {
  readonly channelId: string;
  readonly messageId: number;
  readonly status: string;
  readonly connectorName: string | null;
}

/** For each message its first connector with `status`, else its source. */
async function shownConnectors(tx: DbTransaction, page: ReadonlyArray<{ readonly channelId: string; readonly messageId: number }>, status: string): Promise<readonly ShownConnector[]> {
  if (page.length === 0) return [];
  const cm = connectorMessages;
  return tx
    .selectDistinctOn([cm.channelId, cm.messageId], { channelId: cm.channelId, messageId: cm.messageId, status: cm.status, connectorName: cm.connectorName })
    .from(cm)
    .where(and(inArray(cm.channelId, [...new Set(page.map((m) => m.channelId))]), inArray(cm.messageId, page.map((m) => m.messageId))))
    .orderBy(cm.channelId, cm.messageId, desc(sql`${cm.status} = ${status}`), cm.metaDataId);
}

export class CrossChannelSearchService {
  static async search(filters: SearchFilters, scope: ChannelScope = ALL_CHANNELS): Promise<Result<SearchResult>> {
    return tryCatch(async () => {
      const conditions: SQL[] = [];
      // Only channels inside the caller's scope (D-310); no filter for every channel.
      const inScope = channelIdIn(messages.channelId, scope);
      if (inScope !== undefined) conditions.push(inScope);

      if (filters.dateFrom) {
        conditions.push(gte(messages.receivedAt, new Date(filters.dateFrom)));
      }

      if (filters.dateTo) {
        conditions.push(lte(messages.receivedAt, new Date(filters.dateTo)));
      }

      if (filters.channelIds) {
        const ids = filters.channelIds.split(',').map((s) => s.trim()).filter((s) => s.length > 0);
        if (ids.length > 0) {
          conditions.push(inArray(messages.channelId, ids));
        }
      }

      // A message matches the status filter if ANY of its connector messages
      // (source OR destination) has that status — so destination send failures,
      // the dominant healthcare failure mode, surface in the triage feed instead
      // of being hidden behind a source-only (metaDataId=0) join.
      if (filters.status) {
        conditions.push(sql`exists (
          select 1 from ${connectorMessages} cm
          where cm.channel_id = ${messages.channelId}
            and cm.message_id = ${messages.id}
            and cm.status = ${filters.status}
        )`);
      }

      const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

      // Count — one row per message (no connector fan-out).
      const countQuery = db.select({ total: sql<number>`count(*)::int` }).from(messages);
      const countResult = whereClause
        ? await countQuery.where(whereClause)
        : await countQuery;

      const total = countResult[0]?.total ?? 0;

      // In two statements: in one, Postgres plans every channel's partition of the connectors for each
      // of the two values. In one snapshot, so that a message still has the status it was found by.
      const { rows, shown } = await db.transaction(async (tx) => {
        const { rows: found } = await tx.execute<{ id: string; channel_id: string; name: string | null; deleted: boolean; received_at: string; processed: boolean }>(sql`
          SELECT ${messages.id}, ${messages.channelId}, ${channels.name}, ${channels.id} IS NULL OR ${channels.deletedAt} IS NOT NULL AS deleted, ${messages.receivedAt}, ${messages.processed}
          FROM ${matchedMessages(whereClause, total, filters.status ? FIND_FIRST_LIMIT : 0)}
          LEFT JOIN ${channels} ON ${channels.id} = ${messages.channelId}
          ORDER BY ${messages.receivedAt} DESC, ${messages.id} DESC, ${messages.channelId}
          LIMIT ${filters.limit} OFFSET ${filters.offset}
        `);
        const page = found.map((m) => ({
          messageId: Number(m.id),
          channelId: m.channel_id,
          channelName: m.name ?? 'Unknown',
          channelDeleted: m.deleted,
          receivedAt: new Date(m.received_at).toISOString(),
          processed: m.processed,
        }));
        return { rows: page, shown: await shownConnectors(tx, page, filters.status ?? 'ERROR') };
      }, { isolationLevel: 'repeatable read', accessMode: 'read only' });

      const items: SearchItem[] = rows.map((row) => {
        const connector = shown.find((c) => c.channelId === row.channelId && c.messageId === row.messageId);
        return {
          ...row,
          status: connector?.status ?? null,
          connectorName: connector?.connectorName ?? null,
        };
      });

      return {
        items,
        total,
        limit: filters.limit,
        offset: filters.offset,
      };
    });
  }
}
