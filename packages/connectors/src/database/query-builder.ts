// Values are never interpolated into SQL; they are always passed as parameters.

import { replacePlaceholders } from '@galvanigraph/core-util';

export interface PreparedQuery {
  readonly sql: string;
  readonly params: readonly unknown[];
}

/**
 * `numbered`: `$1, $2, ...`, a name used twice reuses its number (PostgreSQL).
 * `question`: `?` per use, so a name used twice is passed twice (MySQL).
 */
export type PlaceholderStyle = 'numbered' | 'question';

/**
 * Names are D-275's: what stands between the braces, trimmed, and only the context's own keys.
 * Throws what `missing` makes for one the context lacks, which a NULL would hide (D-485).
 */
export function prepare(
  template: string,
  context: Readonly<Record<string, unknown>>,
  missing: (name: string) => Error,
  style: PlaceholderStyle = 'numbered',
): PreparedQuery {
  const params: unknown[] = [];
  const numbers = new Map<string, number>();

  const sql = replacePlaceholders(template, (name) => {
    if (!Object.hasOwn(context, name)) throw missing(name);
    const number = style === 'numbered' ? numbers.get(name) : undefined;
    if (number !== undefined) return `$${String(number)}`;
    params.push(context[name]);
    numbers.set(name, params.length);
    return style === 'numbered' ? `$${String(params.length)}` : '?';
  });

  return { sql, params };
}
