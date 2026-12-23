import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { VmSandboxExecutor, DEFAULT_EXECUTION_OPTIONS } from '../sandbox-executor.js';
import { createSandboxContext } from '../sandbox-context.js';

const RECORD = { id: 'r1', fields: {}, payload: null, expireAt: null, createdAt: '2026-12-23T00:00:00.000Z' };

const dbQuery = vi.fn();
const httpFetch = vi.fn();
const store = vi.fn();
const find = vi.fn();
const update = vi.fn();
const logged: string[] = [];
let executor: VmSandboxExecutor;

beforeEach(() => {
  dbQuery.mockReset().mockResolvedValue([]);
  httpFetch.mockReset().mockResolvedValue({ status: 200, statusText: 'OK', headers: {}, body: '' });
  store.mockReset().mockResolvedValue(RECORD);
  find.mockReset().mockResolvedValue([]);
  update.mockReset().mockResolvedValue(RECORD);
  logged.length = 0;
  executor = new VmSandboxExecutor({ dbQuery, httpFetch, collections: { store, find, update, delete: vi.fn() } });
});

afterEach(() => { executor.dispose(); });

async function run(code: string, msg: unknown = {}): Promise<{ readonly error: string } | { readonly returned: unknown; readonly msg: unknown }> {
  const result = await executor.execute({ code }, createSandboxContext(msg, ''), {
    ...DEFAULT_EXECUTION_OPTIONS, log: { line: (line) => { logged.push(`${line.level} ${line.text}`); }, leftOut: () => undefined },
  });
  return result.ok ? { returned: result.value.returnValue, msg: result.value.msg } : { error: result.error.message };
}

describe('SCR-API-11: a value without a JSON form that a script gives to a call of the server', () => {
  it.each([
    ['NaN', `await dbQuery('d', 'insert', [1, NaN])`, 'dbQuery: params[1] is NaN, which would be sent as null'],
    ['Infinity', `await dbQuery('d', 'insert', [Infinity])`, 'dbQuery: params[0] is Infinity, which would be sent as null'],
    ['a date that is not valid', `await dbQuery('d', 'insert', [new Date('?')])`, 'dbQuery: params[0] is Invalid Date, which would be sent as null'],
    ['a boxed NaN', `await dbQuery('d', 'insert', [new Number(NaN)])`, 'dbQuery: params[0] is NaN, which would be sent as null'],
    ['NaN inside an object', `await dbQuery('d', 'insert', [{ 'a b': [0, { dose: -Infinity }] }])`, 'dbQuery: params[0]["a b"][1].dose is -Infinity, which would be sent as null'],
    ['NaN in a stored field', `await getCollection('c').store({ dose: NaN }, 'x')`, 'store: fields.dose is NaN, which would be sent as null'],
    ['NaN as a lifetime', `await getCollection('c').store({}, 'x', { ttlSeconds: NaN })`, 'store: options.ttlSeconds is NaN, which would be sent as null'],
    ['NaN in a match', `await getCollection('c').find({ dose: NaN })`, 'find: match.dose is NaN, which is no value to search for'],
    ['NaN in a filter', `await getCollection('c').find({}, { filter: { dose: [1, NaN] } })`, 'find: options.filter.dose[1] is NaN, which is no value to search for'],
    ['NaN in a changed field', `await getCollection('c').update('r1', { fields: { dose: NaN } })`, 'update: changes.fields.dose is NaN, which would be sent as null'],
    ['a date that is not valid as the new expiry, where null is "never"', `await getCollection('c').update('r1', { expireAt: new Date('?') })`, 'update: changes.expireAt is Invalid Date, which would be sent as null'],
    ['NaN as the limit of a search', `await getCollection('c').find({}, { limit: NaN })`, 'find: options.limit is NaN, which would be sent as null'],
    ['NaN in a header', `await httpFetch('https://example.com', { headers: { 'X-Dose': NaN } })`, 'httpFetch: options.headers["X-Dose"] is NaN, which would be sent as null'],
  ])('fails the script and sends nothing: %s', async (_name, code, error) => {
    expect(await run(code)).toEqual({ error: `TypeError: ${error}` });
    for (const call of [dbQuery, httpFetch, store, find, update]) expect(call).not.toHaveBeenCalled();
  });

  it('can be caught by the script', async () => {
    const result = await run(`try { await dbQuery('d', 'insert', [NaN]); } catch (e) { return e.message; }`);
    expect(result).toMatchObject({ returned: 'dbQuery: params[0] is NaN, which would be sent as null' });
  });

  it('leaves every other parameter as it was: null, undefined, a valid date, text and objects', async () => {
    const shared = `var o = { a: 1 };`;
    expect(await run(`${shared} await dbQuery('d', 'q', [null, undefined, new Date(0), 'NaN', 1.5, o, o, true]); await dbQuery('d', 'q');`)).not.toHaveProperty('error');
    expect(dbQuery.mock.calls).toEqual([
      ['d', 'q', [null, null, '1970-01-01T00:00:00.000Z', 'NaN', 1.5, { a: 1 }, { a: 1 }, true]],
      ['d', 'q', []],
    ]);
  });
});

