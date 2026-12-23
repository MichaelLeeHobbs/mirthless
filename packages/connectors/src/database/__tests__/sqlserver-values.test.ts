// database-sqlserver.itest.ts reads the same from a real SQL Server.

import { describe, it, expect, beforeAll } from 'vitest';
import { RowTokenReader } from 'tedious/lib/token/row-token-parser.js';
import helpers from 'tedious/lib/token/helpers.js';
import { TYPES } from 'tedious';
import { readValuesExactly } from '../sqlserver-values.js';

type Parser = Parameters<InstanceType<typeof RowTokenReader>['read']>[0];
type Bytes = readonly number[];

const COLLATION = { codepage: 'CP1252' };
const VARIANT = 'Variant';

/** What tedious's own reader of a row makes of one column. */
function read(type: string, bytes: Bytes, scale = 0): unknown {
  const parser = { buffer: Buffer.from(bytes), position: 0, colMetadata: [{ type: { name: type }, scale, collation: COLLATION, colName: 'v' }], options: { useUTC: true, useColumnNames: false } };
  const [column] = new RowTokenReader().read(parser as unknown as Parser).columns as readonly { readonly value: unknown }[];
  expect(parser.position).toBe(bytes.length);
  return column?.value;
}

function little(value: bigint | number, length: number): Bytes {
  let rest = BigInt.asUintN(length * 8, BigInt(value));
  return Array.from({ length }, () => {
    const byte = Number(rest % 256n);
    rest /= 256n;
    return byte;
  });
}

const sized = (...bytes: Bytes): Bytes => [bytes.length, ...bytes];
/** The upper half comes first. */
const money = (value: bigint): Bytes => [...little(value >> 32n, 4), ...little(value & 0xffff_ffffn, 4)];
const days = (date: string, from: string): number => (Date.parse(date) - Date.parse(from)) / 86_400_000;
const from1900 = (date: string): number => days(date, '1900-01-01');
/** The first day is 0001-01-01. */
const from1 = (date: string): Bytes => little(days(date, '2000-01-01') + 730_119, 3);
const ticks = (hours: number, minutes: number, seconds: number, fraction = 0n, perSecond = 10_000_000n): bigint => BigInt(hours * 3_600 + minutes * 60 + seconds) * perSecond + fraction;

const decimal = [1, ...little(12_345_678_901_234_567_890n, 16)];
const datetimeoffset = [...little(ticks(19, 0, 0, 1_234_567n), 5), ...from1('2026-01-14'), ...little(330, 2)];
const datetime = [...little(from1900('2026-01-15'), 4), ...little(1_800 * 300 + 299, 4)];

