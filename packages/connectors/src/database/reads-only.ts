import { DATABASE_VENDOR, type DatabaseVendor } from './database-vendor.js';
import { RUN_COMMENT, SELECTS, codeOnly, wordsOnly } from './lock-clause.js';
import { isOneSelect } from './sqlserver-locks.js';

const OWN_LOCK = /\bfor\s+(?:no\s+key\s+)?update\b/gi;
/** INTO also for SELECT ... INTO. As a column's name such a word is only a doubt. */
const WRITES = /\b(?:insert|update|delete|merge|into)\b/i;
/** Quoted text or a comment that codeOnly did not recognise. */
const UNREAD = /['"`]|\/\*|\*\//;
const NEXT_STATEMENT = /;\s*[^\s;]/;

/**
 * The whole word: a name can start with a digit on MySQL, and end in any character that is not ASCII. From its start
 * only, and with no space after it that a name can hold too (U+00A0), or a long text without a parenthesis takes time that
 * grows with its square.
 */
const BEFORE_PARENTHESIS = /(\.\s*)?(?<![\w$\u0080-\uffff])([\w$\u0080-\uffff]+)[\t-\r ]*\(/g;
const words = (text: string): readonly string[] => text.split(/\s+/);
const EVERYWHERE: readonly string[] = [
  ...words('select from join on using where having and or not in exists any some all as with recursive lateral table values'),
  ...words('union intersect except distinct by over when then else like between limit offset numeric decimal varchar char time timestamp'),
  ...words('count sum avg min max row_number rank dense_rank lag lead first_value last_value coalesce nullif greatest least cast'),
  ...words('now extract date lower upper trim ltrim rtrim length char_length substring substr left right replace regexp_replace concat concat_ws lpad rpad'),
  ...words('position reverse format md5 ascii abs round ceil ceiling floor mod power sqrt sign'),
];
/** What may stand before a parenthesis in a query that only reads. Any other word may be a function that writes. */
const HARMLESS: Readonly<Record<Exclude<DatabaseVendor, 'sqlserver'>, ReadonlySet<string>>> = {
  [DATABASE_VENDOR.POSTGRESQL]: new Set([
    ...EVERYWHERE,
    ...words('materialized filter group within sets rollup cube array row character float bit array_agg string_agg json_agg jsonb_agg bool_and bool_or'),
    ...words('unnest generate_series age date_part date_trunc to_char to_date to_timestamp to_number make_date initcap btrim strpos split_part chr'),
    ...words('encode decode trunc json_build_object jsonb_build_object row_to_json to_json to_jsonb'),
  ]),
  [DATABASE_VENDOR.MYSQL]: new Set([
    ...EVERYWHERE,
    ...words('index key against match row group_concat if ifnull isnull convert curdate curtime current_timestamp date_format date_add date_sub'),
    ...words('datediff timestampdiff timestampadd year month day hour minute second str_to_date unix_timestamp from_unixtime'),
    ...words('locate instr hex truncate json_object json_array json_extract json_unquote'),
  ]),
};

/**
 * A function of SQL Server cannot write, but for what runs on another server, and a sequence counts on. FOR XML and FOR
 * JSON make one value of all rows, which the limit of a poll would cut. A sign is what `codeOnly` did not recognise.
 */
const SQLSERVER_DOUBTS = /\bnext\s+value\s+for\b|\bopen(?:query|rowset|datasource)\b|\bfor\s+(?:xml|json|browse)\b|['"[\]]|\/\*|\*\//i;
const CAN_CHANGE = /\bnext\s+value\s+for\b|\bopen(?:query|rowset|datasource)\s*\(/i;

/** Whether a text for SQL Server starts as a query, and has nothing that changes something from inside one. */
export function isReadingSelect(query: string): boolean {
  const code = codeOnly(query, DATABASE_VENDOR.SQLSERVER);
  return /^[\s(]*(?:select|with)\b/i.test(code) && !CAN_CHANGE.test(code);
}

const MYSQL_QUERY = /^[\s(]*(?:select|with|table|values|show|describe|desc|explain)\b/i;
/** Looked for in quoted text and comments too: where those end depends on the server's sql_mode. */
const WRITES_A_FILE = /\b(?:outfile|dumpfile)\b/i;

/** Whether a text for MySQL starts as a query, and hides no other statement and no file to write. */
export function isMysqlQuery(sql: string): boolean {
  return MYSQL_QUERY.test(codeOnly(sql, DATABASE_VENDOR.MYSQL)) && !RUN_COMMENT.test(sql) && !WRITES_A_FILE.test(sql);
}

/** A SELECT that sets variables gives no rows. */
const QUERY_STATEMENT = /^[\s(]*(?:with|select(?!\s+(?:(?:all|distinct)\s+)?(?:top\s*(?:\([^()]*\)|\d+)\s*(?:percent\s+)?)?@[\w$#@]+\s*[-+*/%&|^]?=))\b/i;

function mayCallAWriter(code: string, vendor: keyof typeof HARMLESS, alsoHarmless?: ReadonlySet<string>): boolean {
  return [...code.matchAll(BEFORE_PARENTHESIS)].some(([, qualified, word = '']) =>
    qualified !== undefined || !(HARMLESS[vendor].has(word.toLowerCase()) || alsoHarmless?.has(word.toLowerCase())));
}

/** Before a list of columns. */
const COLUMN_LIST: Readonly<Record<keyof typeof HARMLESS, RegExp>> = {
  [DATABASE_VENDOR.MYSQL]: /\binto\s+[^\s(]+\s*\(/gi,
  [DATABASE_VENDOR.POSTGRESQL]: /\binto\s+[^\s(]+\s*\(|\bon\s+conflict\s*\(/gi,
};
/** They change something, but leave nothing in the session. MySQL has no NEXTVAL: one there is a stored function. */
const LEAVES_NOTHING: Readonly<Record<keyof typeof HARMLESS, ReadonlySet<string>>> = {
  [DATABASE_VENDOR.MYSQL]: new Set(['uuid']),
  [DATABASE_VENDOR.POSTGRESQL]: new Set(['set', 'nextval', 'gen_random_uuid']),
};
/** The pools' and the receiver's own statements around each row are among them. */
const SETS_NOTHING = /^\s*(?:select|with|insert|update|delete|replace|merge|savepoint|release|rollback|fetch|close)\b/i;
/** Outlives its statement: on MySQL a variable (@a), on PostgreSQL the table of a SELECT INTO TEMP. */
const OUTLIVES: Readonly<Record<keyof typeof HARMLESS, RegExp>> = { [DATABASE_VENDOR.MYSQL]: /@/, [DATABASE_VENDOR.POSTGRESQL]: /\b(?:pg_)?temp(?:orary)?\b/i };

/**
 * Whether a statement may leave something in its session: a setting, a lock, a temporary table. A function that is not
 * known may take a lock. In doubt true. What a trigger, a view or a column's default does is not seen.
 */
export function mayLeaveSomething(sql: string, vendor: keyof typeof HARMLESS): boolean {
  const code = codeOnly(sql, vendor);
  return !SETS_NOTHING.test(sql) || OUTLIVES[vendor].test(sql) || (vendor === DATABASE_VENDOR.MYSQL && RUN_COMMENT.test(sql))
    || NEXT_STATEMENT.test(code) || UNREAD.test(code) || mayCallAWriter(code.replace(COLUMN_LIST[vendor], ' '), vendor, LEAVES_NOTHING[vendor]);
}

/** The first word of what is surely no query. Any other first word may be a query that codeOnly garbled. */
const NO_QUERY = /^[\s(]*(call|insert|update|delete|merge|execute|show|fetch)\b/i;
/** What follows the last WITH query. A word before it is the name of one. */
const AFTER_WITH = /\)\s*(?:select|table|values|(insert|update|delete|merge)\b)/i;
/** These stand between a recursive WITH query and what follows it. */
const AFTER_RECURSION = /\b(?:search|cycle)\b/i;
const HAS_OWN_LOCK = /\b(?:for\s+(?:update|share)|lock\s+in\s+share\s+mode)\b/i;

/** `code` with what is in parentheses blank. */
function outsideParentheses(code: string): string {
  let depth = 0;
  return code.replace(/[^]/g, (char) => {
    if (char === ')') depth = Math.max(0, depth - 1);
    const kept = depth === 0 ? char : ' ';
    if (char === '(') depth += 1;
    return kept;
  });
}

/** PostgreSQL ends a comment that holds another one later than codeOnly does. */
const hasNestedComment = (query: string): boolean => query.split('/*').slice(1, -1).some((part) => !part.includes('*/'));

/** The first word of a statement that is no query, or what follows its WITH queries. */
function mainWord(code: string): string | undefined {
  if (!/^[\s(]*with\b/i.test(code)) return NO_QUERY.exec(code)?.[1];
  const outside = outsideParentheses(code);
  return AFTER_RECURSION.test(outside) ? undefined : AFTER_WITH.exec(outside)?.[1];
}

/** The word that makes a statement surely no query, such as CALL. Null for a query, and in doubt. */
function statementWord(query: string, code: string, vendor: DatabaseVendor): string | null {
  if (UNREAD.test(code) || hasNestedComment(query) || (vendor === DATABASE_VENDOR.MYSQL && RUN_COMMENT.test(query))) return null;
  const word = mainWord(code);
  // The lock is valid after INSERT ... SELECT, and on MySQL such a source gets the new row's id.
  if (word?.toLowerCase() === 'insert' && !/\breturning\b/i.test(code)) return null;
  return word?.toUpperCase() ?? null;
}

function whatWorks(word: string, vendor: DatabaseVendor): string {
  const select = 'write a SELECT whose rows the update statement marks';
  if (vendor === DATABASE_VENDOR.MYSQL) return `Use NEVER when the statement marks its rows and returns them, ONCE when it only returns them, or ${select}`;
  return word === 'CALL'
    ? `On PostgreSQL a procedure returns at most one row, of its OUT values: use NEVER and select from a function that marks its rows and returns them (SELECT * FROM due()), or ${select}`
    : `Use NEVER when the statement marks its rows and returns them, or ${select}`;
}

export interface Unpollable {
  readonly word: string;
  readonly whatWorks: string;
}

/**
 * A statement on which every poll of a source that marks its rows surely fails (D-565), or null. Marking each row adds
 * a lock, unless the text has one. Marking all rows once reads through a cursor on PostgreSQL.
 */
export function unpollable(query: string, vendor: DatabaseVendor, marks: 'EACH_ROW' | 'ONCE'): Unpollable | null {
  // SQL Server runs any statement in either mode: a lock is added to a SELECT only.
  if (vendor === DATABASE_VENDOR.SQLSERVER) return null;
  const code = codeOnly(query, vendor);
  if (marks === 'ONCE' ? vendor === DATABASE_VENDOR.MYSQL : HAS_OWN_LOCK.test(wordsOnly(query, vendor))) return null;
  const word = statementWord(query, code, vendor);
  return word === null ? null : { word, whatWorks: whatWorks(word, vendor) };
}

/** Whether there is surely a second statement; on SQL Server, where a poll can run several, a second one that returns rows. */
export function hasSecondStatement(query: string, vendor: DatabaseVendor): boolean {
  const code = codeOnly(query, vendor);
  if (vendor === DATABASE_VENDOR.SQLSERVER) return code.split(';').filter((statement) => QUERY_STATEMENT.test(statement) && !WRITES.test(statement)).length > 1;
  return NEXT_STATEMENT.test(code) && !UNREAD.test(code);
}

const COUNTS_ROWS = /^(?:insert|update|delete|merge)$/i;
/** On SQL Server a statement needs no semicolon before it. */
const STARTS_A_BATCH = /^\s*(?:begin|declare|if|set|while)\b/i;
const STARTS_ANOTHER = /\b(?:insert|update|delete|exec|execute|declare|if|while)\b/gi;

function isBatch(code: string): boolean {
  if (STARTS_A_BATCH.test(code)) return true;
  const verbs = [...outsideParentheses(code).matchAll(STARTS_ANOTHER)].length;
  // A MERGE updates, deletes and inserts in one statement.
  return !/^merge$/i.test(mainWord(code) ?? '') && verbs > 1;
}

/**
 * What it says when a statement wrote 0 rows: that it found none (COUNTS), nothing, since it may be a procedure
 * (UNCOUNTED), or not which of its statements did not (SEVERAL).
 */
export function rowCountOf(statement: string, vendor: DatabaseVendor): 'COUNTS' | 'UNCOUNTED' | 'SEVERAL' {
  // A row's column can have the name of a statement.
  const code = codeOnly(statement, vendor).replace(/\$\{[^}]*\}/g, '0');
  if (NEXT_STATEMENT.test(code) || (vendor === DATABASE_VENDOR.SQLSERVER && isBatch(code))) return 'SEVERAL';
  return COUNTS_ROWS.test(mainWord(code) ?? '') ? 'COUNTS' : 'UNCOUNTED';
}

/**
 * Whether the text shows one query that marks no rows itself, so that rows it returns and nobody takes are still there
 * at the next poll (D-563). In doubt false. It cannot see a function that a view, an operator or a cast calls.
 */
export function readsOnly(query: string, vendor: DatabaseVendor): boolean {
  if (vendor === DATABASE_VENDOR.SQLSERVER) {
    const text = codeOnly(query, vendor);
    return isOneSelect(text) && !SQLSERVER_DOUBTS.test(text);
  }
  if (vendor === DATABASE_VENDOR.MYSQL && RUN_COMMENT.test(query)) return false;
  const code = codeOnly(query, vendor).replace(OWN_LOCK, ' ');
  return SELECTS.test(code) && ![NEXT_STATEMENT, WRITES, UNREAD].some((doubt) => doubt.test(code)) && !mayCallAWriter(code, vendor);
}
