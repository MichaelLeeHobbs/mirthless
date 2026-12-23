// What a SQL Server value is in a row (D-588). A row becomes JSON, so a value tedious would round (a decimal, money),
// cut to milliseconds or give without its offset is text here, read from the bytes the server sent ([MS-TDS] 2.2.5.5).

import helpers from 'tedious/lib/token/helpers.js';
import valueParser from 'tedious/lib/value-parser.js';

type ReadValue = typeof valueParser.readValue;
type Metadata = Parameters<ReadValue>[2];
type Options = Parameters<ReadValue>[3];

interface Read {
  readonly value: string | number | null;
  readonly end: number;
}

const DAY_MS = 86_400_000;
const DAYS_TO_2000 = 730_119;
const FROM_YEAR_1 = Date.UTC(2000, 0, 1) - DAYS_TO_2000 * DAY_MS;
const FROM_1900 = Date.UTC(1900, 0, 1);
const TICKS_PER_SECOND = 10_000_000n;
const TICKS_PER_DAY = 86_400n * TICKS_PER_SECOND;
const TICK_DIGITS = 7;
const MONEY_SCALE = 4;

/** Base types of a `sql_variant`. */
const VARIANT = {
  DATE: 0x28,
  TIME: 0x29,
  DATETIME2: 0x2a,
  DATETIMEOFFSET: 0x2b,
  SMALLDATETIME: 0x3a,
  REAL: 0x3b,
  MONEY: 0x3c,
  DATETIME: 0x3d,
  DECIMAL: 0x6a,
  NUMERIC: 0x6c,
  SMALLMONEY: 0x7a,
  VARCHAR: 0xa7,
  CHAR: 0xaf,
} as const;

/** tedious asks again, with more data, when it is told how much is missing. */
function take(buf: Buffer, from: number, length: number): Buffer {
  if (buf.length < from + length) throw new helpers.NotEnoughDataError(from + length);
  return buf.subarray(from, from + length);
}

function unsigned(bytes: Buffer): bigint {
  return bytes.reduceRight((value, byte) => value * 256n + BigInt(byte), 0n);
}

function scaled(value: bigint, scale: number): string {
  const digits = (value < 0n ? -value : value).toString().padStart(scale + 1, '0');
  const point = digits.length - scale;
  return `${value < 0n ? '-' : ''}${digits.slice(0, point)}${scale === 0 ? '' : `.${digits.slice(point)}`}`;
}

/** The first byte is the sign. */
function decimal(bytes: Buffer, scale: number): string {
  const value = unsigned(bytes.subarray(1));
  return scaled(bytes[0] === 0 ? -value : value, scale);
}

/** Eight bytes hold the upper half first. */
function money(bytes: Buffer): string {
  const value = bytes.length === 4 ? BigInt(bytes.readInt32LE(0)) : BigInt(bytes.readInt32LE(0)) * 2n ** 32n + BigInt(bytes.readUInt32LE(4));
  return scaled(value, MONEY_SCALE);
}

const dateText = (ms: number): string => new Date(ms).toISOString().slice(0, '2026-01-15'.length);

/** At least milliseconds, as a PostgreSQL time has. */
function timeText(ticks: bigint): string {
  const seconds = Number(ticks / TICKS_PER_SECOND);
  const clock = new Date(seconds * 1_000).toISOString().slice('2026-01-15T'.length, '2026-01-15T00:30:00'.length);
  const fraction = (ticks % TICKS_PER_SECOND).toString().padStart(TICK_DIGITS, '0').replace(/0{1,4}$/, '');
  return `${clock}.${fraction}`;
}

function ticksOf(bytes: Buffer, scale: number): bigint {
  return unsigned(bytes) * 10n ** BigInt(TICK_DIGITS - scale);
}

const dayOf = (bytes: Buffer): number => FROM_YEAR_1 + Number(unsigned(bytes)) * DAY_MS;

/** Four bytes: days and minutes. Eight: days and 1/300 seconds, which the server itself shows as milliseconds. */
function datetime(bytes: Buffer): string {
  if (bytes.length === 4) return `${dateText(FROM_1900 + bytes.readUInt16LE(0) * DAY_MS)}T${timeText(BigInt(bytes.readUInt16LE(2)) * 60n * TICKS_PER_SECOND)}`;
  const milliseconds = Math.round((bytes.readUInt32LE(4) * 10) / 3);
  return `${dateText(FROM_1900 + bytes.readInt32LE(0) * DAY_MS)}T${timeText(BigInt(milliseconds) * 10_000n)}`;
}

function datetime2(bytes: Buffer, scale: number): string {
  return `${dateText(dayOf(bytes.subarray(-3)))}T${timeText(ticksOf(bytes.subarray(0, -3), scale))}`;
}

/** The server sends the instant in UTC and the offset; the text is the local time that was stored, with the offset. */
function datetimeoffset(bytes: Buffer, scale: number): string {
  const offset = bytes.readInt16LE(bytes.length - 2);
  const utc = ticksOf(bytes.subarray(0, -5), scale) + BigInt(offset) * 60n * TICKS_PER_SECOND;
  const time = ((utc % TICKS_PER_DAY) + TICKS_PER_DAY) % TICKS_PER_DAY;
  const day = dayOf(bytes.subarray(-5, -2)) + Number((utc - time) / TICKS_PER_DAY) * DAY_MS;
  const minutes = Math.abs(offset);
  const zone = [Math.trunc(minutes / 60), minutes % 60].map((part) => String(part).padStart(2, '0')).join(':');
  return `${dateText(day)}T${timeText(time)}${offset < 0 ? '-' : '+'}${zone}`;
}

