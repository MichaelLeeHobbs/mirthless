import { DATABASE_VENDOR, type DatabaseVendor } from './database-vendor.js';
import { SELECTS, codeOnly } from './lock-clause.js';

const OWN_LOCK = /\bfor\s+(?:no\s+key\s+)?update\b/gi;
/** INTO also for SELECT ... INTO. As a column's name such a word is only a doubt. */
const WRITES = /\b(?:insert|update|delete|merge|into)\b/i;
/** Quoted text or a comment that codeOnly did not recognise. */
const UNREAD = /['"`]|\/\*|\*\//;
/** MySQL and MariaDB run what is in such a comment. */
const RUN_COMMENT = /\/\*M?!/i;
const NEXT_STATEMENT = /;\s*[^\s;]/;

/**
 * The whole word: a name can start with a digit on MySQL, and end in any character that is not ASCII. From its start
 * only, or a long text without a parenthesis takes time that grows with its square.
 */
const BEFORE_PARENTHESIS = /(\.\s*)?(?<![\w$\u0080-\uffff])([\w$\u0080-\uffff]+)\s*\(/g;
const words = (text: string): readonly string[] => text.split(/\s+/);
const EVERYWHERE: readonly string[] = [
  ...words('select from join on using where having and or not in exists any some all as with recursive lateral table values'),
  ...words('union intersect except distinct by over when then else like between limit offset numeric decimal varchar char time timestamp'),
  ...words('count sum avg min max row_number rank dense_rank lag lead first_value last_value coalesce nullif greatest least cast'),
  ...words('now extract date lower upper trim ltrim rtrim length char_length substring substr left right replace regexp_replace concat concat_ws lpad rpad'),
  ...words('position reverse format md5 ascii abs round ceil ceiling floor mod power sqrt sign'),
];
/** What may stand before a parenthesis in a query that only reads. Any other word may be a function that writes. */
const HARMLESS: Readonly<Record<DatabaseVendor, ReadonlySet<string>>> = {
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

function mayCallAWriter(code: string, vendor: DatabaseVendor): boolean {
  return [...code.matchAll(BEFORE_PARENTHESIS)].some(([, qualified, word = '']) => qualified !== undefined || !HARMLESS[vendor].has(word.toLowerCase()));
}

/** The first word of what is surely no query. Any other first word may be a query that codeOnly garbled. */
const NO_QUERY = /^[\s(]*(call|insert|update|delete|merge|replace|execute|show|fetch)\b/i;
/** What follows the last WITH query. A word before it is the name of one. */
const AFTER_WITH = /\)\s*(?:select|table|values|(insert|update|delete|merge)\b)/i;
/** These stand between a recursive WITH query and what follows it. */
const AFTER_RECURSION = /\b(?:search|cycle)\b/i;
const HAS_OWN_LOCK = /\bfor\s+(?:update|share)\b/i;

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

/** The word that makes a statement surely no query, such as CALL. Null for a query, and in doubt. */
function statementWord(query: string, vendor: DatabaseVendor): string | null {
  const code = codeOnly(query, vendor);
  if (UNREAD.test(code) || (vendor === DATABASE_VENDOR.MYSQL && RUN_COMMENT.test(query))) return null;
  if (!/^[\s(]*with\b/i.test(code)) return NO_QUERY.exec(code)?.[1]?.toUpperCase() ?? null;
  const outside = outsideParentheses(code);
  return AFTER_RECURSION.test(outside) ? null : AFTER_WITH.exec(outside)?.[1]?.toUpperCase() ?? null;
}

/**
 * The word of a statement on which every poll of a source that marks its rows surely fails (D-565), or null. Marking each
 * row adds a lock, unless the text has one. Marking all rows once reads through a cursor on PostgreSQL.
 */
export function refusedStatement(query: string, vendor: DatabaseVendor, marks: 'EACH_ROW' | 'ONCE'): string | null {
  const runs = marks === 'ONCE' ? vendor === DATABASE_VENDOR.MYSQL : HAS_OWN_LOCK.test(codeOnly(query, vendor));
  return runs ? null : statementWord(query, vendor);
}

/** Whether there is surely a second statement. */
export function hasSecondStatement(query: string, vendor: DatabaseVendor): boolean {
  const code = codeOnly(query, vendor);
  return NEXT_STATEMENT.test(code) && !UNREAD.test(code);
}

/**
 * Whether the text shows one query that marks no rows itself, so that rows it returns and nobody takes are still there
 * at the next poll (D-563). In doubt false. It cannot see a function that a view, an operator or a cast calls.
 */
export function readsOnly(query: string, vendor: DatabaseVendor): boolean {
  if (vendor === DATABASE_VENDOR.MYSQL && RUN_COMMENT.test(query)) return false;
  const code = codeOnly(query, vendor).replace(OWN_LOCK, ' ');
  return SELECTS.test(code) && ![NEXT_STATEMENT, WRITES, UNREAD].some((doubt) => doubt.test(code)) && !mayCallAWriter(code, vendor);
}
