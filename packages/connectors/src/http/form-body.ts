// The parts of a multipart/form-data body (RFC 7578, D-649). Anyone who reaches the source can send
// one, and this runs while the engine waits: it is linear in the bytes. No error holds any of them.

import { decodeBase64 } from '../encoding.js';
import { headerText, MAX_MIME_HEADER_BYTES, MAX_MIME_PARTS, parseField, readFields } from '../mime-header.js';
import { RefusedBodyError } from './refused-body.js';

export interface FormPart {
  readonly name: string | undefined;
  readonly filename: string | undefined;
  /** As sent, with its parameters. */
  readonly contentType: string | undefined;
  readonly bytes: Buffer;
}

interface Delimiter {
  readonly start: number;
  /** Where the part after it starts. */
  readonly end: number;
  readonly closes: boolean;
}

const FORM_TYPE = 'multipart/form-data';
/** RFC 2046. A search for a longer one can take time that grows with its length times that of the body. */
const MAX_BOUNDARY_LENGTH = 70;
const HEADER_END = '\r\n\r\n';
const FIELD_LINE = /^[^\s:]+[\t ]*:[^\r\n]*$/;
const FOLD_LINE = /^[\t ][^\r\n]*$/;
const PART_FIELDS: ReadonlySet<string> = new Set(['content-disposition', 'content-type', 'content-transfer-encoding']);
const AS_THEY_ARE: ReadonlySet<string> = new Set(['', '7bit', '8bit', 'binary']);
/** Browsers and others leave a backslash as it is, in the path of a Windows client too. */
const ESCAPED_IN_FORMS = '"\\';

/** Null for a body that is no form. */
export function formBoundary(contentType: string | undefined): string | null {
  const { value, parameters } = parseField(contentType ?? '');
  if (value !== FORM_TYPE) return null;
  const boundary = parameters.get('boundary');
  if (boundary === undefined || boundary.length > MAX_BOUNDARY_LENGTH) {
    throw new RefusedBodyError(400, `The Content-Type of the form names no boundary, or one of more than ${String(MAX_BOUNDARY_LENGTH)} characters`);
  }
  return boundary;
}

/** What follows `--boundary` at `at`, or null when the line goes on, and is no delimiter. */
function delimiterEnd(body: Buffer, at: number): Omit<Delimiter, 'start'> | null {
  if (body.toString('latin1', at, at + 2) === '--') return /^[\t\r\n ]?$/.test(body.toString('latin1', at + 2, at + 3)) ? { end: at + 2, closes: true } : null;
  let end = at;
  while (body[end] === 0x20 || body[end] === 0x09) end += 1;
  return body.toString('latin1', end, end + 2) === '\r\n' ? { end: end + 2, closes: false } : null;
}

/** The next one from `from` on. A form that ends without it was cut short. */
function nextDelimiter(body: Buffer, boundary: Buffer, from: number): Delimiter {
  // The first may be all there is before it.
  let start = from === 0 && body.subarray(0, boundary.length - 2).equals(boundary.subarray(2)) ? -2 : body.indexOf(boundary, from);
  while (start !== -1) {
    const found = delimiterEnd(body, start + boundary.length);
    if (found !== null) return { start, ...found };
    start = body.indexOf(boundary, start + boundary.length);
  }
  throw new RefusedBodyError(400, 'The form ends before its last boundary');
}

/** Without this, what stands before an empty line in the content of a part without a header would be lost. */
function isHeader(header: Buffer): boolean {
  return header.toString('latin1').split('\r\n').every((line, at) => FIELD_LINE.test(line) || (at > 0 && FOLD_LINE.test(line)));
}

function decoded(bytes: Buffer, encoding: string, position: number): Buffer {
  if (AS_THEY_ARE.has(encoding)) return bytes;
  if (encoding !== 'base64') {
    throw new RefusedBodyError(415, `Part ${String(position)} of the form has a Content-Transfer-Encoding other than base64, 7bit, 8bit and binary`);
  }
  try {
    return decodeBase64(bytes.toString('latin1'));
  } catch {
    throw new RefusedBodyError(400, `Part ${String(position)} of the form is not the base64 that its Content-Transfer-Encoding says`);
  }
}

function readPart(part: Buffer, headerEnd: number, position: number): FormPart {
  const header = part.subarray(0, headerEnd);
  if (!isHeader(header)) throw noHeader(position);
  const { fields } = readFields(header, 0, PART_FIELDS) ?? {};
  const { parameters } = parseField(fields?.get('content-disposition') ?? '', ESCAPED_IN_FORMS);
  const text = (value: string | undefined): string | undefined => (value === undefined ? undefined : headerText(value));
  return {
    name: text(parameters.get('name')),
    filename: text(parameters.get('filename')),
    contentType: text(fields?.get('content-type')?.trim()),
    bytes: decoded(part.subarray(headerEnd + HEADER_END.length), parseField(fields?.get('content-transfer-encoding') ?? '').value, position),
  };
}

function noHeader(position: number): RefusedBodyError {
  return new RefusedBodyError(400, `Part ${String(position)} of the form has no header, or no empty line after it`);
}

export function readForm(body: Buffer, boundary: string): readonly FormPart[] {
  const delimiter = Buffer.from(`\r\n--${boundary}`, 'latin1');
  const parts: FormPart[] = [];
  let headerBytes = 0;
  let current = nextDelimiter(body, delimiter, 0);
  while (!current.closes) {
    if (parts.length === MAX_MIME_PARTS) throw new RefusedBodyError(413, `The form has more than ${String(MAX_MIME_PARTS)} parts`);
    // Not from the line end of the last one: a part has a header, so none ends where it starts.
    const next = nextDelimiter(body, delimiter, current.end);
    const part = body.subarray(current.end, next.start);
    // How .NET writes a form without parts.
    if (part.length === 0 && parts.length === 0 && next.closes) break;
    const headerEnd = part.indexOf(HEADER_END);
    if (headerEnd === -1) throw noHeader(parts.length + 1);
    headerBytes += headerEnd;
    if (headerBytes > MAX_MIME_HEADER_BYTES) throw new RefusedBodyError(413, 'The headers of the parts of the form are too long');
    parts.push(readPart(part, headerEnd, parts.length + 1));
    current = next;
  }
  return parts;
}
