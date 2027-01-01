// Metadata only by default (no PHI); includeContent adds the raw source and the attachments,
// which the controller audits.

import { tryCatch, type Result } from 'stderr-lib';
import { sql } from 'drizzle-orm';
import { CONTENT_TYPE, MESSAGE_EXPORT_CONTENT_MAX_MB, type MessageExportQuery } from '@galvanigraph/core-models';
import { plural } from '@galvanigraph/core-util';
import { db, type DbTransaction } from '../lib/db.js';
import { storedText } from '../lib/content-crypto.js';
import { escapeCsvField } from '../lib/csv.js';
import { findFirstLimit, matchedMessages, messageConditions } from '../lib/message-filter.js';
import { ServiceError } from '../lib/service-error.js';

export interface ExportedAttachment {
  readonly id: string;
  readonly mimeType: string | null;
  readonly size: number;
  /** Decrypted PHI. */
  readonly content: string;
}

export interface MessageExportRow {
  readonly messageId: number;
  readonly correlationId: string;
  readonly receivedAt: string;
  readonly processed: boolean;
  readonly statuses: string;
  /** Decrypted PHI; present only with includeContent. */
  readonly content?: string;
  /** Present only with includeContent. */
  readonly attachments?: readonly ExportedAttachment[];
}

export interface MessageExportData {
  readonly rows: readonly MessageExportRow[];
  readonly total: number;
  readonly truncated: boolean;
}

const CSV_COLUMNS = ['messageId', 'correlationId', 'receivedAt', 'processed', 'statuses'] as const;

function toIso(value: string | Date): string {
  return typeof value === 'string' ? value : value.toISOString();
}

async function loadStatuses(tx: DbTransaction, channelId: string, ids: readonly number[]): Promise<Map<number, string>> {
  const idParams = ids.map((id) => sql`${id}`);
  const rows = await tx.execute<{ message_id: number; meta_data_id: number; connector_name: string | null; status: string }>(sql`
    SELECT message_id, meta_data_id, connector_name, status
    FROM connector_messages
    WHERE channel_id = ${channelId} AND message_id IN (${sql.join(idParams, sql`, `)})
    ORDER BY meta_data_id ASC
  `);
  const map = new Map<number, string>();
  for (const row of rows.rows) {
    const id = Number(row.message_id);
    const label = `${row.connector_name ?? 'connector'}(${String(row.meta_data_id)})=${row.status}`;
    const existing = map.get(id);
    map.set(id, existing ? `${existing}; ${label}` : label);
  }
  return map;
}

const MB = 1024 * 1024;

/** Before any of it is read: Postgres knows the length of a stored text without loading it. */
async function refuseTooLarge(tx: DbTransaction, channelId: string, ids: readonly number[]): Promise<void> {
  const idParams = sql.join(ids.map((id) => sql`${id}`), sql`, `);
  const { rows } = await tx.execute<{ bytes: string }>(sql`
    SELECT COALESCE(SUM(octet_length(content)), 0) AS bytes FROM (
      SELECT content FROM message_content
      WHERE channel_id = ${channelId} AND meta_data_id = 0 AND content_type = ${CONTENT_TYPE.RAW} AND message_id IN (${idParams})
      UNION ALL
      SELECT content FROM message_attachments WHERE channel_id = ${channelId} AND message_id IN (${idParams})
    ) stored
  `);
  const size = Number(rows[0]!.bytes) / MB;
  if (size <= MESSAGE_EXPORT_CONTENT_MAX_MB) return;
  const advice = ids.length === 1 ? 'Read this message in the message browser, or export without content.' : 'Narrow the filters, lower the limit, or export without content.';
  throw new ServiceError('INVALID_INPUT', `The content of ${plural(ids.length, 'message')} takes ${String(Math.ceil(size))} MB, and an export holds at most ${String(MESSAGE_EXPORT_CONTENT_MAX_MB)} MB of it. ${advice}`);
}

/** One message that cannot be read stops the export, which says which one: a file that left it out would be taken for complete. */
function textOf(messageId: number, row: { readonly content: string | null; readonly is_encrypted: boolean }): string {
  const text = tryCatch(() => storedText({ content: row.content, isEncrypted: row.is_encrypted }) ?? '');
  if (text.ok) return text.value;
  throw new ServiceError('INTERNAL', `Nothing was exported: what is stored encrypted of message ${String(messageId)} cannot be decrypted. The server may have no CONTENT_ENCRYPTION_KEY, or another one than when it was stored. Narrow the filters to leave this message out, or export without content.`, undefined, { cause: text.error });
}

