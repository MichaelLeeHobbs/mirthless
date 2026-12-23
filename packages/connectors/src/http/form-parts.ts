// A message as a multipart/form-data body (RFC 7578, D-650). No value from the message ends the header
// or the part that it is in.

import { randomUUID } from 'node:crypto';
import { UnsendableError, type ConnectorMessage } from '../base.js';
import { decodeBase64 } from '../encoding.js';
import { substituteTemplate, templateVariables } from '../message-template.js';

/** Every text may hold `${name}` message variables, and `${msg}`. */
export interface FormPartConfig {
  readonly name: string;
  readonly content: string;
  readonly filename?: string | undefined;
  readonly contentType?: string | undefined;
  /** The filled content is base64, and its bytes are the part. */
  readonly base64?: boolean | undefined;
}

export interface Form {
  readonly contentType: string;
  readonly body: Buffer;
}

const NOT_IN_CONTENT_TYPE = /[^\t\x20-\x7e]/;

/** As browsers write them (HTML, "multipart/form-data encoding algorithm"), but for the backslash. Many readers take one before the closing quote as its escape. */
const ESCAPED: Readonly<Record<string, string>> = { '"': '%22', '\r': '%0D', '\n': '%0A', '\\': '%5C' };

function quoted(value: string): string {
  return `"${value.replace(/["\r\n]|\\$/g, (character) => ESCAPED[character] ?? '')}"`;
}

/** The same content is no more base64 on another try. */
export function bytesOf(content: string, of = ''): Buffer {
  try {
    return decodeBase64(content);
  } catch (cause) {
    throw new UnsendableError(`${of}${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
}

function isSet(value: string | undefined): value is string {
  return value !== undefined && value.trim() !== '';
}

/** A part that names no type is text to whoever reads it (RFC 7578, 4.4). */
function typeOf(part: FormPartConfig, filled: string): string {
  if (filled.trim() !== '') return filled;
  return part.base64 === true ? 'application/octet-stream' : '';
}

/** An error names a part by its number: its name may come from the message. */
function writePart(part: FormPartConfig, position: number, message: ConnectorMessage): Buffer {
  const fill = (template: string): string => substituteTemplate(template, message.content, message);
  const name = fill(part.name);
  if (!isSet(name)) throw new UnsendableError(`Form part ${String(position)} has no name; nothing was sent`);
  const filename = isSet(part.filename) ? `; filename=${quoted(fill(part.filename))}` : '';
  const contentType = typeOf(part, fill(part.contentType ?? ''));
  if (NOT_IN_CONTENT_TYPE.test(contentType)) {
    throw new UnsendableError(`The content type of form part ${String(position)} holds a character that a header cannot; nothing was sent`);
  }
  const type = contentType === '' ? '' : `Content-Type: ${contentType}\r\n`;
  const content = fill(part.content);
  return Buffer.concat([
    Buffer.from(`Content-Disposition: form-data; name=${quoted(name)}${filename}\r\n${type}\r\n`),
    part.base64 === true ? bytesOf(content, `Form part ${String(position)}: `) : Buffer.from(content),
  ]);
}

export function writeForm(parts: readonly FormPartConfig[], message: ConnectorMessage): Form {
  const boundary = `galvanigraph-${randomUUID()}`;
  const written = parts.flatMap((part, at) => [Buffer.from(`--${boundary}\r\n`), writePart(part, at + 1, message), Buffer.from('\r\n')]);
  return { contentType: `multipart/form-data; boundary=${boundary}`, body: Buffer.concat([...written, Buffer.from(`--${boundary}--\r\n`)]) };
}

export function formVariables(parts: readonly FormPartConfig[]): readonly string[] {
  return templateVariables(parts.flatMap(({ name, filename = '', contentType = '', content }) => [name, filename, contentType, content]));
}
