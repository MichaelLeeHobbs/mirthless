// The replacements of Mirth's steps are Java's `String.replaceAll`, whose patterns and replacements
// are not quite JavaScript's.

import { regexError, type TextReplacement } from '@galvanigraph/core-models';

/** Escapes that mean the same in both: classes, a boundary, control characters, a code, a group, and any character that is no letter or digit. */
const SHARED_ESCAPE = /^\\(?:[dDwWsSbBtnrf]|x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|[1-9]|[^A-Za-z0-9])/;
const SHARED_GROUP = /^\((?:\?(?::|=|!|<=|<!)|(?!\?))/;

/** What of a Java pattern JavaScript reads otherwise or not at all; null when it is the same in both. */
function javaOnly(pattern: string): string | null {
  let inClass = false;
  let at = 0;
  while (at < pattern.length) {
    const rest = pattern.slice(at, at + 8);
    let length = 1;
    if (rest.startsWith('\\')) {
      const escape = SHARED_ESCAPE.exec(rest)?.[0];
      if (escape === undefined) return rest.slice(0, 2);
      length = escape.length;
    } else if (inClass) {
      if (rest.startsWith('[') || rest.startsWith('&&')) return rest.slice(0, 2);
      if (rest.startsWith(']')) inClass = false;
    } else if (rest.startsWith('[')) {
      // Java takes a bracket right after the opening one as a character of the class.
      if (/^\[\^?\]/.test(rest)) return rest.slice(0, 3);
      inClass = true;
      length = rest.startsWith('[^') ? 2 : 1;
    } else if (rest.startsWith('(') && !SHARED_GROUP.test(rest)) {
      return rest.slice(0, 4);
    } else if (/^[*+?}]\+/.test(rest)) {
      return rest.slice(0, 2);
    }
    at += length;
  }
  return null;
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

/** The same replacement here, or why there is none. */
export function convertReplacement(pattern: string, replacement: string): TextReplacement | string {
  const only = javaOnly(pattern);
  if (only !== null) return `replaces with the regular expression ${pattern}, whose ${only} is Java's own`;
  if (regexError(pattern) !== null) return `replaces with the regular expression ${pattern}, which does not compile here`;
  const groups = (new RegExp(`${pattern}|`).exec('')?.length ?? 1) - 1;
  const text = replacementText(replacement, groups);
  return text === null ? `replaces ${pattern} with ${replacement}, which has no equivalent here` : { pattern, replacement: text };
}