async function loadRawContent(tx: DbTransaction, channelId: string, ids: readonly number[]): Promise<Map<number, string>> {
  const idParams = ids.map((id) => sql`${id}`);
  const rows = await tx.execute<{ message_id: number; content: string | null; is_encrypted: boolean }>(sql`
    SELECT message_id, content, is_encrypted
    FROM message_content
    WHERE channel_id = ${channelId} AND meta_data_id = 0 AND content_type = ${CONTENT_TYPE.RAW}
      AND message_id IN (${sql.join(idParams, sql`, `)})
  `);
  const map = new Map<number, string>();
  for (const row of rows.rows) {
    const id = Number(row.message_id);
    map.set(id, textOf(id, row));
  }
  return map;
}

async function loadAttachments(tx: DbTransaction, channelId: string, ids: readonly number[]): Promise<Map<number, ExportedAttachment[]>> {
  const idParams = ids.map((id) => sql`${id}`);
  const { rows } = await tx.execute<{ message_id: number; id: string; mime_type: string | null; attachment_size: number; content: string; is_encrypted: boolean }>(sql`
    SELECT message_id, id, mime_type, attachment_size, content, is_encrypted
    FROM message_attachments
    WHERE channel_id = ${channelId} AND message_id IN (${sql.join(idParams, sql`, `)})
    ORDER BY message_id, id, segment_id
  `);
  const map = new Map<number, ExportedAttachment[]>();
  for (const row of rows) {
    const id = Number(row.message_id);
    const attachment = { id: row.id, mimeType: row.mime_type, size: row.attachment_size, content: textOf(id, row) };
    const ofMessage = map.get(id);
    if (ofMessage) ofMessage.push(attachment);
    else map.set(id, [attachment]);
  }
  return map;
}

export class MessageExportService {
  static async collect(channelId: string, query: MessageExportQuery): Promise<Result<MessageExportData>> {
    // In one snapshot: a message that arrives between the reads would make a cut file count as complete.
    return tryCatch(db.transaction(async (tx) => {
      const where = messageConditions(channelId, query);

      const countRes = await tx.execute<{ count: string }>(sql`SELECT COUNT(*) as count FROM messages WHERE ${where}`);
      const total = Number(countRes.rows[0]?.count ?? 0);

      const dataRes = await tx.execute<{ id: number; correlation_id: string; received_at: string; processed: boolean }>(sql`
        SELECT id, correlation_id, received_at, processed
        FROM ${matchedMessages(where, total, findFirstLimit(query))}
        ORDER BY received_at DESC, id DESC
        LIMIT ${query.limit}
      `);

      const ids = dataRes.rows.map((r) => Number(r.id));
      const statuses = ids.length > 0 ? await loadStatuses(tx, channelId, ids) : new Map<number, string>();
      const withContent = query.includeContent && ids.length > 0;
      if (withContent) await refuseTooLarge(tx, channelId, ids);
      const contents = withContent ? await loadRawContent(tx, channelId, ids) : new Map<number, string>();
      const attachments = withContent ? await loadAttachments(tx, channelId, ids) : new Map<number, ExportedAttachment[]>();

      const rows: MessageExportRow[] = dataRes.rows.map((r) => {
        const id = Number(r.id);
        const base: MessageExportRow = {
          messageId: id,
          correlationId: r.correlation_id,
          receivedAt: toIso(r.received_at),
          processed: r.processed,
          statuses: statuses.get(id) ?? '',
        };
        return query.includeContent ? { ...base, content: contents.get(id) ?? '', attachments: attachments.get(id) ?? [] } : base;
      });

      return { rows, total, truncated: total > rows.length };
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' }));
  }

  /** RFC 4180 CSV. */
  static toCsv(data: MessageExportData, includeContent: boolean): string {
    const columns = includeContent ? [...CSV_COLUMNS, 'content', 'attachments'] : [...CSV_COLUMNS];
    const header = columns.join(',');
    const lines = data.rows.map((row) => {
      const fields = [
        String(row.messageId),
        row.correlationId,
        row.receivedAt,
        String(row.processed),
        row.statuses,
      ];
      if (includeContent) fields.push(row.content ?? '', row.attachments?.length ? JSON.stringify(row.attachments) : '');
      return fields.map(escapeCsvField).join(',');
    });
    return `${header}\r\n${lines.join('\r\n')}${data.rows.length > 0 ? '\r\n' : ''}`;
  }

  static toJson(data: MessageExportData, includeContent: boolean): string {
    const out = data.rows.map((row) => {
      const base: Record<string, unknown> = {
        messageId: row.messageId,
        correlationId: row.correlationId,
        receivedAt: row.receivedAt,
        processed: row.processed,
        statuses: row.statuses,
      };
      if (includeContent) {
        base['content'] = row.content ?? '';
        base['attachments'] = row.attachments ?? [];
      }
      return base;
    });
    return JSON.stringify(out, null, 2);
  }
}
