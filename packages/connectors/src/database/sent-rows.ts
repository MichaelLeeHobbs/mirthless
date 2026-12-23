/**
 * The rows of a source that marks once per poll whose message is recorded and which no statement has marked yet:
 * how many read like each `rowKey` (D-518). A later poll does not send them again. In memory only.
 */
export class SentRows {
  private sent = new Map<string, number>();
  private left = new Map<string, number>();
  private seen = new Map<string, number>();

  beginPoll(): void {
    this.left = new Map(this.sent);
    this.seen = new Map();
  }

  /** Whether an earlier poll sent this row. */
  take(key: string): boolean {
    if (!takeOne(this.left, key)) return false;
    count(this.seen, key);
    return true;
  }

  add(key: string): void {
    count(this.sent, key);
    count(this.seen, key);
  }

  /** The poll read every row there is, so one it did not see is gone. Should it come back, it is new. */
  readToEnd(): void {
    this.sent = this.seen;
  }

  clear(): void {
    this.sent = new Map();
  }
}

export function count(rows: Map<string, number>, key: string): void {
  rows.set(key, (rows.get(key) ?? 0) + 1);
}

/** Whether there was one. */
export function takeOne(rows: Map<string, number>, key: string): boolean {
  const left = rows.get(key) ?? 0;
  if (left > 0) rows.set(key, left - 1);
  return left > 0;
}
