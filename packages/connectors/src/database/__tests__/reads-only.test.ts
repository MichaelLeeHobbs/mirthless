import { describe, it, expect } from 'vitest';
import { hasSecondStatement, readsOnly } from '../reads-only.js';

const BOTH = ['postgresql', 'mysql'] as const;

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
    readsOnly(`SELECT ${'from a '.repeat(20_000)}`, 'postgresql');
    readsOnly(`SELECT '${'a'.repeat(200_000)}'`, 'postgresql');
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
