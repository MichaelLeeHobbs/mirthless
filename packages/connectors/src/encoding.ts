import type { QueueCharset } from '@galvanigraph/core-models';
import type { ConnectorLogger } from './logger.js';
import { codePointName, decodeAscii, decodeWindows1252, singleByteDecoder, trimEndOf } from '@galvanigraph/core-util';

export { charsetFlag } from '@galvanigraph/core-util';

// fs.readFile/writeFile reject IANA names like 'ISO-8859-1' or 'US-ASCII' with ERR_UNKNOWN_ENCODING.
const ALIASES: Readonly<Record<string, BufferEncoding>> = {
  'utf8': 'utf8',
  'utf-8': 'utf8',
  'iso-8859-1': 'latin1',
  'iso8859-1': 'latin1',
  'latin1': 'latin1',
  'latin-1': 'latin1',
  'us-ascii': 'ascii',
  'ascii': 'ascii',
  'utf16le': 'utf16le',
  'utf-16le': 'utf16le',
  'ucs2': 'utf16le',
  'ucs-2': 'utf16le',
  'base64': 'base64',
  'hex': 'hex',
  'binary': 'binary',
};

/** Falls back to 'utf8' for empty or unrecognized values. */
export function normalizeEncoding(charset: string | undefined | null): BufferEncoding {
  if (typeof charset !== 'string' || charset.length === 0) return 'utf8';
  return ALIASES[charset.toLowerCase()] ?? 'utf8';
}

/**
 * Empty means the UTF-8 default. Connectors check this at deploy: decoding with the
 * wrong charset (for example windows-1252 read as UTF-8) corrupts text in silence.
 */
export function isKnownEncoding(charset: string | undefined | null): boolean {
  if (typeof charset !== 'string' || charset.length === 0) return true;
  return Object.hasOwn(ALIASES, charset.toLowerCase());
}

export interface DecodedPayload {
  readonly text: string;
  /** Bytes that are not valid in the charset became U+FFFD. Kept with the message and logged, so it holds none of the content (D-270, D-483, D-514). */
  readonly charsetError?: string;
}

/** `fatal` makes invalid bytes throw instead of being replaced in silence; `ignoreBOM` keeps a BOM as Buffer.toString does. */
const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const STRICT_UTF16LE = new TextDecoder('utf-16le', { fatal: true, ignoreBOM: true });
/** Not `Buffer.toString`, which drops half a character at the end and keeps half of a pair. */
const UTF16LE = new TextDecoder('utf-16le', { ignoreBOM: true });

function replaced(text: string, charset: string): DecodedPayload {
  return { text, charsetError: `Payload is not valid ${charset}; invalid bytes were replaced with U+FFFD. Set the source charset to match the sender.` };
}

function decodeStrictly(bytes: Buffer, strict: InstanceType<typeof TextDecoder>, otherwise: () => DecodedPayload): DecodedPayload {
  try {
    return { text: strict.decode(bytes) };
  } catch {
    return otherwise();
  }
}

/** What a source reads as text. A destination says {@link unreadAnswer} instead: its charset is also what it sends in, so the advice for a source would garble what it sends. */
export function decodePayload(bytes: Buffer, charset: QueueCharset | BufferEncoding): DecodedPayload {
  switch (charset) {
    case 'utf-8':
    case 'utf8':
      return decodeStrictly(bytes, STRICT_UTF8, () => replaced(bytes.toString('utf8'), 'UTF-8'));
    case 'utf16le':
      return decodeStrictly(bytes, STRICT_UTF16LE, () => replaced(UTF16LE.decode(bytes), 'UTF-16LE'));
    case 'ascii': {
      const text = decodeAscii(bytes);
      return text.includes('\ufffd') ? replaced(text, 'US-ASCII') : { text };
    }
    case 'windows-1252':
      return { text: decodeWindows1252(bytes) };
    default:
      return { text: bytes.toString(charset) };
  }
}

/** Why an answer is flagged, a partner's or one to a script's `httpFetch` (D-514, D-555). `problem` holds none of the answer. */
export function unreadAnswer(problem: string): { readonly charsetError: string } {
  return { charsetError: `The answer could not be read as it was sent: ${problem}. Bytes that could not be read are U+FFFD.` };
}

/** `where` names the input, never its content. */
export function warnOfCharset(
  logger: Pick<ConnectorLogger, 'warn'>,
  { charsetError }: { readonly charsetError?: unknown },
  where: Readonly<Record<string, unknown>>,
  flagged = 'The message is flagged with this in its source map (charsetError)',
): void {
  if (typeof charsetError === 'string') logger.warn({ ...where }, `${charsetError} ${flagged}`);
}

