// The replacements of Mirth's steps are Java's `String.replaceAll`, whose patterns and replacements
// are not quite JavaScript's.

import { regexError, type TextReplacement } from '@galvanigraph/core-models';

/**
 * Escapes that mean the same in both: digits and word characters, control characters, a code, a
 * group, and any character that is no letter or digit. `\b` is not one: before Java 19 it knows
 * the letters of every language, and `\w` does not.
 */
const SHARED_ESCAPE = /^\\(?:[dDwWtnrf]|x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|[1-9]|[^A-Za-z0-9])/;
const SHARED_GROUP = /^\((?:\?(?::|=|!|<=|<!)|(?!\?))/;

/** Java's `\s`, where JavaScript's has the no-break space and the other spaces of Unicode too. */
const JAVA_SPACES = ' \\t\\n\\x0B\\f\\r';

/** A piece of a Java pattern in both languages; `js` is null for what is Java's own. */
interface Piece {
  readonly java: string;
  readonly js: string | null;
}

function escapePiece(rest: string, inClass: boolean): Piece {
  if (rest.startsWith('\\s')) return { java: '\\s', js: inClass ? JAVA_SPACES : `[${JAVA_SPACES}]` };
  if (rest.startsWith('\\S') && !inClass) return { java: '\\S', js: `[^${JAVA_SPACES}]` };
  const escape = SHARED_ESCAPE.exec(rest)?.[0];
  return { java: escape ?? rest.slice(0, 2), js: escape ?? null };
}

function classPiece(rest: string): Piece {
  if (rest.startsWith('[') || rest.startsWith('&&')) return { java: rest.slice(0, 2), js: null };
  return { java: rest[0]!, js: rest[0]! };
}

function plainPiece(rest: string): Piece {
  // Java takes a bracket right after the opening one as a character of the class.
  if (/^\[\^?\]/.test(rest)) return { java: rest.slice(0, 3), js: null };
  if (rest.startsWith('(') && !SHARED_GROUP.test(rest)) return { java: rest.slice(0, 4), js: null };
  if (/^[*+?}]\+/.test(rest)) return { java: rest.slice(0, 2), js: null };
  const java = rest.startsWith('[^') ? '[^' : rest[0]!;
  return { java, js: java };
}

/** The pattern for JavaScript, or what of it is Java's own. */
function scriptPattern(java: string): { readonly pattern: string } | { readonly javaOnly: string } {
  let pattern = '';
  let inClass = false;
  let at = 0;
  while (at < java.length) {
    const rest = java.slice(at, at + 8);
    const piece = rest.startsWith('\\') ? escapePiece(rest, inClass) : inClass ? classPiece(rest) : plainPiece(rest);
    if (piece.js === null) return { javaOnly: piece.java };
    if (piece.java.startsWith('[')) inClass = true;
    if (piece.java === ']') inClass = false;
    pattern += piece.js;
    at += piece.java.length;
  }
  return { pattern };
}

/** Java's replacement text as JavaScript's, or null for a named or missing group. */
function replacementText(java: string, groups: number): string | null {
  let result = '';
  for (let at = 0; at < java.length; at += 1) {
    const char = java[at]!;
    if (char === '\\') {
      at += 1;
      if (at >= java.length) return null;
      result += java[at] === '$' ? '$$' : java[at]!;
    } else if (char === '$') {
      const group = /^[1-9]/.exec(java.slice(at + 1))?.[0];
      if (group === undefined || Number(group) > groups) return null;
      result += `$${group}`;
      at += 1;
    } else {
      result += char;
    }
  }
  return result;
}

/** The same pattern here, or what keeps it from being one: `the regular expression X, whose Y ...`. */
export function convertPattern(java: string): { readonly pattern: string } | string {
  const read = scriptPattern(java);
  if ('javaOnly' in read) return `the regular expression ${java}, whose ${read.javaOnly} means something else in Java`;
  return regexError(read.pattern) === null ? read : `the regular expression ${java}, which does not compile here`;
}

/** The same replacement here, or why there is none. */
export function convertReplacement(java: string, replacement: string): TextReplacement | string {
  const read = convertPattern(java);
  if (typeof read === 'string') return `replaces with ${read}`;
  const { pattern } = read;
  const groups = (new RegExp(`${pattern}|`).exec('')?.length ?? 1) - 1;
  const text = replacementText(replacement, groups);
  return text === null ? `replaces ${java} with ${replacement}, which has no equivalent here` : { pattern, replacement: text };
}
