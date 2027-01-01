import { DATABASE_VENDOR, type DatabaseVendor } from './database-vendor.js';
import { readsPast, unheldReason, withClaims, withoutHints } from './sqlserver-locks.js';

/** What a comment or a quoted text starts with. MySQL escapes with a backslash, PostgreSQL only in E'' strings. */
const OPENERS: Readonly<Record<DatabaseVendor, RegExp>> = {
  [DATABASE_VENDOR.POSTGRESQL]: /--|\/\*|\b[eE]'|['"]|\$\w*\$/g,
  [DATABASE_VENDOR.MYSQL]: /--(?=\s|$)|#|\/\*|['"`]/g,
  [DATABASE_VENDOR.SQLSERVER]: /--|\/\*|['"[]/g,
};
/**
 * What stands before the parenthesis of a query whose rows are the outer query's: a CTE, a derived table, a query in
 * parentheses. `> ALL (` and `IS DISTINCT FROM (` open a condition's subquery, so ALL counts only after a set operator.
 */
const OPENS_A_SOURCE = /(?:^|\(|\b(?:join|lateral|as|materialized|union|intersect|except)|\b(?:union|intersect|except)\s+all|(?<!\bdistinct\s+)\bfrom)$/i;
export const SELECTS = /^[\s(]*(?:select|with|table|values)\b/i;

/** MySQL and MariaDB run what is in such a comment. */
export const RUN_COMMENT = /\/\*M?!/i;
/** One with a lock alone is not kept, since the lock that a poll adds would be a second one, which MySQL refuses. */
const RUNS_MORE_THAN_A_LOCK = /^\/\*M?!\d*(?!\d|\s*(?:for|lock)\b)/i;
/** One with the end of the lock before it, such as SKIP LOCKED. It is read as code: the lock skips or waits by it. */
const ENDS_A_LOCK = /^(\/\*M?!\d*)(\s*(?:of\s[\w$\u0080-\uffff.,\s]*|nowait\s*|skip\s+locked\s*|wait\s+[\w.]+\s*))\*\/$/i;

/** Where a quoted text ends. One that is never closed ends in its last doubled quote, and without one it has no end. */
function quoteEnd(sql: string, from: number, quote: string, escapes: boolean): number | null {
  let doubled: number | null = null;
  for (let i = from; i < sql.length; i += 1) {
    if (escapes && sql[i] === '\\') i += 1;
    else if (sql[i] === quote) {
      if (sql[i + 1] !== quote) return i + 1;
      i += 1;
      doubled = i;
    }
  }
  return doubled;
}

/** On SQL Server a comment can hold others. */
function nestedCommentEnd(sql: string, from: number): number | null {
  const marks = /\/\*|\*\//g;
  marks.lastIndex = from;
  let depth = 1;
  for (let mark = marks.exec(sql); mark !== null; mark = marks.exec(sql)) {
    depth += mark[0] === '/*' ? 1 : -1;
    if (depth === 0) return marks.lastIndex;
  }
  return null;
}

/** The last place of each `$tag$`, so that one without an end is not looked for in the rest of the text. */
function lastDollarQuotes(sql: string): ReadonlyMap<string, number> {
  return new Map(Array.from(sql.matchAll(/\$(?=(\w*\$))/g), (m) => [`$${m[1] ?? ''}`, m.index]));
}

/** Where the comment or quoted text that starts at `at` ends, or null when nothing ends it. */
function endOf(sql: string, at: number, opener: string, vendor: DatabaseVendor, dollars: ReadonlyMap<string, number>): number | null {
  const from = at + opener.length;
  if (opener === '--' || opener === '#') {
    const line = sql.indexOf('\n', from);
    return line === -1 ? sql.length : line;
  }
  if (opener === '/*') {
    if (vendor === DATABASE_VENDOR.SQLSERVER) return nestedCommentEnd(sql, from);
    const close = sql.indexOf('*/', from);
    return close === -1 ? null : close + 2;
  }
  if (opener.startsWith('$')) return (dollars.get(opener) ?? -1) < from ? null : sql.indexOf(opener, from) + opener.length;
  const quote = opener === '[' ? ']' : opener.slice(-1);
  return quoteEnd(sql, from, quote, opener.length > 1 || (vendor === DATABASE_VENDOR.MYSQL && quote !== '`'));
}

/** A comment, of the same length: blank, but for the end of a lock in one that MySQL runs. */
function maskedComment(comment: string, vendor: DatabaseVendor, runComment: ' ' | '"'): string {
  if (vendor !== DATABASE_VENDOR.MYSQL || !RUNS_MORE_THAN_A_LOCK.test(comment)) return ' '.repeat(comment.length);
  const [, opener, lockEnd] = (runComment === ' ' ? ENDS_A_LOCK.exec(comment) : null) ?? [];
  return opener === undefined || lockEnd === undefined ? runComment.repeat(comment.length) : `${' '.repeat(opener.length)}${lockEnd}  `;
}

/**
 * The query, of the same length, with comments blank and quoted text as `quoted`. What has no end stays as it is, and
 * then nothing after it that starts the same way has one: looking again from each takes the square of the length.
 */
function masked(sql: string, vendor: DatabaseVendor, quoted: 'x' | '"', runComment: ' ' | '"' = ' '): string {
  const openers = new RegExp(OPENERS[vendor]);
  const dollars = lastDollarQuotes(vendor === DATABASE_VENDOR.POSTGRESQL ? sql : '');
  const endless = new Set<string>();
  let code = '';
  let copied = 0;
  for (let found = openers.exec(sql); found !== null; found = openers.exec(sql)) {
    const [opener] = found;
    const end = endless.has(opener) ? null : endOf(sql, found.index, opener, vendor, dollars);
    if (end === null) endless.add(opener);
    else {
      code += sql.slice(copied, found.index);
      code += /^(?:--|#|\/\*)/.test(opener) ? maskedComment(sql.slice(found.index, end), vendor, runComment) : quoted.repeat(end - found.index);
      copied = end;
    }
    openers.lastIndex = end ?? found.index + 1;
  }
  return code + sql.slice(copied);
}

/** The query, of the same length, with comments blank and quoted text as `x`. */
export function codeOnly(sql: string, vendor: DatabaseVendor): string {
  return masked(sql, vendor, 'x');
}

/** The same with quoted text as a sign, so that a word that touches a quote is still a word: `'x'FOR UPDATE`. */
export const wordsOnly = (sql: string, vendor: DatabaseVendor): string => masked(sql, vendor, '"');

/** Without what can stand after a query: space, semicolons, and comments, but for one that the database runs (D-569). */
function codeLength(sql: string, vendor: DatabaseVendor): number {
  const code = masked(sql, vendor, '"', '"');
  let end = code.length;
  while (end > 0 && /[\s;]/.test(code[end - 1] ?? '')) end -= 1;
  return end;
}

interface Parenthesis {
  readonly open: number;
  readonly parent: Parenthesis | null;
  /** The two words or signs before it. */
  readonly before: string;
  readonly opensASource: boolean;
  /** Whether its rows are the whole query's: it opens a source, and so does each one around it. */
  readonly ofTheQuery: boolean;
  holdsAQuery: boolean;
}

interface Lock {
  readonly index: number;
  readonly text: string;
  /** The innermost parenthesis around it. */
  readonly within: Parenthesis | null;
}

/** A lock, a word, a quoted text or a sign. */
const TOKEN = /\bfor\s+(?:(?:no\s+key\s+)?update|share)\b|\block\s+in\s+share\s+mode\b|[\w$]+|"+|[^\s\w$]/gi;
const LOCK = /^(?:for|lock)\s/i;
const STARTS_A_QUERY = /^(?:select|with|table|values)$/i;

function parenthesis(open: number, parent: Parenthesis | null, before: string): Parenthesis {
  const opensASource = OPENS_A_SOURCE.test(before);
  return { open, parent, before, opensASource, ofTheQuery: opensASource && (parent?.ofTheQuery ?? true), holdsAQuery: false };
}

/** The parentheses and the locks of a masked query. One pass: a walk back from each lock takes the cube of the length (#805). */
function structureOf(code: string): { readonly parentheses: readonly Parenthesis[]; readonly locks: readonly Lock[] } {
  const parentheses: Parenthesis[] = [];
  const locks: Lock[] = [];
  const around: Parenthesis[] = [];
  let justOpened: Parenthesis[] = [];
  let before: readonly [string, string] = ['', ''];
  for (const { 0: text, index } of code.matchAll(TOKEN)) {
    const within = around.at(-1) ?? null;
    if (text === '(') {
      const opened = parenthesis(index, within, before.join(' ').trim());
      for (const list of [parentheses, around, justOpened]) list.push(opened);
    } else {
      if (STARTS_A_QUERY.test(text)) for (const opened of justOpened) opened.holdsAQuery = true;
      justOpened = [];
      if (text === ')') around.pop();
      if (LOCK.test(text)) locks.push({ index, text, within });
    }
    before = [before[1], text];
  }
  return { parentheses, locks };
}

/**
 * The SELECT as a poll sends it, so that two sources cannot take one row. A query with a
 * FOR UPDATE of its own is left as it is. FOR SHARE, or LOCK IN SHARE MODE, lets both read the row, so it becomes
 * FOR UPDATE, with the tables and the waiting it asks for, unless it is in a subquery of a
 * condition or a column, whose rows are not the query's.
 *
 * The added lock holds the rows of the tables the query itself reads. PostgreSQL rejects it on
 * GROUP BY, DISTINCT or an aggregate, and the failure is logged rather than reopening double
 * processing. Rows of a WITH query, and on MySQL of a derived table, are not held by it and
 * nothing says so: such a query needs its own FOR UPDATE in there.
 */
export function appendLockClause(selectQuery: string, vendor: DatabaseVendor = DATABASE_VENDOR.POSTGRESQL): string {
  const trimmed = selectQuery.trim();
  const code = wordsOnly(trimmed, vendor);
  if (vendor === DATABASE_VENDOR.SQLSERVER) return withClaims(trimmed, code);
  // A comment at the end would hide a clause put after it.
  const sql = trimmed.slice(0, codeLength(trimmed, vendor));
  if (/\bfor\s+update\b/i.test(code)) return sql;

  const selects = SELECTS.test(code);
  const start = code.search(/[^\s(]|$/);
  let claims = false;
  let locked = '';
  let copied = 0;
  for (const { index, text, within } of structureOf(code).locks) {
    if (!/\bshare\b/i.test(text) || (selects && within?.ofTheQuery === false)) continue;
    claims ||= !selects || within === null || within.open < start;
    locked += `${sql.slice(copied, index)}FOR UPDATE`;
    copied = index + text.length;
  }
  locked += sql.slice(copied);
  return claims ? locked : `${locked} FOR UPDATE SKIP LOCKED`;
}

/** A name after OF is a run of quotes or of letters, never both: the next word may touch the quote. */
const LOCK_CLAUSE = /\b(?:for\s+(?:no\s+key\s+update|key\s+share|update|share)|lock\s+in\s+share\s+mode)\b(?:\s+of\b\s*(?:"+|[\w$\u0080-\uffff]+)(?:\s*[.,]\s*(?:"+|[\w$\u0080-\uffff]+))*)?(?:\s*\b(?:nowait\b|skip\s+locked\b|wait\s+[\w.]+))?/gi;

/** Whether the query leaves out the rows that another transaction holds. */
export function skipsLockedRows(query: string, vendor: DatabaseVendor): boolean {
  const code = wordsOnly(query, vendor);
  return vendor === DATABASE_VENDOR.SQLSERVER ? readsPast(code) : /\bskip\s+locked\b/i.test(code);
}

/** The query without its locks: also the rows that another transaction holds, and a read-only transaction takes it. */
export function withoutLocks(lockingQuery: string, vendor: DatabaseVendor): string {
  const code = wordsOnly(lockingQuery, vendor);
  if (vendor === DATABASE_VENDOR.SQLSERVER) return withoutHints(lockingQuery, code);
  let all = '';
  let copied = 0;
  for (const found of code.matchAll(LOCK_CLAUSE)) {
    all += lockingQuery.slice(copied, found.index);
    // The lock can end in a comment that MySQL runs.
    const close = /\s*\*\//y;
    close.lastIndex = found.index + found[0].length;
    copied = close.test(lockingQuery) ? close.lastIndex : found.index + found[0].length;
  }
  return all + lockingQuery.slice(copied);
}

/** The parentheses whose own rows one of the locks holds, with null for the whole query. */
function heldBy(locks: readonly Lock[]): ReadonlySet<Parenthesis | null> {
  const held = new Set<Parenthesis | null>();
  for (const { within } of locks) {
    let scope = within;
    while (scope !== null && !held.has(scope)) {
      held.add(scope);
      scope = scope.opensASource ? scope.parent : null;
    }
    if (within === null || within.ofTheQuery) held.add(null);
  }
  return held;
}

/** Only locks that two sources cannot both hold: FOR SHARE has become FOR UPDATE where it claims, and KEY SHARE never claims. */
const CLAIMS = /update$/i;
const CLAIMS_OF = /\bfor\s+(?:no\s+key\s+)?update\s+of\b/i;
/** The body of a WITH query: what follows its AS, or AS [NOT] MATERIALIZED. */
const OPENS_A_WITH_QUERY = /\b(?:as|materialized)$/i;
/** On MySQL, a query that may be in FROM or JOIN, which a lock outside it does not reach. After a comma it may be a column. */
const OPENS_A_DERIVED_TABLE = /(?:\b(?:from|join|straight_join|lateral)|[,(])$/i;
const COMBINES = /\b(?:union|intersect|except)\b/i;

/**
 * Why the lock a poll sends may hold none of the rows its query returns, so that two sources can take
 * one row (#445); null when it holds them. Read from the text alone, it errs towards a reason: a query
 * whose WITH query only filters a table the main query reads is named, and a view or a function in
 * FROM is not seen.
 */
export function unheldRowsReason(selectQuery: string, vendor: DatabaseVendor = DATABASE_VENDOR.POSTGRESQL): string | null {
  const claiming = appendLockClause(selectQuery, vendor);
  const code = wordsOnly(claiming, vendor);
  if (vendor === DATABASE_VENDOR.SQLSERVER) return unheldReason(claiming, code);
  if (!SELECTS.test(code)) return null;
  const { parentheses, locks } = structureOf(code);
  const held = heldBy(locks.filter((lock) => CLAIMS.test(lock.text)));
  const unheld = parentheses.filter((p) => p.holdsAQuery && !held.has(p));

  if (!held.has(null)) return 'its only lock is in a subquery of a condition or a column, or is one that other sources can hold too';
  if (unheld.some((p) => OPENS_A_WITH_QUERY.test(p.before))) {
    return 'it reads through a WITH query, and a lock outside that query does not hold its rows';
  }
  if (vendor === DATABASE_VENDOR.MYSQL && unheld.some((p) => OPENS_A_DERIVED_TABLE.test(p.before))) {
    return 'it has a subquery after FROM, JOIN or a comma with no lock of its own, and on MySQL a lock outside a subquery in FROM does not hold its rows';
  }
  if (COMBINES.test(code)) return 'it combines queries with UNION, INTERSECT or EXCEPT, and a lock holds the rows of one of them at most';
  if (CLAIMS_OF.test(code)) return 'its lock names tables with OF, and holds only the rows of those tables';
  return null;
}