export interface CharsetDecoder {
  /** As the Encoding Standard names it. */
  readonly encoding: string;
  /** Throws on bytes that are not valid in the charset. */
  readonly decode: (bytes: Uint8Array) => string;
}

/** The Encoding Standard reads GBK as GB18030. Not every Node does so, but every one reads GB18030 as the standard (D-484). */
function sameOnEveryNode(encoding: string): string {
  return encoding === 'gbk' ? 'gb18030' : encoding;
}

/** The charset by the name `TextDecoder` gives it. A byte it does not have becomes U+FFFD. */
export function lenientDecoder(encoding: string, keepBom: boolean): (bytes: Uint8Array) => string {
  const own = singleByteDecoder(encoding);
  if (own) return own;
  const decoder = new TextDecoder(sameOnEveryNode(encoding), { ignoreBOM: keepBom });
  return (bytes) => decoder.decode(bytes);
}

/** Null for a charset this Node does not know. `keepBom` keeps a byte order mark as a character. */
export function strictDecoder(charset: string, keepBom: boolean): CharsetDecoder | null {
  try {
    const { encoding } = new TextDecoder(charset);
    const own = singleByteDecoder(encoding);
    if (own) return { encoding, decode: (bytes): string => definedOnly(own(bytes), encoding) };
    const decoder = new TextDecoder(sameOnEveryNode(encoding), { fatal: true, ignoreBOM: keepBom });
    return { encoding, decode: (bytes): string => decoder.decode(bytes) };
  } catch {
    return null;
  }
}

function definedOnly(text: string, encoding: string): string {
  if (text.includes('\ufffd')) throw new TypeError(`The bytes are not valid ${encoding}`);
  return text;
}

export function declaredCharset(contentType: string | null | undefined): string | undefined {
  return /;\s*charset\s*=\s*"?([^",;\s]+)"?/i.exec(contentType ?? '')?.[1];
}

export interface DecodedAnswer {
  readonly text: string;
  /** Why the text may not be what was sent; null when it is. */
  readonly problem: string | null;
}

function bomCharset(bytes: Uint8Array): string | undefined {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return 'utf-8';
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be';
  return bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : undefined;
}

/**
 * The body of an HTTP answer, in the charset of its byte order mark, which is left out, else the
 * one its Content-Type declares, else UTF-8. Never refused: the request was handled by then.
 */
export function decodeAnswer(bytes: Uint8Array, contentType: string | null): DecodedAnswer {
  if (bytes.length === 0) return { text: '', problem: null };
  const declared = strictDecoder(bomCharset(bytes) ?? declaredCharset(contentType) ?? 'utf-8', false);
  const { encoding, decode } = declared ?? strictDecoder('utf-8', false)!;
  const unknown = declared === null ? 'its charset is not known, so it was read as utf-8' : null;
  try {
    return { text: decode(bytes), problem: unknown };
  } catch {
    const problem = unknown === null ? `it is not valid ${encoding}` : `${unknown}, which it is not`;
    return { text: lenientDecoder(encoding, false)(bytes), problem };
  }
}

/** Node writes another character in place of one the charset does not have, without an error. */
export function encodeText(text: string, charset: BufferEncoding): Buffer {
  const bytes = Buffer.from(text, charset);
  const written = bytes.toString(charset);
  if (written === text) return bytes;
  let at = 0;
  while (written[at] === text[at]) at += 1;
  throw new Error(`The text holds the character ${codePointName(text.slice(at, at + 2))}, which the charset ${charset} does not have`);
}

/** Node leaves out what is not base64, without an error, and stops at the padding. Spaces between words are not base64. */
export function decodeBase64(text: string): Buffer {
  const compact = text.split(/[\r\n]+/).map((line) => line.trim()).join('');
  const digits = trimEndOf(compact, '=');
  const other = /[^A-Za-z0-9+/_-]/u.exec(digits);
  if (other !== null) throw new Error(`The content is not base64: it holds the character ${codePointName(other[0])}`);
  if (digits.length % 4 === 1 || compact.length - digits.length > 2) throw new Error('The content is not base64: its length is that of no base64 text');
  return Buffer.from(digits, 'base64');
}

export function unknownEncodingMessage(charset: string): string {
  return `Unknown character set "${charset}". Supported: utf-8, iso-8859-1 (latin1), us-ascii, utf-16le.`;
}
