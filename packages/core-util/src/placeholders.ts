// Every `${name}` template uses these (D-275). A caller's look-up checks its
// built-in names before its variables.

const PLACEHOLDER = /\$\{([^}]*)\}/g;

/**
 * Where the last placeholder can end. PLACEHOLDER runs only on the text before
 * it: past it, each `${` would search to the end of the text for a `}` that is
 * not there, which takes the square of the length.
 */
function closedEnd(text: string): number {
  return text.lastIndexOf('}') + 1;
}

export type PlaceholderLookup = (name: string) => unknown;

/** NaN and Infinity by name, where JSON would write a misleading "null". */
export function placeholderText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'bigint') return String(value);
  return String(JSON.stringify(value));
}

/** A look-up over several sources moves on to the next source when this is false. */
export function hasPlaceholderText(value: unknown): boolean {
  return value !== undefined && value !== null && typeof value !== 'function' && typeof value !== 'symbol';
}

/**
 * A name with no writable value, or an empty name, is left as written, so the
 * mistake shows in what is sent. One pass: a value put in is never scanned for
 * further placeholders.
 */
export function fillPlaceholders(text: string, lookup: PlaceholderLookup): string {
  if (!text.includes('${')) return text;
  const end = closedEnd(text);
  const filled = text.slice(0, end).replace(PLACEHOLDER, (whole, raw: string) => {
    const name = raw.trim();
    if (name === '') return whole;
    const value = lookup(name);
    return hasPlaceholderText(value) ? placeholderText(value) : whole;
  });
  return filled + text.slice(end);
}

/**
 * A look-up over a record's own keys, so `${toString}` does not find the
 * prototype's method.
 */
export function recordLookup(record: Readonly<Record<string, unknown>>): PlaceholderLookup {
  return (name) => (Object.hasOwn(record, name) ? record[name] : undefined);
}

export function placeholderNames(text: string): readonly string[] {
  return [...new Set(Array.from(text.slice(0, closedEnd(text)).matchAll(PLACEHOLDER), (m) => (m[1] ?? '').trim()))];
}
