import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

export interface FakeQuery {
  readonly op: 'select' | 'insert' | 'update' | 'delete' | 'execute' | 'count';
  /** Of an `execute` there is none, only its text. */
  readonly table: unknown;
  readonly fields: readonly string[];
  readonly values: unknown;
  readonly text: string;
}

export type Answer = (query: FakeQuery) => readonly unknown[];

/** A database that `answer` gives the rows for. It does not look at a condition: what one selects is for the Postgres suites. */
export function fakeDb(answer: Answer): { readonly db: Record<string, unknown>; readonly writes: FakeQuery[] } {
  const writes: FakeQuery[] = [];
  const ask = (query: FakeQuery): readonly unknown[] => {
    if (['insert', 'update', 'delete'].includes(query.op)) writes.push(query);
    return answer(query);
  };
  function builder(query: FakeQuery): unknown {
    return new Proxy({}, {
      get: (_target, name) => {
        if (name === 'then') return (resolve: (rows: unknown) => unknown, reject: (error: unknown) => unknown) => new Promise((done) => { done(ask(query)); }).then(resolve, reject);
        if (name === 'from') return (table: unknown) => builder({ ...query, table });
        if (name === 'set' || name === 'values') return (values: unknown) => builder({ ...query, values });
        return () => builder(query);
      },
    });
  }
  const empty = { table: null, fields: [], values: null, text: '' };
  const db: Record<string, unknown> = {
    select: (fields: object = {}) => builder({ ...empty, op: 'select', fields: Object.keys(fields) }),
    insert: (table: unknown) => builder({ ...empty, op: 'insert', table }),
    update: (table: unknown) => builder({ ...empty, op: 'update', table }),
    delete: (table: unknown) => builder({ ...empty, op: 'delete', table }),
    execute: async (query: SQL) => ({ rows: ask({ ...empty, op: 'execute', text: new PgDialect().sqlToQuery(query).sql }) }),
    $count: async (table: unknown) => ask({ ...empty, op: 'count', table }).length,
  };
  db['transaction'] = async (run: (tx: unknown) => Promise<unknown>) => run(db);
  return { db, writes };
}
