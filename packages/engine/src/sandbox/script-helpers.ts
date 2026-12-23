// The host's half of Dates, Base64, Hex, Hash and newUUID (script-helpers-source.ts is the sandbox's).
// Every argument and result is a string, a number or undefined; bytes cross as one character each.

import { createHash, createHmac } from 'node:crypto';
import {
  DATE_UNITS, HL7_PRECISIONS, addToDate, ageAt, decodeWindows1252, formatDate, formatHl7Instant, formatHl7Time, halfCharacter,
  isPlainObject, loneSurrogate, parseDate, parseHl7Time, type DateAmounts, type Hl7FormatOptions, type Hl7Precision,
} from '@galvanigraph/core-util';
import { decodeBase64 } from '../base64.js';
import type { RunClock } from './run-clock.js';

/** Room for the base64, in lines, of the largest message a source takes by default (`DEFAULT_MAX_BODY_BYTES`). */
export const MAX_HELPER_CHARS = 72 * 1024 * 1024;

type Args = readonly unknown[];
type OptionKind = 'text' | 'true or false' | 'a whole number' | 'text or a list of texts';
type Options = Readonly<Record<string, unknown>>;

const IS_KIND: Readonly<Record<OptionKind, (value: unknown) => boolean>> = {
  'text': (value) => typeof value === 'string',
  'true or false': (value) => typeof value === 'boolean',
  'a whole number': (value) => Number.isSafeInteger(value),
  'text or a list of texts': (value) => typeof value === 'string' || (Array.isArray(value) && value.every((one) => typeof one === 'string')),
};

/** A misspelt option would otherwise do nothing, and nobody would know. */
export function readOptions(json: unknown, kinds: Readonly<Record<string, OptionKind>>): Options {
  const given: unknown = JSON.parse(String(json));
  if (!isPlainObject(given)) throw new Error(`the options are an object with ${Object.keys(kinds).join(', ')}`);
  for (const [name, value] of Object.entries(given)) {
    const kind = Object.hasOwn(kinds, name) ? kinds[name] : undefined;
    if (kind === undefined) throw new Error(`there is no option ${name.slice(0, 40)}; it has ${Object.keys(kinds).join(', ')}`);
    if (!IS_KIND[kind](value)) throw new Error(`the option ${name} is not ${kind}`);
  }
  return given;
}

function text(value: unknown): string {
  if (typeof value !== 'string') throw new Error('the value is not text');
  return value;
}

function instant(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('the date is not valid');
  return value;
}

function checked(data: unknown): string {
  const given = text(data);
  if (given.length > MAX_HELPER_CHARS) throw new Error(`the data has ${String(given.length)} characters, and a helper takes up to ${String(MAX_HELPER_CHARS)}`);
  return given;
}

/** `kind` says what the characters of `data` are: each a byte, or a text to write as UTF-8. */
function toBytes(kind: unknown, data: unknown): Buffer {
  const given = checked(data);
  if (kind === 'bytes') return Buffer.from(given, 'latin1');
  const half = loneSurrogate(given);
  if (half !== null) throw new Error(`the text holds ${halfCharacter(half)}`);
  return Buffer.from(given, 'utf8');
}

function decodeHex(data: string): Buffer {
  const digits = data.replace(/\s+/g, '');
  if (digits.length % 2 !== 0 || /[^0-9a-f]/i.test(digits)) throw new Error('the text is not hexadecimal');
  return Buffer.from(digits, 'hex');
}

function fromEncoded(encoding: unknown, data: unknown): Buffer {
  return encoding === 'hex' ? decodeHex(checked(data)) : decodeBase64(checked(data));
}

const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function readBytes(bytes: Buffer, charset: unknown): string {
  if (charset === 'windows-1252') return decodeWindows1252(bytes);
  if (charset !== undefined && charset !== 'utf-8') throw new Error('the charset is utf-8 or windows-1252');
  try {
    return STRICT_UTF8.decode(bytes);
  } catch {
    throw new Error("the bytes are not UTF-8 text; give { charset: 'windows-1252' }, or use decodeBytes for data that is not text");
  }
}

function digestEncoding(value: unknown): 'hex' | 'base64' {
  if (value === undefined) return 'hex';
  if (value !== 'hex' && value !== 'base64') throw new Error('the encoding is hex or base64');
  return value;
}

const ZONE = { zone: 'text' } as const;
const HL7_FORMAT = { zone: 'text', precision: 'text', offset: 'true or false' } as const;
const AMOUNTS: Readonly<Record<string, OptionKind>> = Object.fromEntries(DATE_UNITS.map((unit) => [unit, 'a whole number'] as const));

function zoneOf(options: Options): string | undefined {
  return options['zone'] as string | undefined;
}

