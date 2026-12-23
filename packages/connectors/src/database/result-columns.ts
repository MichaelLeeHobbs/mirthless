import type { DatabaseVendor } from './database-vendor.js';
import { codeOnly } from './lock-clause.js';

const SELECT_LIST = /^\s*select\b(?:\s+(?:distinct|all)\b)?/i;
/** What the select list is cut at. `IS DISTINCT FROM` is a comparison. */
const CUTS = /[(),]|(?<!\bdistinct\s+)\bfrom\b/gi;
const PLAIN_NAME = /(?<![\p{L}\p{N}_$])[\p{L}_][\p{L}\p{N}_$]*$/u;
/** PostgreSQL names the column of a cast after what is cast, not after the type. */
const CAST = /::\s*[\p{L}\p{N}_$]+(?:\s+(?!as\b)[\p{L}\p{N}_$]+)*$/iu;

/** `code` is `sql` with its quoted text and comments masked, at the same places. */
function columnName(sql: string, code: string): string | null {
  const end = code.trimEnd().length;
  const quote = sql[end - 1];
  if (quote === '"' || quote === '`') return sql.slice(sql.lastIndexOf(quote, end - 2) + 1, end - 1).toLowerCase();
  if (quote === "'" || CAST.test(code.slice(0, end))) return null;
  return PLAIN_NAME.exec(code.slice(0, end))?.[0].toLowerCase() ?? null;
}

/**
 * The names of the columns a query returns, in lower case. Null when its text does not tell all of them, as with
 * a `*`, a `WITH` query or a value without an alias. For a hint to whoever wrote the query, not for running it.
 */
export function resultColumns(query: string, vendor: DatabaseVendor): readonly string[] | null {
  const code = codeOnly(query, vendor).replace(/;\s*$/, ' ');
  const start = SELECT_LIST.exec(code)?.[0].length;
  if (start === undefined) return null;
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
