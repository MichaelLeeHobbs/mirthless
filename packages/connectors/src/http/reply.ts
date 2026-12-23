// The answer to a request: its status and headers as the channel's scripts set them (D-583), and its body.

import * as http from 'node:http';
import { hasPlaceholderText, isPlainObject, placeholderNames, placeholderText, replacePlaceholders, type PlaceholderLookup } from '@galvanigraph/core-util';
import { isServerReplyHeader } from '@galvanigraph/core-models';
import { decodeBase64 } from '../encoding.js';
import { REDACTED } from '../http-headers.js';

const DEFAULT_STATUS = 200;

export interface ReplyConfig {
  /** A number, or a text with `${name}`. */
  readonly responseStatusCode: number | string;
  readonly responseContentType: string;
  readonly responseHeaders?: Readonly<Record<string, string>> | undefined;
  /** The map variable that holds more of them, by name; a list gives a header several times. */
  readonly responseHeadersVariable?: string | undefined;
  /** The response is base64, and its bytes are the body. */
  readonly responseBinary?: boolean | undefined;
}

export interface Reply {
  readonly status: number;
  readonly headers: ReadonlyMap<string, string | readonly string[]>;
  readonly body: string | Buffer;
}

/** Says which setting or header, never the value, which a message can have filled. */
export class ReplyError extends Error {}

/** The map variables that the head of an answer is made from. */
export function replyVariables(config: ReplyConfig): readonly string[] {
  const texts = [String(config.responseStatusCode), ...Object.values(config.responseHeaders ?? {})];
  return [...new Set([...texts.flatMap(placeholderNames), ...(config.responseHeadersVariable ? [config.responseHeadersVariable] : [])])];
}

/** Null when a name in it has no value. */
function filled(text: string, lookup: PlaceholderLookup): string | null {
  let missing = false;
  const written = replacePlaceholders(text, (name) => {
    const value = lookup(name);
    if (hasPlaceholderText(value)) return placeholderText(value);
    missing = true;
    return '';
  });
  return missing ? null : written;
}

export function replyStatus(config: ReplyConfig, lookup: PlaceholderLookup): number {
  if (typeof config.responseStatusCode === 'number') return config.responseStatusCode;
  const text = filled(config.responseStatusCode, lookup);
  if (text === null) return DEFAULT_STATUS;
  if (!/^\s*[2-5]\d\d\s*$/.test(text)) throw new ReplyError('responseStatusCode was filled with something other than a status from 200 to 599');
  return Number(text);
}

function headerText(name: string, value: unknown): string {
  if (typeof value === 'object') throw new ReplyError(`The header ${name} holds an object, not a text or a list of texts`);
  const text = placeholderText(value);
  try {
    http.validateHeaderValue(name, text);
  } catch (cause) {
    throw new ReplyError(`The header ${name} holds a line break or another character that a header cannot`, { cause });
  }
  return text;
}

/** Null for a header without a value. */
function headerValue(name: string, value: unknown): string | readonly string[] | null {
  if (Array.isArray(value)) {
    const texts = value.filter(hasPlaceholderText).map((one) => headerText(name, one));
    return texts.length === 0 ? null : texts;
  }
  return hasPlaceholderText(value) ? headerText(name, value) : null;
}

function checkName(name: string): void {
  try {
    http.validateHeaderName(name);
  } catch (cause) {
    // Not quoted: it can hold what a message was filled with.
    throw new ReplyError('responseHeadersVariable holds a name that no header can have', { cause });
  }
}

function variableHeaders({ responseHeadersVariable: variable }: ReplyConfig, lookup: PlaceholderLookup): ReadonlyArray<readonly [string, unknown]> {
  const held = variable ? lookup(variable) : undefined;
  if (!hasPlaceholderText(held)) return [];
  if (!isPlainObject(held)) throw new ReplyError('The variable that responseHeadersVariable names holds no map of header names to values');
  // A script can hand on the headers of a partner's answer, whose framing is not the one of this answer, and whose cookies it never saw.
  return Object.entries(held).filter(([name, value]) => !isServerReplyHeader(name) && value !== REDACTED);
}

export function replyHeaders(config: ReplyConfig, lookup: PlaceholderLookup): Reply['headers'] {
  const fixed = Object.entries(config.responseHeaders ?? {}).map(([name, value]) => [name, filled(value, lookup)] as const);
  const headers = new Map<string, readonly [string, string | readonly string[]]>([['content-type', ['Content-Type', config.responseContentType]]]);
  for (const [name, given] of [...fixed, ...variableHeaders(config, lookup)]) {
    checkName(name);
    const value = headerValue(name, given);
    if (value !== null) headers.set(name.toLowerCase(), [name, value]);
  }
  return new Map(headers.values());
}

export function replyBody(config: ReplyConfig, response: string | undefined): string | Buffer {
  if (config.responseBinary !== true || response === undefined) return response ?? '';
  try {
    return decodeBase64(response);
  } catch (cause) {
    throw new ReplyError(`responseBinary is on, but the response is not base64: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
}
