import { describe, it, expect } from 'vitest';
import { appendLockClause } from '../lock-clause.js';
import { hasSecondStatement, readsOnly, rowCountOf, unpollable } from '../reads-only.js';

const BOTH = ['postgresql', 'mysql'] as const;

describe('rowCountOf', () => {
  const ALL = ['postgresql', 'mysql', 'sqlserver'] as const;

  it.each(ALL.flatMap((vendor) => ([
    ['COUNTS', 'UPDATE t SET done = 1 WHERE id = ${id};'],
    ['COUNTS', '-- mark; it\n delete from t where id = ${update} and v = ${if}'],
    ['COUNTS', "UPDATE t SET note = 'a; delete' WHERE id IN (SELECT id FROM u)"],
    ['COUNTS', 'WITH a AS (SELECT id FROM t), b AS (SELECT id FROM a) UPDATE t SET done = 1 WHERE id IN (SELECT id FROM b)'],
    ['COUNTS', 'INSERT INTO sent SELECT id FROM t WHERE id = ${id} AND version = ${version}'],
    ['COUNTS', 'MERGE INTO t USING u ON t.id = u.id WHEN MATCHED THEN UPDATE SET done = 1 WHEN NOT MATCHED THEN INSERT (id) VALUES (1);'],
    ['UNCOUNTED', 'CALL mark(${id})'],
    ['UNCOUNTED', 'SELECT mark(${id})'],
    ['UNCOUNTED', 'EXEC mark ${id}'],
    ['SEVERAL', 'UPDATE t SET done = 1 WHERE id = ${id}; INSERT INTO audit (id) VALUES (1)'],
  ] as const).map(([says, statement]) => [vendor, says, statement] as const)))('for %s it is %s: %s', (vendor, says, statement) => {
    expect(rowCountOf(statement, vendor)).toBe(says);
  });

  it.each([
    'UPDATE t SET done = 1 WHERE id = ${id} INSERT audit (id) VALUES (1)',
    'UPDATE t SET done = 1 WHERE id = ${id} EXEC told',
    'SET NOCOUNT ON UPDATE t SET done = 1',
    'IF 1 = 1 UPDATE t SET done = 1',
    'BEGIN UPDATE t SET done = 1 END',
  ])('sees several statements for SQL Server, which needs no semicolon: %s', (statement) => {
    expect(rowCountOf(statement, 'sqlserver')).toBe('SEVERAL');
  });
});

