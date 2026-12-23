import { describe, expect, it } from 'vitest';
import { resultColumns } from '../result-columns.js';
import { DATABASE_VENDOR } from '../database-vendor.js';

describe('resultColumns', () => {
  it.each([
    ['SELECT id, name FROM t', ['id', 'name']],
    ['select distinct o.ID, p."Last Name" as Surname from orders o', ['id', 'surname']],
    ['SELECT id "Order Id" FROM t', ['order id']],
    ['SELECT coalesce(a, b) AS x, (SELECT max(y) FROM u) AS top FROM t', ['x', 'top']],
    ["SELECT 'a, b FROM c' AS label, id /* , hidden */ FROM t", ['label', 'id']],
    ['SELECT a IS DISTINCT FROM b AS changed, id FROM t', ['changed', 'id']],
    ['SELECT id -- the key\nFROM t WHERE status = 1', ['id']],
    ['SELECT now() AS at;', ['at']],
    ['SELECT id::text AS id FROM t', ['id']],
    ['SELECT s.o.id, count(*) total, qty * price AS "Sum" FROM t', ['id', 'total', 'sum']],
    ['SELECT DISTINCT ON (a) id FROM t', ['id']],
    ['SELECT extract(year FROM d) y, CASE WHEN a THEN b END AS c FROM t', ['y', 'c']],
  ])('reads the names of %s, in lower case', (query, names) => {
    expect(resultColumns(query, DATABASE_VENDOR.POSTGRESQL)).toEqual(names);
  });

  it.each([' ', 'distinct ', 'a.', 'a ', ') as ', 'from ', '(', '/* ', '$t$u'])('takes time that follows the length of a query of %j', (part) => {
    const started = performance.now();
    for (const vendor of [DATABASE_VENDOR.POSTGRESQL, DATABASE_VENDOR.MYSQL]) resultColumns(`SELECT a, ${part.repeat(100_000 / part.length)}!`, vendor);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it('reads a name in backticks for MySQL', () => {
    expect(resultColumns('SELECT o.`ID`, `a b` FROM t # , x', DATABASE_VENDOR.MYSQL)).toEqual(['id', 'a b']);
  });

  it.each([
    'SELECT * FROM t', 'SELECT o.*, 1 AS one FROM t o', 'SELECT id, count(*) FROM t', 'SELECT id, 1 FROM t', "SELECT 'x' FROM t", 'SELECT id::text FROM t',
    'WITH q AS (SELECT id FROM t) SELECT id FROM q', '(SELECT id FROM t)', 'CALL orders()', 'SELECT id, FROM t', '',
    'SELECT id, qty * price FROM t', 'SELECT first || last FROM t', 'SELECT NOT done FROM t', 'SELECT done ISNULL FROM t', 'SELECT data->k FROM t', 'SELECT null FROM t',
    "SELECT CASE WHEN s = 1 THEN 'x' ELSE code END FROM t", 'SELECT CASE WHEN a THEN (b) END FROM t', 'SELECT count(*) OVER w FROM t', 'SELECT x COLLATE "C" FROM t',
    'SELECT id::"char" FROM t', "SELECT DATE '2026-01-01' FROM t", "SELECT E'x' FROM t", 'SELECT "a""b" FROM t', 'SELECT ARRAY[a, b] FROM t',
  ])('cannot tell for %s', (query) => {
    expect(resultColumns(query, DATABASE_VENDOR.POSTGRESQL)).toBeNull();
  });
});
