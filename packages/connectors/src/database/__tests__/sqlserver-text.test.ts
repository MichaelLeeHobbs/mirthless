import { describe, expect, it } from 'vitest';
import { appendLockClause, codeOnly, skipsLockedRows, unheldRowsReason, withoutLocks } from '../lock-clause.js';
import { hasSecondStatement, readsOnly, unpollable } from '../reads-only.js';
import { resultColumns } from '../result-columns.js';

const VENDOR = 'sqlserver';
const HINT = 'WITH (UPDLOCK, ROWLOCK)';

describe('codeOnly for SQL Server', () => {
  it.each([
    ['a [b c] d', 'a xxxxx d'],
    ['a [b]]c] d', 'a xxxxxx d'],
    ["a N'b''c' d", 'a Nxxxxxx d'],
    ["a 'b\\' d", 'a xxxx d'],
    ['a "b" d', 'a xxx d'],
    ['a /* b /* c */ d */ e', `a${' '.repeat(19)}e`],
    ['a -- [b\nc', 'a      \nc'],
    ['a [b d', 'a [b d'],
    ['a /* b /* c */ d', 'a /* b /* c */ d'],
    ['a $$ # ` d', 'a $$ # ` d'],
  ])('blanks the comments and masks the quoted text of %j', (query, code) => {
    expect(codeOnly(query, VENDOR)).toBe(code);
  });
});

