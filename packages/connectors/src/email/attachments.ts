// How many attachments an email has, from its own bytes (#369, D-388). Anyone can send one, and this
// runs while the engine waits: it is linear in the bytes, and gives up on what no real email is made of.

import { trimEndOf } from '@galvanigraph/core-util';
import { lineEnd, MAX_MIME_HEADER_BYTES, MAX_MIME_PARTS, parseField, readFields, type Field } from '../mime-header.js';

/** A multipart whose parts are being read. */
interface OpenMultipart {
  /** The line before each part. The one after the last has two more hyphens. */
  readonly delimiter: string;
  /** Of a part that names none. */
  readonly partType: string;
}

interface PartHeader {
  readonly contentType: Field;
  readonly disposition: Field;
  readonly bodyAt: number;
}

interface Email {
  readonly source: Buffer;
  /** Outermost first. */
  readonly open: OpenMultipart[];
  /** What may still be read. */
  headerBytes: number;
  delimiterLines: number;
}

/** Lines that begin as a delimiter does. */
export const MAX_DELIMITER_LINES = 100_000;
/** A multipart nested deeper counts as one attachment. */
const MAX_DEPTH = 20;
/** RFC 5322 allows a line 998 characters. */
const MAX_DELIMITER_LENGTH = 1_000;
const HYPHEN = 0x2d;
const DELIMITER_AHEAD = Buffer.from('\n--');
const CONTENT_TYPE = 'content-type';
const DISPOSITION = 'content-disposition';
const PART_FIELDS: ReadonlySet<string> = new Set([CONTENT_TYPE, DISPOSITION]);

function findDelimiter(line: string, open: readonly OpenMultipart[]): { readonly level: number; readonly closes: boolean } | null {
  if (!line.startsWith('--') || line.length > MAX_DELIMITER_LENGTH) return null;
  const text = trimEndOf(line, ' \t\r');
  for (let level = open.length - 1; level >= 0; level -= 1) {
    const { delimiter } = open[level]!;
    if (text === delimiter) return { level, closes: false };
    if (text.length === delimiter.length + 2 && text === `${delimiter}--`) return { level, closes: true };
  }
  return null;
}

/** Null when there is too much of it. */
function readHeader(email: Email, start: number): PartHeader | null {
  const { source, open, headerBytes } = email;
  const header = readFields(source, start, PART_FIELDS, { maxBytes: headerBytes, endsBefore: (line) => findDelimiter(line, open) !== null });
  if (header === null) return null;
  email.headerBytes -= header.bodyAt - start;
  const read = (name: string): Field => parseField(header.fields.get(name) ?? '');
  return { contentType: read(CONTENT_TYPE), disposition: read(DISPOSITION), bodyAt: header.bodyAt };
}

/** Where the header of the next part starts. Closes the multiparts that end before it. Null when there is too much to look through. */
function nextPart(email: Email, bodyAt: number): number | 'none' | null {
  const { source, open } = email;
  let at = bodyAt;
  while (open.length > 0) {
    if (source[at] !== HYPHEN || source[at + 1] !== HYPHEN) {
      const ahead = source.indexOf(DELIMITER_AHEAD, at);
      if (ahead === -1) return 'none';
      at = ahead + 1;
    }
    email.delimiterLines -= 1;
    if (email.delimiterLines < 0) return null;
    const end = lineEnd(source, at);
    const found = end - at > MAX_DELIMITER_LENGTH ? null : findDelimiter(source.toString('latin1', at, end), open);
    if (found !== null) {
      open.length = found.closes ? found.level : found.level + 1;
      if (!found.closes) return end + 1;
    }
    at = end + 1;
  }
  return 'none';
}

function typeOf({ contentType: { value } }: PartHeader, open: readonly OpenMultipart[]): string {
  const [, type, subtype] = /^([^\s/]+)\s*\/\s*([^\s/]+)/.exec(value) ?? [];
  return type === undefined || subtype === undefined ? open.at(-1)?.partType ?? 'text/plain' : `${type}/${subtype}`;
}

/** The text a person reads, which is no file. */
function isBodyText(type: string, { contentType, disposition }: PartHeader): boolean {
  return (type === 'text/plain' || type === 'text/html')
    && !/^attachment\b/.test(disposition.value) && !disposition.parameters.has('filename') && !contentType.parameters.has('name');
}

/**
 * Every part but multiparts and the text a person reads. An email in the email is one, whatever it holds.
 * Null for an email that is made of too much to count.
 */
export function countAttachments(source: Buffer): number | null {
  const email: Email = { source, open: [], headerBytes: MAX_MIME_HEADER_BYTES, delimiterLines: MAX_DELIMITER_LINES };
  const { open } = email;
  let attachments = 0;
  let at: number | 'none' | null = 0;
  for (let parts = 0; typeof at === 'number'; parts += 1) {
    const header = parts > MAX_MIME_PARTS ? null : readHeader(email, at);
    if (header === null) return null;
    const type = typeOf(header, open);
    const boundary = header.contentType.parameters.get('boundary');
    if (type.startsWith('multipart/') && open.length < MAX_DEPTH) {
      if (boundary !== undefined) open.push({ delimiter: `--${boundary}`, partType: type === 'multipart/digest' ? 'message/rfc822' : 'text/plain' });
    } else if (!isBodyText(type, header)) {
      attachments += 1;
    }
    at = nextPart(email, header.bodyAt);
  }
  return at === null ? null : attachments;
}
