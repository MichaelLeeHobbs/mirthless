import { describe, expect, it } from 'vitest';
import { VmSandboxExecutor } from '../sandbox-executor.js';
import { createSandboxContext } from '../sandbox-context.js';
import { uuidFrom, type FixedRun } from '../run-clock.js';

const NOW = Date.UTC(1999, 11, 31, 22, 58, 59, 123);
const FIXED: FixedRun = { now: NOW, seed: 'destination 1, filter' };
const ADT = 'MSH|^~\\&|LAB|HOSP|EHR|HOSP|20260105083000||ADT^A01|42|P|2.5.1\rPID|1||1001';

async function run(code: string, fixed: FixedRun | null = FIXED): Promise<unknown> {
  const result = await new VmSandboxExecutor(undefined, fixed ?? undefined).execute({ code }, createSandboxContext('', ''), { timeout: 10_000 });
  if (!result.ok) throw result.error;
  return result.value.returnValue;
}

/** Each reads the clock in a way of its own, and gives the instant or a text of it. */
const TIME_SOURCES: Readonly<Record<string, readonly [code: string, expected: unknown]>> = {
  'Date.now': ['return Date.now();', NOW],
  'new Date': ['return new Date().getTime();', NOW],
  'Date called as a function': ['return Date() === new Date().toString() && new Date(Date()).getTime();', NOW - 123],
  'the constructor of a date': ['var D = new Date(0).constructor; return [new D().getTime(), D.now()].join();', `${String(NOW)},${String(NOW)}`],
  'a class made from Date': ['class Mine extends Date { year() { return this.getUTCFullYear(); } } var m = new Mine(); return [m.year(), m instanceof Mine, m instanceof Date].join();', '1999,true,true'],
  'Intl format': ["return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', dateStyle: 'short' }).format();", '12/31/99'],
  'Intl format, detached': ["var format = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', dateStyle: 'short' }).format; return format();", '12/31/99'],
  'Intl parts': ["return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', year: 'numeric' }).formatToParts()[0].value;", '1999'],
  'Dates.now': ["return Dates.now('yyyyMMddHHmmssSSS', { zone: 'UTC' });", '19991231225859123'],
  'Dates.age': ["return Dates.age('19800102', { zone: 'UTC' }).years;", 19],
  // 2025 is more than 20 years after 1999, and not after today.
  'the century of a year of two digits': ["return Dates.parse('250101', 'yyMMdd', { zone: 'UTC' }).getUTCFullYear();", 1925],
  'the century in Dates.convert': ["return Dates.convert('250101', 'yyMMdd', 'yyyy', { zone: 'UTC' });", '1925'],
  'the time of an acknowledgement': [`return createACK(${JSON.stringify(ADT)}, 'AA').split('|')[6].slice(0, 4);`, '1999'],
  'Temporal.Now': ["return typeof Temporal === 'object' ? [Temporal.Now.instant().epochMilliseconds, Temporal.Now.zonedDateTimeISO('UTC').year, Temporal.Now.plainDateTimeISO('UTC').year, Temporal.Now.plainDateISO('UTC').year, Temporal.Now.plainTimeISO('UTC').minute].join() : 'none';", expect.stringMatching(/^(none|\d+,1999,1999,1999,58)$/) as unknown],
};

const CHANCE_SOURCES: Readonly<Record<string, string>> = {
  'Math.random': 'return [Math.random(), Math.random()].join();',
  newUUID: 'return [newUUID(), newUUID()].join();',
  'the control id of an acknowledgement': `return [1, 2].map(function () { return createACK(${JSON.stringify(ADT)}, 'AA').split('|')[9]; }).join();`,
};

describe('a script with a fixed clock', () => {
  it.each(Object.entries(TIME_SOURCES))('reads the fixed time from %s', async (_name, [code, expected]) => {
    await expect(run(code)).resolves.toEqual(expected);
  });

  it('still makes and reads any other date', async () => {
    const code = "return [new Date(2020, 0, 2).getDate(), new Date('2020-01-02T00:00:00Z').getTime(), Date.UTC(2020, 0, 2), Date.parse('2020-01-02'), Date.length, Date.name].join();";
    const at = Date.UTC(2020, 0, 2);
    await expect(run(code)).resolves.toBe(`2,${String(at)},${String(at)},${String(at)},7,Date`);
  });

  it('leaves nothing of the set-up in the sandbox', async () => {
    await expect(run("return typeof __fixed;")).resolves.toBe('undefined');
  });

  it('ends at its time limit, which the fixed clock does not stop', async () => {
    const result = await new VmSandboxExecutor(undefined, FIXED).execute(
      { code: 'var from = Date.now(); while (Date.now() < from + 10) {}' }, createSandboxContext('', ''), { timeout: 100 },
    );
    expect(result.ok ? null : result.error.message).toBe('Script execution timed out after 100ms');
  });
});

describe('a script with fixed chance', () => {
  it.each(Object.entries(CHANCE_SOURCES))('gets the same from %s for the same seed, and another value at each call', async (_name, code) => {
    const first = await run(code) as string;
    const [one, two] = first.split(',');
    expect(one).not.toBe(two);
    await expect(run(code)).resolves.toBe(first);
  });

  it.each(Object.entries(CHANCE_SOURCES))('gets something else from %s for another seed', async (_name, code) => {
    await expect(run(code, { now: NOW, seed: 'destination 2, filter' })).resolves.not.toBe(await run(code));
  });

  it('gets ids in the form of a random one', async () => {
    await expect(run('return newUUID();')).resolves.toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(uuidFrom('a')).not.toBe(uuidFrom('b'));
  });
});

describe('a script of a running channel', () => {
  it('gets the real time and new ids', async () => {
    const before = Date.now();
    const [now, id] = (await run('return [Date.now(), newUUID()].join();', null) as string).split(',');
    expect(Number(now)).toBeGreaterThanOrEqual(before);
    await expect(run('return newUUID();', null)).resolves.not.toBe(id);
  });
});