describe('the lock for SQL Server', () => {
  it.each([
    ['SELECT * FROM t', `SELECT * FROM t ${HINT}`],
    ['SELECT * FROM t;', `SELECT * FROM t ${HINT};`],
    ['SELECT * FROM t -- all', `SELECT * FROM t ${HINT} -- all`],
    ['SELECT TOP 10 * FROM dbo.[Order Queue] q WHERE q.sent = 0 ORDER BY q.id', `SELECT TOP 10 * FROM dbo.[Order Queue] q ${HINT} WHERE q.sent = 0 ORDER BY q.id`],
    ['SELECT * FROM his..orders AS o OPTION (MAXDOP 1)', `SELECT * FROM his..orders AS o ${HINT} OPTION (MAXDOP 1)`],
    ['select o.id from o left outer join p on p.id = o.pid, q where 1 in (1, 2)', `select o.id from o ${HINT} left outer join p ${HINT} on p.id = o.pid, q ${HINT} where 1 in (1, 2)`],
    ['SELECT * FROM (o JOIN p ON p.id = o.pid)', `SELECT * FROM (o ${HINT} JOIN p ${HINT} ON p.id = o.pid)`],
    ['SELECT * FROM t TABLESAMPLE (10 PERCENT) REPEATABLE (1) WHERE a = 1', `SELECT * FROM t TABLESAMPLE (10 PERCENT) REPEATABLE (1) ${HINT} WHERE a = 1`],
    ['SELECT * FROM t PIVOT (max(v) FOR k IN ([a], [b])) AS p', `SELECT * FROM t ${HINT} PIVOT (max(v) FOR k IN ([a], [b])) AS p`],
    ['SELECT a FROM t UNION ALL SELECT a FROM u', `SELECT a FROM t ${HINT} UNION ALL SELECT a FROM u ${HINT}`],
    ['(SELECT a FROM t) UNION (SELECT a FROM u)', `(SELECT a FROM t ${HINT}) UNION (SELECT a FROM u ${HINT})`],
    ['SELECT * FROM (SELECT * FROM t) x JOIN u ON u.id = x.id', `SELECT * FROM (SELECT * FROM t ${HINT}) x JOIN u ${HINT} ON u.id = x.id`],
    ['SELECT * FROM a, (SELECT * FROM t) x', `SELECT * FROM a ${HINT}, (SELECT * FROM t ${HINT}) x`],
    ['WITH due (id) AS (SELECT id FROM t) SELECT * FROM due', `WITH due (id) AS (SELECT id FROM t ${HINT}) SELECT * FROM due`],
    ['WITH a AS (SELECT id FROM t), [b c] AS (SELECT id FROM A) SELECT * FROM [b c]', `WITH a AS (SELECT id FROM t ${HINT}), [b c] AS (SELECT id FROM A) SELECT * FROM [b c]`],
    ['SELECT * FROM t CROSS APPLY (SELECT TOP 1 * FROM u WHERE u.id = t.id) x', `SELECT * FROM t ${HINT} CROSS APPLY (SELECT TOP 1 * FROM u ${HINT} WHERE u.id = t.id) x`],
    ['SELECT * FROM t WITH (INDEX(ix_sent))', 'SELECT * FROM t WITH (INDEX(ix_sent), UPDLOCK, ROWLOCK)'],
    ['SELECT * FROM t WITH (READPAST) WHERE sent = 0', 'SELECT * FROM t WITH (READPAST, UPDLOCK, ROWLOCK) WHERE sent = 0'],
    ['SELECT * FROM t (TABLOCK)', 'SELECT * FROM t WITH (TABLOCK, UPDLOCK)'],
    ['SELECT * FROM t a (HOLDLOCK) WHERE 1 = 1', 'SELECT * FROM t a WITH (HOLDLOCK, UPDLOCK, ROWLOCK) WHERE 1 = 1'],
    ['SELECT sum(a) OVER w FROM t WINDOW w AS (ORDER BY id)', `SELECT sum(a) OVER w FROM t ${HINT} WINDOW w AS (ORDER BY id)`],
    ['SELECT window.a FROM t window WHERE 1 = 1', `SELECT window.a FROM t window ${HINT} WHERE 1 = 1`],
    ['SELECT * FROM t JOIN u (NOLOCK) ON u.id = t.id', `SELECT * FROM t ${HINT} JOIN u (NOLOCK) ON u.id = t.id`],
    ['SELECT * FROM t WHERE a IS NOT DISTINCT FROM b', `SELECT * FROM t ${HINT} WHERE a IS NOT DISTINCT FROM b`],
  ])('goes on each table whose rows are the query\'s: %s', (query, locked) => {
    expect(appendLockClause(query, VENDOR)).toBe(locked);
    expect(unheldRowsReason(query, VENDOR)).toBeNull();
  });

  it.each([
    ['a condition', 'SELECT * FROM t WHERE id IN (SELECT id FROM u)', `SELECT * FROM t ${HINT} WHERE id IN (SELECT id FROM u)`],
    ['a column', 'SELECT id, (SELECT max(n) FROM u) AS n FROM t', `SELECT id, (SELECT max(n) FROM u) AS n FROM t ${HINT}`],
    ['a join condition', 'SELECT * FROM t JOIN v ON v.id = (SELECT max(id) FROM u)', `SELECT * FROM t ${HINT} JOIN v ${HINT} ON v.id = (SELECT max(id) FROM u)`],
    ['a function', "SELECT trim('x' FROM name) FROM t CROSS APPLY OPENJSON(t.doc) j", `SELECT trim('x' FROM name) FROM t ${HINT} CROSS APPLY OPENJSON(t.doc) j`],
    ['a function of a schema', 'SELECT * FROM t JOIN dbo.lines(1) l ON l.id = t.id', `SELECT * FROM t ${HINT} JOIN dbo.lines(1) l ON l.id = t.id`],
    ['a function without arguments', 'SELECT * FROM t JOIN dbo.lines() l ON l.id = t.id', `SELECT * FROM t ${HINT} JOIN dbo.lines() l ON l.id = t.id`],
    ['rows in the text', 'SELECT * FROM (VALUES (1), (2)) v (a) JOIN t ON t.a = v.a CROSS APPLY (VALUES (t.b), (t.c)) x (d)', `SELECT * FROM (VALUES (1), (2)) v (a) JOIN t ${HINT} ON t.a = v.a CROSS APPLY (VALUES (t.b), (t.c)) x (d)`],
    ['a table of another server', 'SELECT * FROM t JOIN srv.his.dbo.u u ON u.id = t.id', `SELECT * FROM t ${HINT} JOIN srv.his.dbo.u u ON u.id = t.id`],
    ['a time before', 'SELECT * FROM t JOIN u FOR SYSTEM_TIME AS OF \'2026-01-01\' AS h ON h.id = t.id', `SELECT * FROM t ${HINT} JOIN u FOR SYSTEM_TIME AS OF '2026-01-01' AS h ON h.id = t.id`],
  ])('leaves out %s', (_what, query, locked) => {
    expect(appendLockClause(query, VENDOR)).toBe(locked);
  });

  it.each([
    'SELECT * FROM t WITH (UPDLOCK, READPAST) JOIN u ON u.id = t.id',
    'SELECT * FROM t (xlock)',
    'SELECT * FROM t WITH (TABLOCKX)',
    'EXEC dbo.due',
    'SET NOCOUNT ON; SELECT * FROM t',
    'UPDATE TOP (10) t SET sent = 1 OUTPUT inserted.*',
    'WITH due AS (SELECT TOP 10 * FROM t ORDER BY id) UPDATE due SET sent = 1 OUTPUT inserted.*',
    'SELECT * FROM t DELETE FROM t',
    '',
  ])('is not added to a query with one of its own, or to what is more than a query: %s', (query) => {
    expect(appendLockClause(query, VENDOR)).toBe(query);
  });

  it.each([
    ['NOLOCK', 'SELECT * FROM t WITH (NOLOCK)'],
    ['NOLOCK', 'SELECT * FROM t JOIN u (nolock) ON 1 = 1 WHERE 1 = 1'.replace('t JOIN', 't (NOLOCK) JOIN')],
    ['NOLOCK', 'SELECT id FROM t UNION SELECT id FROM u WITH (READUNCOMMITTED)'],
    ['NOLOCK', 'WITH due AS (SELECT id FROM t (NOLOCK)) SELECT * FROM due'],
    ['NOLOCK', 'SELECT * FROM (SELECT id FROM t (NOLOCK)) x'],
    ['no table', 'SELECT * FROM dbo.due(10)'],
    ['no table', 'SELECT * FROM dbo.due()'],
    ['no table', "SELECT * FROM OPENQUERY(srv, 'SELECT 1')"],
    ['no table', 'SELECT * FROM srv.his.dbo.orders'],
    ['not one SELECT', 'EXEC dbo.due'],
    ['not one SELECT', 'SET NOCOUNT ON; SELECT * FROM t'],
    ['not one SELECT', 'INSERT INTO log (n) VALUES (1); SELECT * FROM t'],
  ])('says why no row is held, with %s: %s', (what, query) => {
    expect(unheldRowsReason(query, VENDOR)).toContain(what);
  });

  it.each([
    'UPDATE t SET sent = 1 OUTPUT inserted.*', 'SELECT 1 AS one', 'SELECT * FROM (VALUES (1), (2)) v (id)', 'SELECT * FROM t WITH (UPDLOCK) JOIN u (NOLOCK) ON 1 = 1',
  ])('finds nothing to say about %s', (query) => {
    expect(unheldRowsReason(query, VENDOR)).toBeNull();
  });

  it('is taken off again for a look at every row', () => {
    const own = 'SELECT * FROM t WITH (UPDLOCK, READPAST, ROWLOCK) JOIN u (xlock) ON f(u.id) = t.id JOIN v WITH (INDEX(ix), UPDLOCK) ON 1 = 1';
    expect(withoutLocks(own, VENDOR)).toBe('SELECT * FROM t  JOIN u  ON f(u.id) = t.id JOIN v WITH (INDEX(ix)) ON 1 = 1');
    expect(withoutLocks(appendLockClause('SELECT * FROM t WHERE a IN (1, 2)', VENDOR), VENDOR)).toBe('SELECT * FROM t  WHERE a IN (1, 2)');
    expect(withoutLocks("SELECT '(UPDLOCK)' AS a FROM t", VENDOR)).toBe("SELECT '(UPDLOCK)' AS a FROM t");
  });

  it('leaves rows out only with READPAST', () => {
    expect(skipsLockedRows('SELECT * FROM t WITH (UPDLOCK, readpast)', VENDOR)).toBe(true);
    expect(skipsLockedRows("SELECT 'READPAST' AS a FROM t WITH (UPDLOCK)", VENDOR)).toBe(false);
  });

  it.each(['(', '((select * from ', 'from t,', 'from t (', 'with (', 'with a as (', 'from t with (updlock,', '[', '/*', 'join ', 'x.', '"'])('takes time that follows the length of a query of %j', (part) => {
    const query = `SELECT * FROM t ${part.repeat(100_000 / part.length)}`;
    const started = performance.now();
    for (const work of [appendLockClause, unheldRowsReason, withoutLocks, skipsLockedRows, readsOnly, hasSecondStatement, resultColumns]) work(query, VENDOR);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

describe('readsOnly for SQL Server', () => {
  it.each([
    'SELECT * FROM t',
    'SELECT TOP 10 [update], [into] FROM [delete];',
    'SELECT dbo.age(born) AS age FROM dbo.due(10)',
    'WITH due (id) AS (SELECT id FROM t) SELECT * FROM due',
    'SELECT * FROM t WITH (UPDLOCK, READPAST)',
    'SELECT * FROM t INNER MERGE JOIN u ON 1 = 1 OPTION (MERGE JOIN, USE HINT (\'x\'))',
    'SELECT id FROM t ORDER BY id OFFSET 0 ROWS FETCH NEXT 5 ROWS ONLY',
    "SELECT CASE WHEN a = 1 THEN 'delete' END AS a FROM t /* ; /* DELETE */ */",
  ])('takes one query that only reads: %s', (query) => {
    expect(readsOnly(query, VENDOR)).toBe(true);
  });

  it.each([
    'UPDATE t SET sent = 1 OUTPUT inserted.*',
    'EXEC due',
    'due',
    'SELECT * INTO u FROM t',
    'SELECT * FROM t; DELETE FROM t',
    'SELECT * FROM t DELETE FROM t',
    'SELECT * FROM t EXEC mark',
    'SELECT * FROM t COMMIT',
    'WITH due AS (SELECT TOP 10 * FROM t) DELETE FROM due OUTPUT deleted.*',
    'SET NOCOUNT ON SELECT * FROM t',
    'SELECT NEXT VALUE FOR seq AS n',
    "SELECT * FROM OPENQUERY(srv, 'EXEC due')",
    "SELECT * FROM OPENROWSET('x', 'y', 'EXEC due') r",
    'SELECT id FROM t FOR JSON PATH',
    "SELECT id FROM t FOR XML PATH('')",
    'SELECT [id FROM t',
    'SELECT id /* a /* b */ FROM t',
  ])('is in doubt about %s', (query) => {
    expect(readsOnly(query, VENDOR)).toBe(false);
  });
});

describe('what a poll of SQL Server cannot do', () => {
  it('refuses two queries, of which it would read one', () => {
    expect(hasSecondStatement('SELECT 1 AS a; SELECT 2 AS b', VENDOR)).toBe(true);
    expect(hasSecondStatement('SET NOCOUNT ON; SELECT 1 AS a; WITH x AS (SELECT 1 AS b) SELECT * FROM x', VENDOR)).toBe(true);
  });

  it.each([
    'SELECT 1 AS a;', 'SET NOCOUNT ON; SELECT 1 AS a', 'DECLARE @n int; SELECT @n = 1; SELECT @n AS n', 'SELECT * FROM t; DELETE FROM t', "SELECT '; SELECT' AS a", 'EXEC due',
    'SELECT id INTO #due FROM t; SELECT * FROM #due', 'DECLARE @id int; SELECT TOP (1) @id = id FROM t; SELECT * FROM u WHERE id = @id', 'DECLARE @id int; SELECT DISTINCT TOP 1 @id = id FROM t; SELECT @id AS id',
  ])('takes %s', (query) => {
    expect(hasSecondStatement(query, VENDOR)).toBe(false);
  });

  it.each(['EXEC due', 'UPDATE t SET sent = 1 OUTPUT inserted.*'])('marks the rows of a statement too: %s', (query) => {
    expect(unpollable(query, VENDOR, 'EACH_ROW')).toBeNull();
    expect(unpollable(query, VENDOR, 'ONCE')).toBeNull();
  });
});

describe('resultColumns for SQL Server', () => {
  it.each([
    ['SELECT o.[ID], [Last Name] FROM t', ['id', 'last name']],
    ['SELECT TOP 10 id, a + b AS total FROM t', ['id', 'total']],
    ['SELECT DISTINCT TOP (10) PERCENT WITH TIES id FROM t ORDER BY id', ['id']],
  ])('reads the names of %s', (query, names) => {
    expect(resultColumns(query, VENDOR)).toEqual(names);
  });

  it.each(['SELECT total = a + b FROM t', 'SELECT id, count(*) FROM t', 'SELECT * FROM t', 'EXEC due', 'SELECT TOP (@n) * FROM t'])('cannot tell for %s', (query) => {
    expect(resultColumns(query, VENDOR)).toBeNull();
  });
});
