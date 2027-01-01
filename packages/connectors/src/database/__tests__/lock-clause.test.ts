import { describe, it, expect } from 'vitest';
import { appendLockClause, codeOnly, skipsLockedRows, unheldRowsReason, withoutLocks } from '../lock-clause.js';

const LOCK = ' FOR UPDATE SKIP LOCKED';
const BOTH = ['postgresql', 'mysql'] as const;

/** A text of `size` characters or more. The default takes seconds when it is read again from each place in it. */
const long = (part: string | ((i: number) => string), size = 100_000): string => Array.from({ length: Math.ceil(size / (typeof part === 'string' ? part : part(0)).length) }, (_, i) => (typeof part === 'string' ? part : part(i))).join('');

function expectQuick(run: () => void): void {
  const started = performance.now();
  run();
  expect(performance.now() - started).toBeLessThan(1_000);
}

describe('codeOnly', () => {
  it.each([
    ["a 'b''c' d", 'postgresql', 'a xxxxxx d'],
    ["a E'b\\'c' d", 'postgresql', 'a xxxxxxx d'],
    ["a 'b\\' d", 'postgresql', 'a xxxx d'],
    ["a 'b\\'c' d", 'mysql', 'a xxxxxx d'],
    ['a $$b$c$$ d', 'postgresql', 'a xxxxxxx d'],
    ['a $t$ $$ $u$ $t$ d', 'postgresql', 'a xxxxxxxxxxxxxx d'],
    ['a $t$u$ b $u$ d', 'postgresql', 'a $txxxxxxxxx d'],
    ['a /* b */ c -- d\ne', 'postgresql', 'a         c     \ne'],
    ['a # b\nc --d', 'mysql', 'a    \nc --d'],
  ] as const)('blanks the comments and masks the quoted text of %j (%s)', (query, vendor, code) => {
    expect(codeOnly(query, vendor)).toBe(code);
  });

  it.each([
    ["a /* b 'c' d", 'postgresql', 'a /* b xxx d'],
    ['a $t$ b "c" d', 'postgresql', 'a $t$ b xxx d'],
    ["a \" b 'c' d", 'postgresql', 'a " b xxx d'],
    ["a 'b''c /* d */", 'postgresql', "a xxx'c        "],
    ["a ` b 'c' d", 'mysql', 'a ` b xxx d'],
    ["a 'b\\' \"c\" d", 'mysql', "a 'b\\' xxx d"],
  ] as const)('leaves what nothing ends as it is, and reads on after it: %j (%s)', (query, vendor, code) => {
    expect(codeOnly(query, vendor)).toBe(code);
  });

  it.each([
    ['a comment', '/* '],
    ['a dollar quote', '$t$ $u '],
    ['a dollar quote of a tag of its own', (i: number) => `$a${i}$ `],
    ['a dollar quote that shares its dollar with the next', (i: number) => `$a${i}`],
    ["an E'' string", "e'\\"],
    ['a string with escaped quotes', "\\'"],
    ['an identifier with escaped quotes', '\\"'],
    ['a backtick', '``'],
    ['a doubled quote', "''"],
    ['a doubled double quote', '""'],
    ['a line comment', '--'],
    ['a line comment with #', '#'],
  ])('takes time that follows the length of a text with many of %s left open', (_name, part) => {
    expectQuick(() => {
      for (const vendor of ['postgresql', 'mysql'] as const) {
        for (const start of ['', "'", '"', '`', "e'"]) {
          const text = `${start}${long(part)}`;
          expect(codeOnly(text, vendor)).toHaveLength(text.length);
        }
      }
    });
  });
});

