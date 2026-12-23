// The time and the chance a script can read. A test of a channel fixes both, so that the same case gives
// the same text each time (#345). Every source of either that a script can reach belongs here.

import { createHash, randomUUID } from 'node:crypto';
import { newControlId } from '@galvanigraph/core-util';

export interface FixedRun {
  /** The instant at which the clock stands still. */
  readonly now: number;
  /** One for each script of a run: two with the same would make the same ids. */
  readonly seed: string;
}

export interface RunClock {
  readonly now: () => number;
  readonly newId: () => string;
  /** Of an acknowledgement (MSH-10). */
  readonly controlId: () => string;
}

export const REAL_CLOCK: RunClock = { now: () => Date.now(), newId: () => randomUUID(), controlId: newControlId };

function digest(...parts: readonly (string | number)[]): Buffer {
  return createHash('sha256').update(parts.join('\n')).digest();
}

/** An id with the form of a random one (version 4), from a text. */
export function uuidFrom(text: string): string {
  const hex = digest('uuid', text).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function fixedClock({ now, seed }: FixedRun): RunClock {
  let made = 0;
  return {
    now: () => now,
    newId: () => uuidFrom(`${seed}\n${String(made++)}`),
    controlId: () => `GF${String(now)}${String(digest('control', seed, made++).readUInt32BE() % 100_000).padStart(5, '0')}`,
  };
}

/** What `Math.random` starts from. */
export function scriptSeed({ seed }: FixedRun): number {
  return digest('random', seed).readUInt32BE();
}

/** Runs in the sandbox before anything else there. `__fixed` is the JSON of the instant and the seed. */
export const FIXED_RUN_SRC = `'use strict';
(function () {
  var given = JSON.parse(globalThis.__fixed);
  delete globalThis.__fixed;
  var NOW = given[0];
  var state = given[1];
  var RealDate = Date;
  var construct = Reflect.construct;
  var apply = Reflect.apply;
  var define = Object.defineProperty;
  function hidden(target, name, value) { define(target, name, { __proto__: null, value: value, writable: true, enumerable: false, configurable: true }); }

  function FixedDate() {
    if (new.target === undefined) { return new RealDate(NOW).toString(); }
    return construct(RealDate, arguments.length === 0 ? [NOW] : arguments, new.target);
  }
  define(FixedDate, 'name', { __proto__: null, value: 'Date', configurable: true });
  define(FixedDate, 'length', { __proto__: null, value: 7, configurable: true });
  define(FixedDate, 'prototype', { __proto__: null, value: RealDate.prototype, writable: false });
  hidden(FixedDate, 'now', function now() { return NOW; });
  hidden(FixedDate, 'parse', RealDate.parse);
  hidden(FixedDate, 'UTC', RealDate.UTC);
  hidden(RealDate.prototype, 'constructor', FixedDate);
  hidden(globalThis, 'Date', FixedDate);

  // Mulberry32.
  hidden(Math, 'random', function random() {
    state = (state + 0x6D2B79F5) | 0;
    var t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  });

  var formats = Intl.DateTimeFormat.prototype;
  var realFormat = Object.getOwnPropertyDescriptor(formats, 'format').get;
  define(formats, 'format', {
    __proto__: null, enumerable: false, configurable: true,
    get: function () {
      var format = apply(realFormat, this, []);
      return function (date) { return format(date === undefined ? NOW : date); };
    }
  });
  var realParts = formats.formatToParts;
  hidden(formats, 'formatToParts', function formatToParts(date) { return apply(realParts, this, [date === undefined ? NOW : date]); });

  if (typeof Temporal === 'object') {
    var instant = Temporal.Instant.fromEpochMilliseconds;
    var clock = Temporal.Now;
    var zoneId = clock.timeZoneId;
    var zoned = function (zone) { return instant(NOW).toZonedDateTimeISO(zone === undefined ? zoneId() : zone); };
    hidden(clock, 'instant', function () { return instant(NOW); });
    hidden(clock, 'zonedDateTimeISO', zoned);
    hidden(clock, 'plainDateTimeISO', function (zone) { return zoned(zone).toPlainDateTime(); });
    hidden(clock, 'plainDateISO', function (zone) { return zoned(zone).toPlainDate(); });
    hidden(clock, 'plainTimeISO', function (zone) { return zoned(zone).toPlainTime(); });
  }
})();`;
