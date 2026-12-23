import { isPlainObject } from '@galvanigraph/core-util';
import { byText } from './by-text.js';

/** After each line end of any kind, but for the one at the end of the text. */
const AFTER_LINE_END = /(?<=\r\n|\n|\r(?!\n))(?!$)/;

/** The only key of an object that an import would take for a text of several lines, or for one that has this mark already. */
const LIKE_LINES = /^=*lines$/;

function withKeys(value: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  const [only, ...others] = Object.keys(value);
  if (only !== undefined && others.length === 0 && LIKE_LINES.test(only)) return { [`=${only}`]: value[only] };
  return Object.fromEntries(byText(Object.entries(value), ([key]) => key));
}

/** `JSON.stringify` goes on into what this returns, and each line is a text of one line then. */
function written(_key: string, value: unknown): unknown {
  if (typeof value === 'string') {
    const lines = value.split(AFTER_LINE_END);
    return lines.length > 1 ? { lines } : value;
  }
  return isPlainObject(value) ? withKeys(value) : value;
}

/**
 * Equal values give equal text, whatever order their keys were set in. A text of several lines is
 * `{ "lines": [...] }`, each with its own line end, so that a change of one shows as one. An object
 * with only a key `lines` of its own is `{ "=lines": ... }` (D-622).
 */
export function stableJson(value: unknown): string {
  return `${JSON.stringify(value, written, 2)}\n`;
}