describe('appendLockClause', () => {
  it('appends FOR UPDATE SKIP LOCKED and strips a trailing semicolon', () => {
    expect(appendLockClause('SELECT * FROM t WHERE p = false')).toBe(`SELECT * FROM t WHERE p = false${LOCK}`);
    expect(appendLockClause(' SELECT * FROM t ; ')).toBe(`SELECT * FROM t${LOCK}`);
  });

  it.each([
    'SELECT * FROM t FOR UPDATE',
    'SELECT * FROM t FOR  update OF t NOWAIT',
    'SELECT * FROM t FOR UPDATE LIMIT 5',
    'SELECT * FROM q JOIN r USING (id) FOR UPDATE OF q FOR SHARE OF r',
    'WITH c AS (SELECT * FROM t FOR UPDATE SKIP LOCKED) SELECT count(*) FROM c',
  ])('leaves a query that claims its rows as it is: %s', (query) => {
    expect(appendLockClause(query)).toBe(query);
  });

  it.each([
    ['SELECT * FROM t FOR SHARE', 'SELECT * FROM t FOR UPDATE'],
    ['SELECT * FROM t for\n share OF t SKIP LOCKED;', 'SELECT * FROM t FOR UPDATE OF t SKIP LOCKED'],
    ['SELECT * FROM t FOR SHARE LIMIT 5', 'SELECT * FROM t FOR UPDATE LIMIT 5'],
    ['WITH c AS (SELECT * FROM t FOR SHARE) SELECT * FROM c FOR SHARE', 'WITH c AS (SELECT * FROM t FOR UPDATE) SELECT * FROM c FOR UPDATE'],
    ['(SELECT * FROM t FOR SHARE)', '(SELECT * FROM t FOR UPDATE)'],
    ['UPDATE t SET a = 1 WHERE id IN (SELECT id FROM t FOR SHARE) RETURNING *', 'UPDATE t SET a = 1 WHERE id IN (SELECT id FROM t FOR UPDATE) RETURNING *'],
    ['SELECT * FROM a, b FOR SHARE OF a FOR SHARE OF b NOWAIT', 'SELECT * FROM a, b FOR UPDATE OF a FOR UPDATE OF b NOWAIT'],
  ])('claims the rows a share lock would let two sources read: %s', (query, claimed) => {
    expect(appendLockClause(query)).toBe(claimed);
  });

  it.each([
    ['WITH c AS (SELECT * FROM t FOR SHARE) SELECT * FROM c', 'WITH c AS (SELECT * FROM t FOR UPDATE) SELECT * FROM c'],
    ['WITH c AS MATERIALIZED (SELECT * FROM t WHERE (a) = 1 FOR SHARE) SELECT * FROM c', 'WITH c AS MATERIALIZED (SELECT * FROM t WHERE (a) = 1 FOR UPDATE) SELECT * FROM c'],
    ['SELECT * FROM (SELECT * FROM t FOR SHARE) s', 'SELECT * FROM (SELECT * FROM t FOR UPDATE) s'],
    ['SELECT * FROM q JOIN (SELECT * FROM r FOR SHARE) s USING (id)', 'SELECT * FROM q JOIN (SELECT * FROM r FOR UPDATE) s USING (id)'],
  ])('claims the rows of a CTE or derived table, and the outer ones too: %s', (query, claimed) => {
    expect(appendLockClause(query)).toBe(`${claimed}${LOCK}`);
  });

  it.each([
    'SELECT * FROM t WHERE id IN (SELECT id FROM r FOR SHARE)',
    'SELECT * FROM t WHERE EXISTS (SELECT 1 FROM (SELECT id FROM r FOR SHARE) s)',
    'SELECT id, (SELECT name FROM r FOR SHARE) FROM t',
    'SELECT * FROM t WHERE id > ALL (SELECT id FROM r FOR SHARE)',
    'SELECT * FROM t WHERE code IS DISTINCT FROM (SELECT code FROM r LIMIT 1 FOR SHARE)',
  ])('claims the outer rows when only a subquery of a condition or a column takes a share lock: %s', (query) => {
    expect(appendLockClause(query)).toBe(`${query}${LOCK}`);
  });

  it('is quick on a long comment', () => {
    const query = `SELECT * /*${' '.repeat(200_000)}*/ FROM t`;
    const started = performance.now();
    expect(appendLockClause(query)).toBe(`${query}${LOCK}`);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it.each([
    ['SELECT id FROM t WHERE a = 1 /*! AND b = 2 */', `SELECT id FROM t WHERE a = 1 /*! AND b = 2 */${LOCK}`],
    ['SELECT id FROM t WHERE a = 1 /*!80000 AND b = 2 */ /* c */ ; -- /*! d */', `SELECT id FROM t WHERE a = 1 /*!80000 AND b = 2 */${LOCK}`],
    ['SELECT id FROM t /*M!100100 WHERE format = 2 */ # c', `SELECT id FROM t /*M!100100 WHERE format = 2 */${LOCK}`],
    ['SELECT id FROM t FOR SHARE /*! */', 'SELECT id FROM t FOR UPDATE /*! */'],
    ['SELECT id FROM t /*! FOR UPDATE */', `SELECT id FROM t${LOCK}`],
    ['SELECT id FROM t /*!80000 FOR SHARE SKIP LOCKED */', `SELECT id FROM t${LOCK}`],
    ['SELECT id FROM t FOR UPDATE /*!80000 SKIP LOCKED */', 'SELECT id FROM t FOR UPDATE /*!80000 SKIP LOCKED */'],
    ['SELECT id FROM t FOR UPDATE /*M! WAIT 5 */; -- c', 'SELECT id FROM t FOR UPDATE /*M! WAIT 5 */'],
    ['SELECT id FROM t FOR SHARE /*! OF t */ /*! NOWAIT */', 'SELECT id FROM t FOR UPDATE /*! OF t */ /*! NOWAIT */'],
    ['SELECT wait.id FROM t /*! wait */', `SELECT wait.id FROM t /*! wait */${LOCK}`],
  ])('keeps a comment at the end that MySQL runs, unless it is a lock: %s', (query, sent) => {
    expect(appendLockClause(query, 'mysql')).toBe(sent);
  });

  it('cuts such a comment off for PostgreSQL, which does not run it', () => {
    expect(appendLockClause('SELECT id FROM t WHERE a = 1 /*! AND b = 2 */')).toBe(`SELECT id FROM t WHERE a = 1${LOCK}`);
  });

  it('is quick on a lock in each of many nested parentheses', () => {
    const nested = `SELECT 1 ${long('from (for share ', 15_000)}`;
    expectQuick(() => {
      expect(appendLockClause(nested)).toBe(`${nested.trim().replaceAll('for share', 'FOR UPDATE')}${LOCK}`);
    });
  });

  it.each([
    ["SELECT * FROM t WHERE a = 'x'FOR SHARE", "SELECT * FROM t WHERE a = 'x'FOR UPDATE"],
    ["SELECT * FROM t WHERE a = 'x'FOR UPDATE", "SELECT * FROM t WHERE a = 'x'FOR UPDATE"],
    ['SELECT * FROM t FOR /* c */ SHARE', 'SELECT * FROM t FOR UPDATE'],
    ['SELECT * FROM t FOR -- c\nUPDATE', 'SELECT * FROM t FOR -- c\nUPDATE'],
    ['SELECT"id" FROM t WHERE id IN (SELECT id FROM r FOR SHARE)', `SELECT"id" FROM t WHERE id IN (SELECT id FROM r FOR SHARE)${LOCK}`],
  ])('reads a lock that touches a quote or has a comment in it as any other: %j', (query, claimed) => {
    expect(appendLockClause(query)).toBe(claimed);
  });

  it.each([
    ["SELECT * FROM t WHERE note = 'for update'", 'postgresql'],
    ["SELECT * FROM t WHERE note = 'for share'", 'postgresql'],
    ["SELECT * FROM t WHERE note = 'it''s for update'", 'postgresql'],
    ["SELECT * FROM t WHERE note = E'it\\'s for update'", 'postgresql'],
    ["SELECT * FROM t WHERE path = 'C:\\' AND note <> 'for update'", 'postgresql'],
    ['SELECT * FROM t WHERE note = $q$for update$q$', 'postgresql'],
    ['SELECT "for update" FROM t', 'postgresql'],
    ['SELECT a /* for update */ FROM t', 'postgresql'],
    ['SELECT a -- for share\nFROM t', 'postgresql'],
    ["SELECT * FROM t WHERE note = 'it\\'s for update'", 'mysql'],
    ['SELECT * FROM t WHERE note = "for share"', 'mysql'],
    ['SELECT `for update` FROM t', 'mysql'],
    ['SELECT a # for update\nFROM t', 'mysql'],
    ['SELECT for_update FROM t', 'mysql'],
  ] as const)('does not take text or a comment for a lock: %s (%s)', (query, vendor) => {
    expect(appendLockClause(query, vendor)).toBe(`${query}${LOCK}`);
  });

  it.each([
    ['SELECT * FROM t -- the new ones', 'postgresql'],
    ['SELECT * FROM t; -- the new ones', 'postgresql'],
    ['SELECT * FROM t /* the new ones */', 'postgresql'],
    ['SELECT * FROM t # the new ones', 'mysql'],
    ['SELECT * FROM t -- the new ones', 'mysql'],
  ] as const)('is not hidden by a comment at the end: %s (%s)', (query, vendor) => {
    expect(appendLockClause(query, vendor)).toBe(`SELECT * FROM t${LOCK}`);
  });

  it('keeps text at the end of the query', () => {
    expect(appendLockClause("SELECT * FROM t WHERE status = 'NEW;'")).toBe(`SELECT * FROM t WHERE status = 'NEW;'${LOCK}`);
    expect(appendLockClause("SELECT * FROM t WHERE status = '--'", 'mysql')).toBe(`SELECT * FROM t WHERE status = '--'${LOCK}`);
  });

  // #949: each form was run on MySQL 8.4 or MariaDB 11.4. Only MariaDB takes a wait after LOCK IN SHARE MODE.
  it.each([
    ['SELECT id FROM t WHERE done = 0 LOCK IN SHARE MODE', 'SELECT id FROM t WHERE done = 0 FOR UPDATE'],
    ['select id from t lock in share mode', 'select id from t FOR UPDATE'],
    ['SELECT id FROM t\nLOCK\r\n  IN\tSHARE\nMODE\n', 'SELECT id FROM t\nFOR UPDATE'],
    ['SELECT id FROM t LOCK IN SHARE MODE ; ', 'SELECT id FROM t FOR UPDATE'],
    ['SELECT id FROM t LOCK IN SHARE MODE; -- the new ones', 'SELECT id FROM t FOR UPDATE'],
    ['SELECT id FROM t LOCK IN SHARE MODE # the new ones', 'SELECT id FROM t FOR UPDATE'],
    ['SELECT id FROM t LOCK/* c */IN SHARE -- c\nMODE', 'SELECT id FROM t FOR UPDATE'],
    ["SELECT id FROM t WHERE a = 'x'LOCK IN SHARE MODE", "SELECT id FROM t WHERE a = 'x'FOR UPDATE"],
    ["SELECT 'lock in share mode' FROM t LOCK IN SHARE MODE", "SELECT 'lock in share mode' FROM t FOR UPDATE"],
    ['SELECT id FROM t LOCK IN SHARE MODE SKIP LOCKED', 'SELECT id FROM t FOR UPDATE SKIP LOCKED'],
    ['SELECT id FROM t LOCK IN SHARE MODE NOWAIT', 'SELECT id FROM t FOR UPDATE NOWAIT'],
    ['SELECT id FROM t LOCK IN SHARE MODE WAIT 5', 'SELECT id FROM t FOR UPDATE WAIT 5'],
    ['SELECT id FROM t FOR UPDATE WAIT 5;', 'SELECT id FROM t FOR UPDATE WAIT 5'],
    ['SELECT id FROM t LOCK IN SHARE MODE /*M! WAIT 5 */', 'SELECT id FROM t FOR UPDATE /*M! WAIT 5 */'],
    ['SELECT id FROM t /*! LOCK IN SHARE MODE */', `SELECT id FROM t${LOCK}`],
    ['(SELECT id FROM t LOCK IN SHARE MODE)', '(SELECT id FROM t FOR UPDATE)'],
    ['SELECT * FROM (SELECT id FROM t LOCK IN SHARE MODE) s', `SELECT * FROM (SELECT id FROM t FOR UPDATE) s${LOCK}`],
    ['WITH c AS (SELECT id FROM t LOCK IN SHARE MODE) SELECT * FROM c', `WITH c AS (SELECT id FROM t FOR UPDATE) SELECT * FROM c${LOCK}`],
    ['SELECT id FROM t WHERE id = (SELECT max(id) FROM u LOCK IN SHARE MODE) LOCK IN SHARE MODE', 'SELECT id FROM t WHERE id = (SELECT max(id) FROM u LOCK IN SHARE MODE) FOR UPDATE'],
  ])('takes LOCK IN SHARE MODE as FOR SHARE: %j', (query, claimed) => {
    expect(appendLockClause(query, 'mysql')).toBe(claimed);
  });

  it.each([
    "SELECT id FROM t WHERE note = 'lock in share mode'",
    'SELECT `lock in share mode` FROM t',
    'SELECT id /* lock in share mode */ FROM t',
    'SELECT id # lock in share mode\nFROM t',
    'SELECT id FROM t WHERE id IN (SELECT id FROM u LOCK IN SHARE MODE)',
    'SELECT id, (SELECT name FROM u LOCK IN SHARE MODE) FROM t',
  ])('leaves LOCK IN SHARE MODE that does not lock the rows of the query: %j', (query) => {
    expect(appendLockClause(query, 'mysql')).toBe(`${query}${LOCK}`);
  });

  it('changes a share lock and not the text beside it', () => {
    expect(appendLockClause("SELECT 'for share' FROM t FOR SHARE")).toBe("SELECT 'for share' FROM t FOR UPDATE");
  });
});

describe('withoutLocks', () => {
  it('takes out a lock that touches a quote or has a comment in it', () => {
    expect(withoutLocks("SELECT * FROM t WHERE a = 'x'FOR UPDATE SKIP LOCKED", 'postgresql')).toBe("SELECT * FROM t WHERE a = 'x'");
    expect(withoutLocks('SELECT * FROM t FOR /* c */ UPDATE OF"t", "u v" NOWAIT', 'postgresql')).toBe('SELECT * FROM t ');
  });

  it.each([
    ['SELECT id FROM "t" FOR UPDATE OF "t"SKIP LOCKED', 'SELECT id FROM "t" '],
    ['SELECT id FROM "t" FOR UPDATE OF s."t" , u NOWAIT LIMIT 5', 'SELECT id FROM "t"  LIMIT 5'],
    ['SELECT id FROM "t" FOR UPDATE OF "t"LIMIT 5', 'SELECT id FROM "t" LIMIT 5'],
    ['SELECT id FROM "t", "u" FOR UPDATE OF "t"FOR SHARE OF "u"', 'SELECT id FROM "t", "u" '],
    ['SELECT id FROM aufträge FOR UPDATE OF aufträge SKIP LOCKED', 'SELECT id FROM aufträge '],
  ])('ends a lock where the word after its last table starts: %s', (query, all) => {
    expect(withoutLocks(query, 'postgresql')).toBe(all);
  });

  it.each([
    ['SELECT * FROM t FOR UPDATE SKIP LOCKED', 'SELECT * FROM t '],
    ['SELECT * FROM t for update OF t, u skip locked LIMIT 5', 'SELECT * FROM t  LIMIT 5'],
    ['WITH c AS (SELECT * FROM t FOR UPDATE SKIP LOCKED) SELECT * FROM c', 'WITH c AS (SELECT * FROM t ) SELECT * FROM c'],
    ['SELECT * FROM a, b FOR UPDATE OF a FOR SHARE OF "b", c.d SKIP LOCKED', 'SELECT * FROM a, b  '],
    ['SELECT * FROM t WHERE id IN (SELECT id FROM r FOR SHARE) FOR UPDATE SKIP LOCKED', 'SELECT * FROM t WHERE id IN (SELECT id FROM r ) '],
    ['SELECT * FROM t FOR NO KEY UPDATE NOWAIT FOR KEY SHARE FOR UPDATE SKIP LOCKED', 'SELECT * FROM t   '],
    ["SELECT 'for share' FROM t FOR UPDATE SKIP LOCKED", "SELECT 'for share' FROM t "],
    ['SELECT * FROM t FOR UPDATE NOWAIT', 'SELECT * FROM t '],
    ["SELECT 'for update skip locked' FROM t FOR UPDATE", "SELECT 'for update skip locked' FROM t "],
  ])('reads all rows, and none is held: %s', (query, all) => {
    expect(withoutLocks(query, 'postgresql')).toBe(all);
  });
});

describe('withoutLocks on MySQL and MariaDB', () => {
  it.each([
    ['SELECT id FROM t FOR UPDATE WAIT 5', 'SELECT id FROM t '],
    ['SELECT id FROM t for update\nwait 0.5', 'SELECT id FROM t '],
    ['SELECT id FROM t FOR UPDATE /* c */ WAIT /* c */ 5 ', 'SELECT id FROM t  '],
    ['SELECT id FROM t FOR UPDATE NOWAIT', 'SELECT id FROM t '],
    ['SELECT id FROM t WHERE id = (SELECT max(id) FROM u LOCK IN SHARE MODE WAIT 5) FOR UPDATE WAIT 5', 'SELECT id FROM t WHERE id = (SELECT max(id) FROM u ) '],
    ['SELECT id FROM t FOR UPDATE /*M! WAIT 5 */', 'SELECT id FROM t '],
    ['SELECT id FROM t FOR UPDATE /*!80000 SKIP LOCKED*/ LIMIT 5', 'SELECT id FROM t  LIMIT 5'],
    ['SELECT id FROM t FOR UPDATE /*! OF t */ /*M!100600 NOWAIT */', 'SELECT id FROM t '],
    ['SELECT id FROM t FOR UPDATE OF t /*! SKIP LOCKED */', 'SELECT id FROM t '],
    ["SELECT '/*! SKIP LOCKED */' FROM t FOR UPDATE /* WAIT 5 */", "SELECT '/*! SKIP LOCKED */' FROM t  /* WAIT 5 */"],
    ["SELECT 'lock in share mode wait 5' FROM t wait FOR UPDATE", "SELECT 'lock in share mode wait 5' FROM t wait "],
  ])('leaves nothing of a lock behind: %j', (query, all) => {
    expect(withoutLocks(query, 'mysql')).toBe(all);
  });
});

// #445: the issue's three cases were run against PostgreSQL 17 and MySQL 8.4 with two transactions; the rest follow the databases' locking rules.
describe('unheldRowsReason', () => {

  it.each(BOTH)('names a WITH query whose rows the lock does not hold (%s)', (vendor) => {
    expect(unheldRowsReason('WITH c AS (SELECT id FROM t WHERE NOT done) SELECT * FROM c', vendor)).toMatch(/WITH query/);
    expect(unheldRowsReason('with recursive c(id) as materialized (select id from t) select * from c', vendor)).toMatch(/WITH query/);
    expect(unheldRowsReason('WITH a AS (SELECT id FROM t FOR UPDATE SKIP LOCKED), b AS (SELECT id FROM u) SELECT * FROM b', vendor)).toMatch(/WITH query/);
  });

  it('names a derived table on MySQL, whose rows the lock does not hold there', () => {
    expect(unheldRowsReason('SELECT * FROM (SELECT id FROM t WHERE done = 0) s', 'mysql')).toMatch(/subquery in FROM/);
    expect(unheldRowsReason('SELECT * FROM a JOIN (SELECT id FROM t) s USING (id)', 'mysql')).toMatch(/subquery in FROM/);
    expect(unheldRowsReason('SELECT * FROM a, ((SELECT id FROM t)) s', 'mysql')).toMatch(/subquery in FROM/);
  });

  it('takes a derived table on PostgreSQL, where the lock holds its rows', () => {
    expect(unheldRowsReason('SELECT * FROM (SELECT id FROM t WHERE NOT done) s', 'postgresql')).toBeNull();
  });

  it.each(BOTH)('names a query whose only lock is in a subquery of a condition, which counts as its own (%s)', (vendor) => {
    expect(unheldRowsReason('SELECT id FROM t WHERE EXISTS (SELECT 1 FROM other FOR UPDATE) OR id = 1', vendor)).toMatch(/only lock/);
    expect(unheldRowsReason('SELECT (SELECT max(id) FROM o FOR UPDATE) AS m, id FROM t', vendor)).toMatch(/only lock/);
    expect(unheldRowsReason('WITH c AS (SELECT id FROM t WHERE EXISTS (SELECT 1 FROM o FOR UPDATE)) SELECT * FROM c FOR UPDATE', vendor)).toMatch(/WITH query/);
  });

  it.each(BOTH)('does not take ALL or FROM inside a condition for a source (%s)', (vendor) => {
    expect(unheldRowsReason('SELECT id FROM t WHERE id > ALL (SELECT id FROM o FOR UPDATE) OR id = 1', vendor)).toMatch(/only lock/);
    expect(unheldRowsReason('SELECT ALL (SELECT max(id) FROM o FOR UPDATE) AS m, id FROM t', vendor)).toMatch(/only lock/);
    expect(unheldRowsReason('SELECT id FROM a UNION ALL (SELECT id FROM b FOR UPDATE)', vendor)).not.toMatch(/only lock/);
  });

  it('does not take IS DISTINCT FROM for a source', () => {
    expect(unheldRowsReason('SELECT id FROM t WHERE code IS DISTINCT FROM (SELECT code FROM o LIMIT 1 FOR UPDATE)', 'postgresql')).toMatch(/only lock/);
  });

  it('names a WITH query whose only lock is one that other lockers share', () => {
    expect(unheldRowsReason('WITH c AS (SELECT id FROM t WHERE NOT done FOR KEY SHARE SKIP LOCKED) SELECT * FROM c', 'postgresql')).toMatch(/WITH query/);
  });

  it.each(BOTH)('names a lock that holds only the tables OF names (%s)', (vendor) => {
    expect(unheldRowsReason('SELECT o.* FROM o JOIN i ON i.o_id = o.id FOR UPDATE OF i SKIP LOCKED LIMIT 1', vendor)).toMatch(/OF/);
  });

  it.each(BOTH)('takes a lock that touches a quote or has a comment in it (%s)', (vendor) => {
    expect(unheldRowsReason("SELECT * FROM t WHERE a = 'x'FOR SHARE", vendor)).toBeNull();
    expect(unheldRowsReason('SELECT * FROM t FOR /* the rows */ UPDATE', vendor)).toBeNull();
    expect(unheldRowsReason('WITH w AS (SELECT * FROM t FOR -- c\nUPDATE) SELECT * FROM w', vendor)).toBeNull();
  });

  it.each(BOTH)('names what a lock leaves out when words touch a quote (%s)', (vendor) => {
    expect(unheldRowsReason("SELECT * FROM t JOIN u ON u.id = t.u_id WHERE t.a = 'x'FOR SHARE OF u", vendor)).toMatch(/OF/);
    expect(unheldRowsReason("SELECT id FROM a WHERE x = 'y'UNION SELECT id FROM b", vendor)).toMatch(/UNION/);
  });

  it.each(['from (for update ', '(', '(select ', 'with a as (select 1 for update), ', 'union all (', '(for update)', 'distinct    '])('is quick on a long query of %j', (part) => {
    expectQuick(() => {
      for (const vendor of BOTH) unheldRowsReason(`SELECT 1 ${long(part, 30_000)}`, vendor);
    });
  });

  it('reads a query of many subqueries', () => {
    expect(unheldRowsReason(`SELECT ${'(SELECT 1 FOR UPDATE), '.repeat(300)}1 FROM t`, 'mysql')).toMatch(/only lock/);
  });

  it('names the tables of OF in a comment that MySQL runs', () => {
    expect(unheldRowsReason('SELECT o.* FROM o JOIN i ON i.o_id = o.id FOR UPDATE /*! OF i */', 'mysql')).toMatch(/OF/);
  });

  it('takes LOCK IN SHARE MODE as FOR SHARE', () => {
    expect(unheldRowsReason('SELECT id FROM t LOCK IN SHARE MODE', 'mysql')).toBeNull();
    expect(unheldRowsReason('SELECT * FROM (SELECT id FROM t LOCK IN SHARE MODE) s', 'mysql')).toBeNull();
    expect(unheldRowsReason('SELECT id FROM t WHERE id IN (SELECT id FROM u FOR UPDATE) LOCK IN SHARE MODE', 'mysql')).toMatch(/only lock/);
  });

  it.each(BOTH)('names a UNION, INTERSECT or EXCEPT (%s)', (vendor) => {
    expect(unheldRowsReason('SELECT id FROM a UNION ALL SELECT id FROM b', vendor)).toMatch(/UNION/);
    expect(unheldRowsReason('SELECT id FROM a EXCEPT SELECT id FROM b', vendor)).toMatch(/UNION/);
  });

  it.each(BOTH)('takes the queries whose lock holds their rows (%s)', (vendor) => {
    for (const query of [
      'SELECT * FROM t WHERE done = 0',
      'SELECT * FROM t WHERE done = 0 FOR UPDATE SKIP LOCKED',
      'SELECT * FROM t WHERE id IN (SELECT id FROM r) ORDER BY id LIMIT 5',
      'SELECT * FROM t FOR SHARE',
      'WITH c AS (SELECT id FROM t WHERE done = 0 FOR UPDATE SKIP LOCKED) SELECT * FROM c',
      'SELECT * FROM (SELECT id FROM t FOR UPDATE SKIP LOCKED) s',
      '(SELECT * FROM t WHERE done = 0)',
      "SELECT 'with c as (select 1) union' AS label, CAST(ts AS date) FROM t -- WITH c AS (SELECT 1)",
    ]) {
      expect(unheldRowsReason(query, vendor), query).toBeNull();
    }
  });

  it('takes the PostgreSQL queries whose lock holds their rows', () => {
    for (const query of [
      'SELECT * FROM t WHERE NOT done AND EXISTS (SELECT 1 FROM t AS any_row FOR KEY SHARE SKIP LOCKED) ORDER BY id',
      'WITH c AS NOT MATERIALIZED (SELECT id FROM t FOR NO KEY UPDATE SKIP LOCKED) SELECT * FROM c',
      'UPDATE t SET done = true WHERE NOT done RETURNING *',
    ]) {
      expect(unheldRowsReason(query, 'postgresql'), query).toBeNull();
    }
  });
});

describe('skipsLockedRows', () => {
  it.each(BOTH)('sees SKIP LOCKED that touches a quote, and not one in a quote (%s)', (vendor) => {
    const quote = vendor === 'mysql' ? '`' : '"';
    expect(skipsLockedRows(`SELECT id FROM t FOR UPDATE OF ${quote}t${quote}SKIP LOCKED`, vendor)).toBe(true);
    expect(skipsLockedRows("SELECT 'skip locked' FROM t FOR UPDATE", vendor)).toBe(false);
  });

  it('sees SKIP LOCKED in a comment that MySQL runs, and in no other', () => {
    expect(skipsLockedRows('SELECT id FROM t FOR UPDATE /*!80000 SKIP LOCKED */', 'mysql')).toBe(true);
    expect(skipsLockedRows('SELECT id FROM t FOR UPDATE /* SKIP LOCKED */', 'mysql')).toBe(false);
    expect(skipsLockedRows('SELECT id FROM t FOR UPDATE /*! SKIP LOCKED */', 'postgresql')).toBe(false);
    expect(skipsLockedRows("SELECT '/*! SKIP LOCKED */' FROM t FOR UPDATE", 'mysql')).toBe(false);
  });

  it('is quick on many comments that are left open', () => {
    expectQuick(() => {
      expect(skipsLockedRows(`SELECT 1 ${long('/* ')}SKIP LOCKED`, 'postgresql')).toBe(true);
    });
  });
});
