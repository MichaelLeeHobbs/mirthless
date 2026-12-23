import { rowKey, type Row } from './unmarked-rows.js';
import { columnOf } from './update-values.js';

/** What makes a row the one that was sent before: all its columns, or those that `compareColumns` names. */
export class RowIdentity {
  constructor(private readonly columns: readonly string[]) {}

  keyOf(row: Row): string {
    if (this.columns.length === 0) return rowKey(JSON.stringify(row));
    return rowKey(JSON.stringify(this.columns.map((name) => {
      const column = columnOf(row, name, 'compareColumns');
      if (column === undefined) throw new Error(`The row has no column "${name}", which compareColumns names`);
      return row[column];
    })));
  }

  /** Of two rows that count as one, a poll could take the wrong one for the row that was sent. */
  refuseAlike(rows: readonly Row[]): void {
    if (this.columns.length === 0) return;
    if (new Set(rows.map((row) => this.keyOf(row))).size === rows.length) return;
    throw new Error(`Rows of one poll have the same values in ${this.columns.join(', ')}, which compareColumns names, so nothing tells them apart and none was sent. Name the columns of the key too`);
  }
}
