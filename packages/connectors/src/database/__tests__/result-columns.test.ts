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
  ])('reads the names of %s, in lower case', (query, names) => {
    expect(resultColumns(query, DATABASE_VENDOR.POSTGRESQL)).toEqual(names);
  });

  it('reads a name in backticks for MySQL', () => {
    expect(resultColumns('SELECT o.`ID`, `a b` FROM t # , x', DATABASE_VENDOR.MYSQL)).toEqual(['id', 'a b']);
  });

  it.each([
    'SELECT * FROM t', 'SELECT o.*, 1 AS one FROM t o', 'SELECT id, count(*) FROM t', 'SELECT id, 1 FROM t', "SELECT 'x' FROM t", 'SELECT id::text FROM t',
    'WITH q AS (SELECT id FROM t) SELECT id FROM q', '(SELECT id FROM t)', 'CALL orders()', 'SELECT id, FROM t', '',
  ])('cannot tell for %s', (query) => {
    expect(resultColumns(query, DATABASE_VENDOR.POSTGRESQL)).toBeNull();
  });
});
