import { DATABASE_VENDOR, type DatabaseVendor } from './database-vendor.js';
import { codeOnly } from './lock-clause.js';

const SELECT_LIST = /^\s*select\b(?:\s+(?:distinct|all)\b)?/i;
/** What SQL Server has there. */
const TOP = /^\s*top\s*(?:\d+|\([^()]*\))(?:\s*percent\b)?(?:\s*with\s+ties\b)?/i;
/** What the select list is cut at. `IS DISTINCT FROM` is a comparison. */
const CUTS = /[(),]|(?<!\bdistinct\s+)\bfrom\b/gi;
/** The only shapes whose last word is the column's name: `[t.]name`, `[t.]column alias`, `f(...) alias` and `... AS alias`. */
const LAST_WORD_NAMES = [
  /^(?:[\p{L}_][\p{L}\p{N}_$]*\s*\.\s*)*(?:[\p{L}_][\p{L}\p{N}_$]*\s+)?([\p{L}_][\p{L}\p{N}_$]*)$/u,
  /\)\s*([\p{L}_][\p{L}\p{N}_$]*)$/u,
  /[\s)]as\s+([\p{L}_][\p{L}\p{N}_$]*)$/iu,
];
/** Words that make such a shape an expression, or that are a value. */
const NOT_A_NAME = /^(?:not|binary)\s|(?:^|[\s)])(?:end|isnull|notnull|null|true|false)$/i;
const QUOTED = /^(?:"[^"]+"|`[^`]+`|\[[^\]]+\])$/;

/** `code` is `sql` with its quoted text and comments masked, at the same places. */
function columnName(sql: string, code: string): string | null {
  const item = code.trim();
  if (NOT_A_NAME.test(item)) return null;
  const masked = LAST_WORD_NAMES.map((shape) => shape.exec(item)?.[1]).find((word) => word !== undefined);
  if (masked === undefined) return null;
  const end = code.trimEnd().length;
  const name = sql.slice(end - masked.length, end);
  if (QUOTED.test(name)) return name.slice(1, -1).toLowerCase();
  return name === masked ? name.toLowerCase() : null;
}

/**
 * The names of the columns a query returns, in lower case. Null when its text does not tell all of them, as with
 * a `*`, a `WITH` query or a value without an alias. For a hint to whoever wrote the query, not for running it.
 */
export function resultColumns(query: string, vendor: DatabaseVendor): readonly string[] | null {
  const code = codeOnly(query, vendor).replace(/;\s*$/, ' ');
  const select = SELECT_LIST.exec(code)?.[0].length;
  if (select === undefined) return null;
  const start = select + (vendor === DATABASE_VENDOR.SQLSERVER ? TOP.exec(code.slice(select))?.[0].length ?? 0 : 0);
  const names: (string | null)[] = [];
  let from = start;
  let end = code.length;
  let depth = 0;
  for (const cut of code.slice(start).matchAll(CUTS)) {
    const at = start + cut.index;
    if (cut[0] === '(') depth += 1;
    else if (cut[0] === ')') depth -= 1;
    else if (depth === 0) {
      if (cut[0] !== ',') { end = at; break; }
      names.push(columnName(query.slice(from, at), code.slice(from, at)));
      from = at + 1;
    }
  }
  names.push(columnName(query.slice(from, end), code.slice(from, end)));
  const known = names.filter((name) => name !== null);
  return known.length === names.length ? known : null;
}
