/** The first character of a text as Unicode writes it, such as `U+2019`. */
export function codePointName(text: string): string {
  return `U+${(text.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}`;
}

/**
 * The first half of a surrogate pair that stands alone in a text, by its name, or null. A script leaves
 * one when it cuts text in the middle of an emoji. UTF-8 has none: Node and the database drivers write
 * U+FFFD in its place, without an error.
 */
export function loneSurrogate(text: string): string | null {
  const found = /\p{Surrogate}/u.exec(text);
  return found === null ? null : codePointName(found[0]);
}

/** What an error says of a text that holds one. */
export function halfCharacter(name: string): string {
  return `half of a character (${name}), which a script leaves when it cuts text in the middle of an emoji`;
}