function precisionOf(value: unknown): Hl7Precision {
  const known = HL7_PRECISIONS.find((precision) => precision === value);
  if (known === undefined) throw new Error(`the precision is one of ${HL7_PRECISIONS.join(', ')}`);
  return known;
}

function parseHl7(value: unknown, options: Options): string {
  const { instant: at, precision, hasOffset, zone } = parseHl7Time(text(value), zoneOf(options));
  return JSON.stringify({ at, precision, zone, ...(hasOffset ? { offset: zone.replace(':', '') } : {}) });
}

/** `read` is what a script gives back of a timestamp that `parseHL7` read, or undefined for a Date. */
function formatHl7(at: unknown, read: unknown, options: Options): string {
  const wanted: Hl7FormatOptions = {
    zone: zoneOf(options),
    precision: options['precision'] === undefined ? undefined : precisionOf(options['precision']),
    offset: options['offset'] as boolean | undefined,
  };
  if (read === undefined) return formatHl7Instant(instant(at), wanted);
  const time = readOptions(read, { precision: 'text', zone: 'text', hasOffset: 'true or false' });
  return formatHl7Time({ instant: instant(at), precision: precisionOf(time['precision']), hasOffset: time['hasOffset'] === true, zone: text(time['zone']) }, wanted);
}

const CALLS: Readonly<Record<string, readonly [name: string, run: (args: Args, clock: RunClock) => string | number]>> = {
  'help.now': ['Dates.now', ([pattern, options], clock) => formatDate(clock.now(), text(pattern), zoneOf(readOptions(options, ZONE)))],
  'help.parse': ['Dates.parse', ([value, pattern, options], clock) => parseDate(text(value), text(pattern), { ...readOptions(options, { zone: 'text', ignoreRest: 'true or false' }), now: clock.now() })],
  'help.format': ['Dates.format', ([at, pattern, options]) => formatDate(instant(at), text(pattern), zoneOf(readOptions(options, ZONE)))],
  'help.convert': ['Dates.convert', ([value, from, to, given], clock) => {
    const options = readOptions(given, { zone: 'text', toZone: 'text', ignoreRest: 'true or false' });
    return formatDate(parseDate(text(value), text(from), { ...options, now: clock.now() }), text(to), (options['toZone'] ?? options['zone']) as string | undefined);
  }],
  'help.parseHL7': ['Dates.parseHL7', ([value, options]) => parseHl7(value, readOptions(options, ZONE))],
  'help.formatHL7': ['Dates.formatHL7', ([at, read, options]) => formatHl7(at, read, readOptions(options, HL7_FORMAT))],
  'help.add': ['Dates.add', ([at, amounts, options]) => addToDate(instant(at), readOptions(amounts, AMOUNTS) as DateAmounts, zoneOf(readOptions(options, ZONE)))],
  'help.age': ['Dates.age', ([birth, at, zone], clock) => JSON.stringify(ageAt(text(birth), at === undefined ? clock.now() : instant(at), zone === undefined ? undefined : text(zone)))],
  'help.base64': ['Base64.encode', ([kind, data]) => toBytes(kind, data).toString('base64')],
  'help.hex': ['Hex.encode', ([kind, data]) => toBytes(kind, data).toString('hex')],
  'help.sha256': ['Hash.sha256', ([kind, data, encoding]) => createHash('sha256').update(toBytes(kind, data)).digest(digestEncoding(encoding))],
  'help.hmacSha256': ['Hash.hmacSha256', ([keyKind, key, kind, data, encoding]) => {
    const secret = toBytes(keyKind, key);
    if (secret.length === 0) throw new Error('the key is empty');
    return createHmac('sha256', secret).update(toBytes(kind, data)).digest(digestEncoding(encoding));
  }],
  'help.unbase64': ['Base64.decode', ([data, options]) => readBytes(fromEncoded('base64', data), readOptions(options, { charset: 'text' })['charset'])],
  'help.unhex': ['Hex.decode', ([data, options]) => readBytes(fromEncoded('hex', data), readOptions(options, { charset: 'text' })['charset'])],
  'help.base64Bytes': ['Base64.decodeBytes', ([data]) => fromEncoded('base64', data).toString('latin1')],
  'help.hexBytes': ['Hex.decodeBytes', ([data]) => fromEncoded('hex', data).toString('latin1')],
  'help.uuid': ['newUUID', (_args, clock) => clock.newId()],
};

export function helperOp(op: string, args: Args, clock: RunClock): unknown {
  const call = Object.hasOwn(CALLS, op) ? CALLS[op] : undefined;
  if (call === undefined) return undefined;
  const [name, run] = call;
  try {
    return run(args, clock);
  } catch (e) {
    throw new Error(`${name}: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
  }
}