describe('SHR-COL-12: a condition without a value', () => {
  it.each([
    ['a match', `find({ mrn: undefined }, { latest: true })`, 'find: match.mrn is undefined, which is no value to search for'],
    ['one of two matches', `find({ mrn: '1', site: channelMap.site })`, 'find: match.site is undefined, which is no value to search for'],
    ['a filter', `find({}, { filter: { mrn: undefined } })`, 'find: options.filter.mrn is undefined, which is no value to search for'],
    ['a function given for a value', `find({ mrn: String })`, 'find: match.mrn is a function, which is no value to search for'],
    ['the whole match', `find(channelMap.key, { latest: true })`, 'find: match is undefined, which is no value to search for'],
    ['a match that is null', `find(null, { latest: true })`, 'find: match is null, which is no value to search for'],
    ['the whole filter', `find({}, { filter: channelMap.filter, latest: true })`, 'find: options.filter is undefined, which is no value to search for'],
    ['a filter that is null', `find({}, { filter: null })`, 'find: options.filter is null, which is no value to search for'],
  ])('fails the script instead of finding the records of others: %s', async (_name, call, error) => {
    expect(await run(`return await getCollection('c').${call};`)).toEqual({ error: `TypeError: ${error}` });
    expect(find).not.toHaveBeenCalled();
  });

  it('finds every record for a script that gives no condition at all', async () => {
    await run(`await getCollection('c').find(); await getCollection('c').find({}, { latest: undefined });`);
    expect(find.mock.calls).toEqual([['c', {}, {}], ['c', {}, {}]]);
  });

  it('stores a record without a field that is undefined, as before', async () => {
    await run(`await getCollection('c').store({ mrn: '1', site: undefined }, 'x');`);
    expect(store).toHaveBeenCalledWith('c', { mrn: '1' }, 'x', {});
  });
});

describe('SCR-API-12: a value without a JSON form in a message', () => {
  it('is null, and the log of the script names its place', async () => {
    expect(await run(`msg.items[1].dose = NaN;`, { items: [{}, {}] })).toMatchObject({ msg: { items: [{}, { dose: null }] } });
    expect(logged).toEqual(['WARN msg.items[1].dose is NaN, which JSON writes as null']);
  });

  it('is named once for a message that the script also returns', async () => {
    await run(`msg.at = new Date('?'); return msg;`);
    expect(logged).toEqual(['WARN msg.at is Invalid Date, which JSON writes as null']);
  });

  it('is named in another object that the script returns', async () => {
    expect(await run(`return { dose: Infinity };`)).toMatchObject({ returned: { dose: null } });
    expect(logged).toEqual(['WARN returned.dose is Infinity, which JSON writes as null']);
  });

  it('does not fail the message when it cannot be looked through again', async () => {
    const twice = `var n = 0; msg.a = null; msg.b = { toJSON: function () { if (n++ > 0) { throw new Error('only once'); } return 1; } };`;
    expect(await run(twice)).toMatchObject({ msg: { a: null, b: 1 } });
  });

  it('logs nothing for a null or a text that the script put there', async () => {
    await run(`msg.dose = null; msg.note = 'null NaN'; msg.gone = undefined; return { a: null };`);
    expect(logged).toEqual([]);
  });
});