describe('readsOnly', () => {
  it.each(BOTH.flatMap((vendor) => [
    'SELECT * FROM t',
    '  select id from t where done = false;  ',
    '/* the queue */ SELECT * FROM t -- newest first\n ORDER BY id',
    '((SELECT id FROM a) UNION ALL (SELECT id FROM b)) ORDER BY id',
    'SELECT * FROM t FOR UPDATE',
    'SELECT * FROM t FOR UPDATE OF t SKIP LOCKED',
    'WITH due AS (SELECT * FROM t) SELECT * FROM due JOIN u USING (id)',
    'SELECT * FROM (SELECT id FROM t) x JOIN LATERAL (SELECT 1) y ON true',
    'TABLE t',
    'VALUES (1), (2)',
    "SELECT 'delete; into' AS note, last_update, replace(name, 'a', 'b') FROM t",
    'SELECT coalesce(name, lower(code)) FROM t WHERE id IN (SELECT id FROM u)',
    'SELECT count(*) FROM t WHERE created > now() AND extract(day FROM now()) = 1 GROUP BY (id) HAVING max(id) > 1',
  ].map((query) => [vendor, query] as const)))('takes one query that only reads (%s): %s', (vendor, query) => {
    expect(readsOnly(query, vendor)).toBe(true);
  });

  it.each(BOTH.flatMap((vendor) => [
    ['another first word', 'UPDATE t SET done = true RETURNING *'],
    ['another first word', 'CALL take_rows()'],
    ['another first word', 'EXPLAIN ANALYZE SELECT 1'],
    ['no text', ''],
    ['a comment in front', '/* SELECT */ DELETE FROM t RETURNING *'],
    ['a comment in front', '-- SELECT\nUPDATE t SET done = true RETURNING *'],
    ['a bracket in front', '(UPDATE t SET done = true RETURNING *)'],
    ['a WITH that writes', 'WITH x AS (INSERT INTO log SELECT 1 RETURNING id) SELECT * FROM x'],
    ['a WITH that writes', 'WITH x AS (UPDATE t SET done = true RETURNING id) SELECT * FROM x'],
    ['a WITH that writes', 'WITH x AS MATERIALIZED ( /* now */ DELETE FROM t RETURNING id) SELECT * FROM x'],
    ['a WITH that writes', 'WITH x AS (MERGE INTO t USING u ON t.id = u.id WHEN MATCHED THEN DO NOTHING RETURNING t.id) SELECT * FROM x'],
    ['a WITH before a write', 'WITH x AS (SELECT id FROM t) UPDATE t SET done = true FROM x WHERE x.id = t.id RETURNING t.id'],
    ['SELECT ... INTO', 'SELECT id INTO taken FROM t'],
    ['two statements', 'SELECT 1; DELETE FROM t'],
    ['two statements', 'SELECT 1; SELECT take()'],
    ['two statements', 'SELECT 1; ; SELECT 2'],
    ['a function in FROM', 'SELECT * FROM take_rows()'],
    ['a function in FROM', 'SELECT * FROM "Queue" . "take" (10) AS id'],
    ['a function in FROM', 'SELECT * FROM t CROSS JOIN LATERAL take(t.id)'],
    ['a function in FROM', 'SELECT * FROM t, LATERAL take(t.id)'],
    ['a function in FROM', 'SELECT a.id FROM c, take(c.batch) AS a'],
    ['a function in FROM', 'SELECT * FROM ROWS FROM (take(1)) AS a'],
    ['a function in FROM', 'SELECT * FROM (take(1) CROSS JOIN c)'],
    ['a function in FROM', 'SELECT * FROM"take"(1)'],
    ['a function elsewhere', 'SELECT take(id) FROM t'],
    ['a function elsewhere', 'SELECT id FROM t WHERE NOT done AND mark(id)'],
    ['a function elsewhere', 'SELECT id FROM t WHERE id IN (SELECT take(1))'],
    ['a function elsewhere', 'SELECT id FROM t ORDER BY prénom(id)'],
    ['a name that is not all letters', 'SELECT id FROM t WHERE 2mark(id) = 1'],
    ['a name that is not all letters', 'SELECT id FROM t WHERE $take(id)'],
    ['a name that is not all letters', `SELECT id FROM t WHERE marque${String.fromCharCode(0x301)}(id)`],
    ['a function of a schema with a common name', 'SELECT hospital.lower(id) FROM t'],
    ['quotes that do not end', "SELECT 'a FROM t"],
    ['a comment that does not end', 'SELECT id /* FROM t'],
  ].map(([what = '', query = '']) => [what, vendor, query] as const)))('is in doubt about %s (%s): %s', (_what, vendor, query) => {
    expect(readsOnly(query, vendor)).toBe(false);
  });

  it.each([
    ['postgresql', 'SELECT match(id) FROM t'],
    ['mysql', 'SELECT age(id) FROM t'],
  ] as const)('is in doubt about a name that is a common function only of the other database (%s): %s', (vendor, query) => {
    expect(readsOnly(query, vendor)).toBe(false);
  });

  it('is in doubt about a comment in a comment, which only PostgreSQL ends at the second mark', () => {
    expect(readsOnly('/* /* */ SELECT */ DELETE FROM t RETURNING *', 'postgresql')).toBe(false);
  });

  it.each(['/*!50000 CALL take() */', 'SELECT 1 /*! INTO @a */', 'SELECT 1 /*M! INTO @a */'])('is in doubt about a comment that MySQL or MariaDB runs: %s', (query) => {
    expect(readsOnly(query, 'mysql')).toBe(false);
  });

  it.each(BOTH)('tells a second statement from what only looks like one (%s)', (vendor) => {
    expect(hasSecondStatement('SELECT 1; DELETE FROM t', vendor)).toBe(true);
    expect(hasSecondStatement("SELECT ';' AS a; -- ; that is all\n ;", vendor)).toBe(false);
    expect(hasSecondStatement("SELECT 'a; b", vendor)).toBe(false);
  });

  it('reads a long query in little time', () => {
    const started = performance.now();
    readsOnly(`SELECT * FROM ${'a.'.repeat(50_000)}`, 'postgresql');
    readsOnly(`SELECT 1 ${'; '.repeat(50_000)}`, 'postgresql');
    readsOnly(`SELECT 1 ${String.fromCharCode(0xa0).repeat(50_000)}`, 'postgresql');
    readsOnly(`SELECT ${'from a '.repeat(20_000)}`, 'postgresql');
    readsOnly(`SELECT '${'a'.repeat(200_000)}'`, 'postgresql');
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe('unpollable', () => {
  it.each(BOTH.flatMap((vendor) => ([
    ['CALL due()', 'CALL'],
    ['/* orders */ (call due(1));', 'CALL'],
    ['UPDATE t SET done = true WHERE NOT done RETURNING *', 'UPDATE'],
    ["DELETE FROM t WHERE note = 'for update' RETURNING *;", 'DELETE'],
    ['INSERT INTO log (id) SELECT id FROM t RETURNING *', 'INSERT'],
    ['UPDATE t SET done = true WHERE id IN (SELECT id FROM t FOR NO KEY UPDATE) RETURNING *', 'UPDATE'],
    ['WITH due AS (SELECT id FROM t) UPDATE t SET done = true FROM due WHERE t.id = due.id RETURNING t.*', 'UPDATE'],
    ['WITH a AS MATERIALIZED (SELECT 1), b (id) AS (SELECT (2)) DELETE FROM t USING b RETURNING *', 'DELETE'],
    ['WITH a AS (SELECT 1 AS id) INSERT INTO log (id) SELECT id FROM a RETURNING *', 'INSERT'],
    ['MERGE INTO t USING u ON t.id = u.id WHEN MATCHED THEN DELETE RETURNING *', 'MERGE'],
    ['EXECUTE due', 'EXECUTE'],
    ['FETCH 10 FROM due', 'FETCH'],
    ['SHOW TABLES', 'SHOW'],
  ] as const).map(([query, word]) => [vendor, query, word] as const)))('names what gets no lock (%s): %s', (vendor, query, word) => {
    expect(appendLockClause(query, vendor)).toMatch(/ FOR UPDATE SKIP LOCKED$/);
    expect(unpollable(query, vendor, 'EACH_ROW')?.word).toBe(word);
    expect(unpollable(query, vendor, 'ONCE')?.word).toBe(vendor === 'postgresql' ? word : undefined);
  });

  it.each(BOTH.flatMap((vendor) => [
    'SELECT id, update FROM t',
    ' (SELECT id FROM t)',
    'TABLE t',
    'VALUES (1)',
    'WITH done AS (UPDATE t SET done = true RETURNING *) SELECT * FROM done',
    'WITH a AS (SELECT 1) SELECT count(*) update FROM a',
    'WITH a AS (SELECT 1) SELECT"id", count(*) update FROM a',
    'WITH update AS (SELECT 1) SELECT * FROM update',
    'WITH RECURSIVE r AS (SELECT 1 AS id) SEARCH DEPTH FIRST BY id SET o SELECT count(*) update FROM r',
    'WITH a AS (SELECT 1',
    'SELECT"id" FROM t',
    "SELECT'ORU' AS type, id FROM t",
    'WITH"a" AS (SELECT 1) SELECT * FROM a',
    'SET STATEMENT max_statement_time=60 FOR SELECT id FROM t',
    'EXPLAIN SELECT * FROM t',
    'INSERT INTO batch (note) SELECT note FROM t',
    'WITH a AS (SELECT 1 AS id) INSERT INTO batch (id) SELECT id FROM a',
    'REPLACE INTO batch (note) SELECT note FROM t',
    "CALL due('",
    '',
  ].map((query) => [vendor, query] as const)))('is null for a query, and in doubt (%s): %s', (vendor, query) => {
    expect([unpollable(query, vendor, 'EACH_ROW'), unpollable(query, vendor, 'ONCE')]).toEqual([null, null]);
  });

  it.each(['SELECT`id`,`name` FROM `orders`', '/*!50000 SELECT */ id FROM t', '/*!50000 SELECT */ replace (a, b, c) FROM t'])('is null for what only MySQL reads as a query: %s', (query) => {
    expect(unpollable(query, 'mysql', 'EACH_ROW')).toBeNull();
  });

  it('is null for a query after a comment in a comment, which PostgreSQL allows', () => {
    expect(unpollable('/* a /* b */ call it */ SELECT id FROM t', 'postgresql', 'EACH_ROW')).toBeNull();
    expect(unpollable('/* /* */ call */ SELECT id FROM t', 'postgresql', 'ONCE')).toBeNull();
    expect(unpollable("/* /* */ call don't */ SELECT id FROM t -- it's", 'postgresql', 'ONCE')).toBeNull();
  });

  it.each([' FOR UPDATE', ' FOR SHARE', " WHERE s = 'new'FOR UPDATE", ' FOR /* c */ UPDATE'])('is null for a statement with a lock of its own (%s), which gets no lock added, but not for a cursor', (lock) => {
    const query = `UPDATE t SET done = true WHERE id IN (SELECT id FROM t${lock} SKIP LOCKED) RETURNING *`;
    expect(appendLockClause(query, 'postgresql')).toBe(query.replace('SHARE', 'UPDATE'));
    expect(unpollable(query, 'postgresql', 'EACH_ROW')).toBeNull();
    expect(unpollable(query, 'postgresql', 'ONCE')?.word).toBe('UPDATE');
  });

  it('is null for a statement with a LOCK IN SHARE MODE of its own, which becomes FOR UPDATE', () => {
    const query = 'INSERT INTO log (id) SELECT id FROM t LOCK IN SHARE MODE RETURNING id';
    expect(appendLockClause(query, 'mysql')).toBe('INSERT INTO log (id) SELECT id FROM t FOR UPDATE RETURNING id');
    expect(unpollable(query, 'mysql', 'EACH_ROW')).toBeNull();
  });

  it('names only what sends rows on that database', () => {
    expect(unpollable('CALL due()', 'postgresql', 'EACH_ROW')?.whatWorks).toBe('On PostgreSQL a procedure returns at most one row, of its OUT values: use NEVER and select from a function that marks its rows and returns them (SELECT * FROM due()), or write a SELECT whose rows the update statement marks');
    expect(unpollable('UPDATE t SET a = 1', 'postgresql', 'ONCE')?.whatWorks).toBe('Use NEVER when the statement marks its rows and returns them, or write a SELECT whose rows the update statement marks');
    expect(unpollable('CALL due()', 'mysql', 'EACH_ROW')?.whatWorks).toBe('Use NEVER when the statement marks its rows and returns them, ONCE when it only returns them, or write a SELECT whose rows the update statement marks');
  });

  it('reads a long text in little time, also one with a lock in each parenthesis', () => {
    const started = performance.now();
    for (const text of [`SELECT 1 ${'from (for share '.repeat(20_000)}`, `WITH a AS ${'('.repeat(100_000)}`, `WITH a ${') '.repeat(100_000)}`, `WITH a AS ()${' '.repeat(200_000)}`]) {
      unpollable(text, 'postgresql', 'EACH_ROW');
      unpollable(text, 'mysql', 'ONCE');
    }
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
