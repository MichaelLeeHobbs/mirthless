// Which bodies are kept as base64 and not read as text, by their media type (D-585).

/** RFC 6838 allows 127 characters on each side of the slash. The type comes from outside, and a pattern can be slow on a long text. */
const MAX_TYPE_LENGTH = 255;

/** `pattern` is for the whole type, without its parameters and in any case. No Content-Type is `text/plain`, as in Mirth. */
export function isBinaryType(pattern: string | undefined, contentType: string | null | undefined): boolean {
  if (!pattern) return false;
  const type = (contentType ?? '').split(';', 1)[0]!.trim() || 'text/plain';
  return type.length <= MAX_TYPE_LENGTH && new RegExp(`^(?:${pattern})$`, 'i').test(type);
}
