import { DATABASE_VENDOR, type DatabaseVendor } from './database-vendor.js';
import { SELECTS, codeOnly } from './lock-clause.js';

const OWN_LOCK = /\bfor\s+(?:no\s+key\s+)?update\b/gi;
/** INTO also for SELECT ... INTO. As a column's name such a word is only a doubt. */
const WRITES = /\b(?:insert|update|delete|merge|into)\b/i;
/** PostgreSQL runs a function in FROM to its end before it gives the first row. */
const READS_A_FUNCTION = /\b(?:from|join|lateral)\s+(?!lateral\b)[^\s(),;.]+(?:\s*\.\s*[^\s(),;.]+)*\s*\(/i;
/** Quoted text or a comment that codeOnly did not recognise. */
const UNREAD = /['"`]|\/\*|\*\//;
/** MySQL and MariaDB run what is in such a comment. */
const RUN_COMMENT = /\/\*M?!/i;

/**
 * Whether the text shows one query that marks no rows itself, so that rows it returns and nobody takes are still there
 * at the next poll (D-563). In doubt false. A function in its column list may write, and nothing here says so.
 */
export function readsOnly(query: string, vendor: DatabaseVendor): boolean {
  if (vendor === DATABASE_VENDOR.MYSQL && RUN_COMMENT.test(query)) return false;
  const code = codeOnly(query, vendor).replace(OWN_LOCK, ' ');
  const oneStatement = !/;\s*[^\s;]/.test(code);
  return SELECTS.test(code) && oneStatement && ![WRITES, READS_A_FUNCTION, UNREAD].some((doubt) => doubt.test(code));
}
