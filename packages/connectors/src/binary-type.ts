// Which bodies are kept as base64 and not read as text, by their media type (D-585).

/** RFC 6838 allows 127 characters on each side of the slash. The type comes from outside, and a pattern can be slow on a long text. */
const MAX_TYPE_LENGTH = 255;

const TEXT_TYPES = 'text/.*|application/x-www-form-urlencoded|.+[/+](?:nd)?json|.+[/+]xml|(?:x-)?application/(?:x-)?hl7-v2.*';

/** `pattern` is for the whole type, without its parameters and in any case. No Content-Type is `text/plain`, as in Mirth. */
export function isBinaryType(pattern: string | undefined, contentType: string | null | undefined): boolean {
  return pattern ? typeFits(pattern, contentType) : false;
}

/** As `isBinaryType` for a part of a form, where files and text come together: without a pattern, each type not known as text is binary. */
export function isBinaryPart(pattern: string | undefined, contentType: string | undefined): boolean {
  return pattern ? typeFits(pattern, contentType) : !typeFits(TEXT_TYPES, contentType);
}

function typeFits(pattern: string, contentType: string | null | undefined): boolean {
  const type = (contentType ?? '').split(';', 1)[0]!.trim() || 'text/plain';
  return type.length <= MAX_TYPE_LENGTH && new RegExp(`^(?:${pattern})$`, 'i').test(type);
}
