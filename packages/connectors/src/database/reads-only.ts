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

/** From the start of a word only, or a long text without a parenthesis takes time that grows with its square. */
const BEFORE_PARENTHESIS = /(\.\s*)?(?<![\p{L}\p{N}_$])([\p{L}_][\p{L}\p{N}_$]*)\s*\(/gu;
const words = (text: string): readonly string[] => text.split(/\s+/);
/** What may stand before a parenthesis in a query that only reads. Any other word may be a function that writes. */
const HARMLESS: ReadonlySet<string> = new Set([
  ...words('select from join on using where having and or not in exists any some all as with recursive materialized lateral table values'),
  ...words('union intersect except distinct by over filter group within sets rollup cube case when then else is like between limit offset'),
  ...words('array row index key against match numeric decimal varchar char character float bit time timestamp'),
  ...words('count sum avg min max array_agg string_agg json_agg jsonb_agg group_concat bool_and bool_or row_number rank dense_rank lag lead first_value last_value'),
  ...words('coalesce nullif greatest least ifnull if isnull cast convert unnest generate_series'),
  ...words('now curdate curtime current_timestamp age extract date date_part date_trunc date_format date_add date_sub datediff timestampdiff timestampadd'),
  ...words('year month day hour minute second to_char to_date to_timestamp to_number str_to_date unix_timestamp from_unixtime make_date'),
  ...words('lower upper initcap trim ltrim rtrim btrim length char_length substring substr left right replace regexp_replace concat concat_ws lpad rpad'),
  ...words('position strpos locate instr split_part reverse format md5 chr ascii hex encode decode'),
  ...words('abs round ceil ceiling floor trunc truncate mod power sqrt sign'),
  ...words('json_build_object jsonb_build_object json_object json_array json_extract json_unquote row_to_json to_json to_jsonb'),
]);

function mayCallAWriter(code: string): boolean {
  return [...code.matchAll(BEFORE_PARENTHESIS)].some(([, qualified, word = '']) => qualified !== undefined || !HARMLESS.has(word.toLowerCase()));
}

/** Whether there is surely a second statement. */
export function hasSecondStatement(query: string, vendor: DatabaseVendor): boolean {
  const code = codeOnly(query, vendor);
  return NEXT_STATEMENT.test(code) && !UNREAD.test(code);
}

/**
 * Whether the text shows one query that marks no rows itself, so that rows it returns and nobody takes are still there
 * at the next poll (D-563). In doubt false. It cannot see a function that a view calls.
 */
export function readsOnly(query: string, vendor: DatabaseVendor): boolean {
  if (vendor === DATABASE_VENDOR.MYSQL && RUN_COMMENT.test(query)) return false;
  const code = codeOnly(query, vendor).replace(OWN_LOCK, ' ');
  return SELECTS.test(code) && ![NEXT_STATEMENT, WRITES, UNREAD].some((doubt) => doubt.test(code)) && !mayCallAWriter(code);
}
