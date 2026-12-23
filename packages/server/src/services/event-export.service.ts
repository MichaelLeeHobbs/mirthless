import { tryCatch, type Result } from 'stderr-lib';
import { desc } from 'drizzle-orm';
import type { EventExportQuery } from '@galvanigraph/core-models';
import { db } from '../lib/db.js';
import { escapeCsvField } from '../lib/csv.js';
import { events } from '../db/schema/index.js';
import { buildEventWhereConditions } from './event.service.js';
import { ALL_CHANNELS } from '@galvanigraph/core-models';
import type { ChannelScope } from '../lib/channel-scope.js';
import type { ExportCount } from '../lib/export-header.js';

interface EventRow {
  readonly id: number;
  readonly name: string;
  readonly level: string;
  readonly outcome: string;
  readonly userId: string | null;
  readonly ipAddress: string | null;
  readonly attributes: Record<string, unknown> | null;
  readonly createdAt: Date;
}

export interface EventExportFile extends ExportCount {
  readonly text: string;
}

const CSV_COLUMNS = ['id', 'name', 'level', 'outcome', 'userId', 'ipAddress', 'attributes', 'createdAt'] as const;

async function fetchRows(query: EventExportQuery, scope: ChannelScope): Promise<ExportCount & { readonly rows: readonly EventRow[] }> {
  const where = buildEventWhereConditions(query, scope);

  // In one snapshot: an event that arrives between the reads would make a complete file count as cut.
  return db.transaction(async (tx) => {
    const dataQuery = tx
      .select({
        id: events.id,
        name: events.name,
        level: events.level,
        outcome: events.outcome,
        userId: events.userId,
        ipAddress: events.ipAddress,
        attributes: events.attributes,
        createdAt: events.createdAt,
      })
      .from(events);

    const rows = where !== undefined
      ? await dataQuery.where(where).orderBy(desc(events.createdAt), desc(events.id)).limit(query.maxRows)
      : await dataQuery.orderBy(desc(events.createdAt), desc(events.id)).limit(query.maxRows);

    return { rows, exported: rows.length, matched: await tx.$count(events, where) };
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
}

function rowToCsvFields(row: EventRow): string {
  const fields = [
    String(row.id),
    row.name,
    row.level,
    row.outcome,
    row.userId ?? '',
    row.ipAddress ?? '',
    row.attributes !== null ? JSON.stringify(row.attributes) : '',
    row.createdAt.toISOString(),
  ];

  return fields.map(escapeCsvField).join(',');
}

export class EventExportService {
  /** Export matching events as RFC 4180 CSV. */
  static async exportAsCsv(query: EventExportQuery, scope: ChannelScope = ALL_CHANNELS): Promise<Result<EventExportFile>> {
    return tryCatch(async () => {
      const { rows, ...count } = await fetchRows(query, scope);
      const header = CSV_COLUMNS.join(',');
      const lines = rows.map(rowToCsvFields);
      return { ...count, text: `${header}\r\n${lines.join('\r\n')}${rows.length > 0 ? '\r\n' : ''}` };
    });
  }

  static async exportAsJson(query: EventExportQuery, scope: ChannelScope = ALL_CHANNELS): Promise<Result<EventExportFile>> {
    return tryCatch(async () => {
      const { rows, ...count } = await fetchRows(query, scope);

      const data = rows.map((row) => ({
        id: row.id,
        name: row.name,
        level: row.level,
        outcome: row.outcome,
        userId: row.userId ?? null,
        ipAddress: row.ipAddress ?? null,
        attributes: row.attributes ?? null,
        createdAt: row.createdAt.toISOString(),
      }));

      return { ...count, text: JSON.stringify(data, null, 2) };
    });
  }
}