const SINGLE_DIGITS = 9;

/** The shortest number that is the same single: 5.3 is stored as 5.300000190734863, which nobody wrote. */
function single(bytes: Buffer): number {
  const stored = bytes.readFloatLE(0);
  for (let digits = 1; digits < SINGLE_DIGITS; digits += 1) {
    const short = Number(stored.toPrecision(digits));
    if (Math.fround(short) === stored) return short;
  }
  return Number(stored.toPrecision(SINGLE_DIGITS));
}

const SINGLE_BYTES = 4;
const float = (bytes: Buffer): number => (bytes.length === SINGLE_BYTES ? single(bytes) : bytes.readDoubleLE(0));

type ToValue = (bytes: Buffer, scale: number) => string | number;

/** Types whose value follows its length in one byte, where 0 is NULL. */
const AFTER_LENGTH: ReadonlyMap<string, ToValue> = new Map<string, ToValue>([
  ['FloatN', float],
  ['NumericN', decimal],
  ['DecimalN', decimal],
  ['MoneyN', money],
  ['DateTimeN', datetime],
  ['Date', (bytes) => dateText(dayOf(bytes))],
  ['Time', (bytes, scale) => timeText(ticksOf(bytes, scale))],
  ['DateTime2', datetime2],
  ['DateTimeOffset', datetimeoffset],
]);

/** Types of a column that cannot be NULL, which have no length. */
const FIXED: ReadonlyMap<string, readonly [length: number, toValue: ToValue]> = new Map<string, readonly [number, ToValue]>([
  ['Real', [SINGLE_BYTES, single]],
  ['Money', [8, money]],
  ['SmallMoney', [4, money]],
  ['DateTime', [8, datetime]],
  ['SmallDateTime', [4, datetime]],
]);

/** A base type, how many bytes of properties it has, and which of those is the scale. */
const IN_VARIANT: ReadonlyMap<number, readonly [scaleAt: number | null, toValue: ToValue]> = new Map<number, readonly [number | null, ToValue]>([
  [VARIANT.REAL, [null, single]],
  [VARIANT.DATE, [null, (bytes) => dateText(dayOf(bytes))]],
  [VARIANT.TIME, [0, (bytes, scale) => timeText(ticksOf(bytes, scale))]],
  [VARIANT.DATETIME2, [0, datetime2]],
  [VARIANT.DATETIMEOFFSET, [0, datetimeoffset]],
  [VARIANT.SMALLDATETIME, [null, datetime]],
  [VARIANT.DATETIME, [null, datetime]],
  [VARIANT.MONEY, [null, money]],
  [VARIANT.SMALLMONEY, [null, money]],
  [VARIANT.DECIMAL, [1, decimal]],
  [VARIANT.NUMERIC, [1, decimal]],
]);

const readByTedious = valueParser.readValue;

/** tedious reads the two properties, a collation of 5 bytes and a length of 2, in the wrong order, and so with no charset. */
function charsInVariant(value: Buffer, metadata: Metadata, options: Options): string {
  const swapped = Buffer.concat([value.subarray(0, 6), value.subarray(11, 13), value.subarray(6, 11), value.subarray(13)]);
  return String(readByTedious(swapped, 0, metadata, options).value);
}

/** Null for a base type that tedious reads exactly. */
function readVariant(buf: Buffer, at: number, metadata: Metadata, options: Options): Read | null {
  const start = at + 4;
  const length = take(buf, at, 4).readUInt32LE(0);
  if (length === 0) return { value: null, end: start };
  const [base = 0, properties = 0] = take(buf, start, 2);
  if (base === VARIANT.VARCHAR || base === VARIANT.CHAR) {
    return { value: charsInVariant(take(buf, at, 4 + length), metadata, options), end: start + length };
  }
  const known = IN_VARIANT.get(base);
  if (known === undefined) return null;
  const whole = take(buf, start, length);
  const [scaleAt, toValue] = known;
  const scale = scaleAt === null ? 0 : whole[2 + scaleAt] ?? 0;
  return { value: toValue(whole.subarray(2 + properties), scale), end: start + length };
}

/** Null for a type that tedious reads exactly. */
function readExactly(buf: Buffer, at: number, metadata: Metadata, options: Options): Read | null {
  const { type, scale } = metadata;
  if (type.name === 'Variant') return readVariant(buf, at, metadata, options);
  const fixed = FIXED.get(type.name);
  if (fixed !== undefined) return { value: fixed[1](take(buf, at, fixed[0]), 0), end: at + fixed[0] };
  const toValue = AFTER_LENGTH.get(type.name);
  if (toValue === undefined) return null;
  const length = take(buf, at, 1)[0] ?? 0;
  const end = at + 1 + length;
  return { value: length === 0 ? null : toValue(take(buf, at + 1, length), scale ?? 0), end };
}

const readValue: ReadValue = (buf, offset, metadata, options) => {
  const read = readExactly(buf, offset, metadata, options);
  return read === null ? readByTedious(buf, offset, metadata, options) : new helpers.Result<unknown>(read.value, read.end);
};

/**
 * tedious has no setting for how a value is read, and its row reader looks this function up at each call. So it is
 * replaced, for the whole process, which uses tedious for nothing else. `sqlserver-values.test.ts` fails when a new
 * version no longer reads through it.
 */
export function readValuesExactly(): void {
  Object.assign(valueParser, { readValue });
}
