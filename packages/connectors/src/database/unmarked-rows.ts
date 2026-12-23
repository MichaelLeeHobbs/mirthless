import { createHash } from 'node:crypto';
import type { RowVariables } from './update-values.js';

export type Row = Readonly<Record<string, unknown>>;

/** A row that a poll took. */
export interface TakenRow {
  readonly row: Row;
  readonly key: string;
  /** The pipeline has the message: from this poll, or from an earlier one that could not mark the row. */
  readonly recorded: boolean;
  /** From an earlier poll. */
  readonly known: boolean;
  /** For marking the row: its message runs only once. */
  readonly variables: RowVariables;
  marked: boolean;
}

/** Rows are told apart by their whole content, so one that changed is a new row. A hash, because the content is PHI. */
export function rowKey(content: string): string {
  return createHash('sha256').update(content).digest('base64');
}

/**
 * The rows whose message is in the pipeline and which could not be marked: read again, they are
 * marked and not dispatched. A query may return several rows that read the same, so each has an entry,
 * which is what marking it needs of its message. Not kept over a restart.
 */
export class UnmarkedRows {
  private readonly entries = new Map<string, readonly RowVariables[]>();

  /** A copy to take from. */
  remaining(): Map<string, RowVariables[]> {
    return new Map([...this.entries].map(([key, rows]) => [key, [...rows]]));
  }

  /** How many of them are among these rows, and among those counted before. */
  countIn(rows: readonly Row[], before: ReadonlyMap<string, number> = new Map()): ReadonlyMap<string, number> {
    const found = new Map(before);
    let missing = [...this.entries].reduce((sum, [key, kept]) => sum + kept.length - (found.get(key) ?? 0), 0);
    for (const row of rows) {
      if (missing === 0) break;
      const key = rowKey(JSON.stringify(row));
      const count = found.get(key) ?? 0;
      if (count >= (this.entries.get(key)?.length ?? 0)) continue;
      found.set(key, count + 1);
      missing -= 1;
    }
    return found;
  }

  has(key: string): boolean {
    return this.entries.has(key);
  }

  hasMoreThan(found: ReadonlyMap<string, number>): boolean {
    return [...this.entries].some(([key, rows]) => rows.length > (found.get(key) ?? 0));
  }

  /** The others are gone: marked or changed elsewhere. Should one come back, it is new. */
  keepOnly(found: ReadonlyMap<string, number>): void {
    for (const [key, rows] of this.entries) this.keep(key, rows.slice(0, found.get(key) ?? 0));
  }

  settle(taken: readonly TakenRow[]): void {
    for (const { key, recorded, known, marked, variables } of taken) {
      const rows = this.entries.get(key) ?? [];
      const at = rows.indexOf(variables);
      if (known && marked) this.keep(key, rows.filter((_, i) => i !== at));
      if (!known && recorded && !marked) this.keep(key, [...rows, variables]);
    }
  }

  private keep(key: string, rows: readonly RowVariables[]): void {
    if (rows.length > 0) this.entries.set(key, rows);
    else this.entries.delete(key);
  }
}