describe('SQL Server values', () => {
  beforeAll(readValuesExactly);

  it.each<[string, Bytes, string | null, number?]>([
    ['DecimalN', sized(...decimal), '1234567890123456.7890', 4],
    ['NumericN', sized(0, ...little(5, 4)), '-0.05', 2],
    ['NumericN', sized(1, ...little(5, 4)), '5', 0],
    ['MoneyN', sized(...money(9_223_372_036_854_775_807n)), '922337203685477.5807'],
    ['MoneyN', sized(...money(-1n)), '-0.0001'],
    ['MoneyN', sized(...little(-10_000, 4)), '-1.0000'],
    ['Money', money(12_345n), '1.2345'],
    ['SmallMoney', little(12_345, 4), '1.2345'],
    ['Date', sized(...from1('0001-01-01')), '0001-01-01'],
    ['Date', sized(...from1('2026-01-15')), '2026-01-15'],
    ['Time', sized(...little(ticks(23, 59, 59, 9_999_999n), 5)), '23:59:59.9999999', 7],
    ['Time', sized(...little(ticks(0, 30, 0, 0n, 1n), 3)), '00:30:00.000', 0],
    ['DateTime2', sized(...little(ticks(0, 30, 0, 1_200_000n), 5), ...from1('2026-01-15')), '2026-01-15T00:30:00.120', 7],
    ['DateTime2', sized(...little(ticks(0, 30, 0, 12_345n, 100_000n), 5), ...from1('9999-12-31')), '9999-12-31T00:30:00.12345', 5],
    ['DateTimeN', sized(...datetime), '2026-01-15T00:30:00.997'],
    ['DateTimeN', sized(...little(from1900('2026-01-15'), 2), ...little(30, 2)), '2026-01-15T00:30:00.000'],
    ['DateTime', [...little(from1900('1753-01-01'), 4), ...little(1, 4)], '1753-01-01T00:00:00.003'],
    ['SmallDateTime', [...little(0, 2), ...little(1_439, 2)], '1900-01-01T23:59:00.000'],
    ['DateTimeOffset', sized(...datetimeoffset), '2026-01-15T00:30:00.1234567+05:30', 7],
    ['DateTimeOffset', sized(...little(ticks(7, 30, 0), 5), ...from1('2026-01-16'), ...little(-485, 2)), '2026-01-15T23:25:00.000-08:05', 7],
    ['DecimalN', [0], null, 4],
    ['DateTime2', [0], null, 7],
  ])('are exact text: %s %j', (type, bytes, text, scale) => {
    expect(read(type, bytes, scale)).toBe(text);
  });

  const real = (value: number): Bytes => { const bytes = Buffer.alloc(4); bytes.writeFloatLE(value); return [...bytes]; };
  const float = (value: number): Bytes => { const bytes = Buffer.alloc(8); bytes.writeDoubleLE(value); return [...bytes]; };

  it.each<[string, Bytes, number | null]>([
    ['Real', real(5.3), 5.3],
    ['FloatN', sized(...real(-0.1)), -0.1],
    ['FloatN', sized(...real(16_777_216)), 16_777_216],
    ['FloatN', sized(...real(3.402_823_5e38)), 3.402_823_5e38],
    ['FloatN', sized(...real(1.000_000_1)), 1.000_000_1],
    ['FloatN', sized(...real(0)), 0],
    ['FloatN', sized(...float(0.1 + 0.2)), 0.1 + 0.2],
    ['FloatN', [0], null],
  ])('are the shortest number that is stored so: %s %j', (type, bytes, value) => {
    expect(read(type, bytes)).toBe(value);
  });

  /** A base type, its properties and its value, after the length of all of them. */
  const variant = (base: number, properties: Bytes, value: Bytes): Bytes => [...little(2 + properties.length + value.length, 4), base, properties.length, ...properties, ...value];

  it.each<[string, Bytes, unknown]>([
    ['decimal', variant(0x6a, [38, 4], decimal), '1234567890123456.7890'],
    ['numeric', variant(0x6c, [5, 2], [0, ...little(5, 4)]), '-0.05'],
    ['money', variant(0x3c, [], money(-1n)), '-0.0001'],
    ['smallmoney', variant(0x7a, [], little(12_345, 4)), '1.2345'],
    ['real', variant(0x3b, [], real(5.3)), 5.3],
    ['date', variant(0x28, [], from1('2026-01-15')), '2026-01-15'],
    ['time', variant(0x29, [7], little(ticks(0, 0, 1), 5)), '00:00:01.000'],
    ['datetime2', variant(0x2a, [7], [...little(ticks(0, 0, 1), 5), ...from1('2026-01-15')]), '2026-01-15T00:00:01.000'],
    ['datetimeoffset', variant(0x2b, [7], datetimeoffset), '2026-01-15T00:30:00.1234567+05:30'],
    ['datetime', variant(0x3d, [], datetime), '2026-01-15T00:30:00.997'],
    ['smalldatetime', variant(0x3a, [], [0, 0, 1, 0]), '1900-01-01T00:01:00.000'],
    // 0x34: the sort order of SQL_Latin1_General_CP1, whose characters are Windows-1252.
    ['varchar', variant(0xa7, [0x09, 0x04, 0xd0, 0x00, 0x34, 20, 0], [0x5a, 0x6f, 0xeb]), 'Zoë'],
    ['char', variant(0xaf, [0x09, 0x04, 0xd0, 0x00, 0x34, 3, 0], [0x5a, 0x6f, 0xeb]), 'Zoë'],
    ['int, which tedious reads', variant(0x38, [], little(-5, 4)), -5],
    ['NULL', little(0, 4), null],
  ])('are the same in a sql_variant: %s', (_type, bytes, value) => {
    expect(read(VARIANT, bytes)).toBe(value);
  });

  it.each<[string, Bytes]>([
    ['DateTime2', sized(...little(0, 5), ...from1('2026-01-15'))],
    ['Money', money(1n)],
    [VARIANT, variant(0x6a, [38, 4], decimal)],
    [VARIANT, variant(0xa7, [0x09, 0x04, 0xd0, 0x00, 0x34, 20, 0], [0x5a])],
  ])('wait for the rest of one that a packet cuts: %s', (type, bytes) => {
    for (let length = 0; length < bytes.length; length += 1) expect(() => read(type, bytes.slice(0, length))).toThrow(helpers.NotEnoughDataError);
  });

  it('are read under the names tedious has for the types', () => {
    const names = new Set(Object.values(TYPES).map(({ name }) => name));
    for (const name of ['Real', 'Date', 'Time', 'DateTime2', 'DateTimeOffset', 'Money', 'SmallMoney', 'DateTime', 'SmallDateTime']) expect(names).toContain(name);
  });
});
