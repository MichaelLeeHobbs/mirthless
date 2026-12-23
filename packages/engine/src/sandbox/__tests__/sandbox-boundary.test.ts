// A script must not be able to make host code call into an object the script
// built, in either direction: bridge arguments going out, results coming back.

import { describe, it, expect } from 'vitest';
import { VmSandboxExecutor, type ExecutionResult } from '../sandbox-executor.js';
import { createSandboxContext } from '../sandbox-context.js';
import { MessageText } from '../script-input.js';
import type { BridgeDependencies } from '../bridge-functions.js';

const HL7 = 'MSH|^~\\&|A|B|C|D|20260101||ADT^A01|1|P|2.5\rPID|1||111^^^MRN||DOE^JOHN';

/** Script prelude: `grab(x)` tries to reach the host `process` through any value it is given. */
const PRELUDE =
  "var got = 'safe';" +
  "function grab(x) { try { var p = x.constructor.constructor('return process')(); if (p && p.pid) { got = 'ESCAPED'; } } catch (e) {} }";

async function run(code: string, deps?: BridgeDependencies, timeout = 10_000): Promise<ExecutionResult> {
  const executor = new VmSandboxExecutor(deps);
  const msg = new MessageText(HL7, 'HL7V2');
  const result = await executor.execute({ code: PRELUDE + code }, createSandboxContext(msg, HL7), { timeout });
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
}

/** Budget for the scripts that loop forever and must be stopped by the limit. */
const LOOP_TIMEOUT = 300;

/** The default budget is generous, so a loaded machine cannot turn an expected error into a timeout (#125). */
async function runError(code: string, deps?: BridgeDependencies, timeout = 10_000): Promise<string> {
  const executor = new VmSandboxExecutor(deps);
  const result = await executor.execute({ code }, createSandboxContext({}, ''), { timeout });
  return result.ok ? 'no error' : result.error.message;
}

/** What a script can reach from a value, itself included, that does not belong to the sandbox. */
const FOREIGN = `
  function root(o) { for (;;) { var p = Object.getPrototypeOf(o); if (p === null) { return o; } o = p; } }
  function foreign(value) {
    var queue = [value]; var known = new Set(); var found = 0;
    while (queue.length > 0) {
      var o = queue.pop();
      if (o === null || (typeof o !== 'object' && typeof o !== 'function') || known.has(o)) { continue; }
      known.add(o);
      if (root(o) !== Object.prototype && root(o) !== o) { found += 1; }
      queue.push(Object.getPrototypeOf(o));
      if (ArrayBuffer.isView(o)) { continue; }
      Reflect.ownKeys(o).forEach(function (k) { var d = Object.getOwnPropertyDescriptor(o, k); queue.push(d.value, d.get, d.set); });
    }
    return found;
  }
  function reach(make) { try { return make('return typeof process')(); } catch (e) { return e instanceof EvalError ? 'undefined' : 'foreign error'; } }
`;

describe('what the helpers give a script', () => {
  it.each([
    "Dates.parse('2026', 'yyyy')", "Dates.parseHL7('2026')", "Dates.add(new Date(0), { days: 1 })", "Dates.age('19800203')",
    "Base64.decodeBytes('QUJD')", "Hex.decodeBytes('4142')", 'newUUID', 'Dates', 'Base64', 'Hex', 'Hash',
    'msg', 'msg.segments()', "msg.groups('PID')", "msg.repetitions('PID.3')", "msg.insertSegment('NTE')",
  ])('%s belongs to the sandbox', async (code) => {
    const value = await run(`${FOREIGN} var v = ${code}; return [foreign(v), reach(v.constructor.constructor)];`);
    expect(value.returnValue).toEqual([0, 'undefined']);
  });

  it.each([
    "Dates.parse('x', 'yyyy')", "Dates.now('yyyy', { zone: 'x' })", "Dates.now('yyyy', 'x')", "Dates.format(1, 'yyyy')", "Base64.decode('!')", "Hex.decode('zz')",
    "Hash.sha256('a', 'x')", "msg.segments('x')", "msg.groups('PID', { until: 5 })", "msg.repetitions('PID')", "msg.insertSegment('')", "msg.segments('MSH')[0].remove()", "notConverted('x', 'y')",
  ])('the error of %s belongs to the sandbox', async (code) => {
    const value = await run(`${FOREIGN} try { ${code}; } catch (e) { return [e instanceof Error, foreign(e), reach(e.constructor.constructor)]; } return 'no error';`);
    expect(value.returnValue).toEqual([true, 0, 'undefined']);
  });

  it('an error near the end of the stack belongs to the sandbox too', async () => {
    const value = await run(`
      var foreignErrors = 0; var seen = 0;
      function deep(call) { try { deep(call); } catch (e) { if (seen < 200) { seen += 1; try { call(); } catch (inner) { if (!(inner instanceof Error)) { foreignErrors += 1; } } } throw e; } }
      [function () { newUUID(); }, function () { Dates.now(); }, function () { Hash.sha256('a'); }, function () { msg.segments('PID'); }].forEach(function (call) { seen = 0; try { deep(call); } catch (e) { if (!(e instanceof Error)) { foreignErrors += 1; } } });
      return [foreignErrors, seen];`);
    expect(value.returnValue).toEqual([0, 200]);
  });
});

describe('bridge arguments (script to host)', () => {
  it.each([
    ['msg.setText value', "msg.setText('PID.5', { replace: function (re) { grab(re); return ''; }, split: function (d) { grab(d); return []; }, toString: function () { return 'X'; } });"],
    ['msg.set value', "msg.set('PID.5', { split: function (d) { grab(d); return { join: function (j) { grab(j); return ''; } }; }, replace: function (re) { grab(re); return ''; }, toString: function () { return 'X'; } });"],
    ['msg.set path', "try { msg.set({ split: function (d) { grab(d); return []; }, match: function (r) { grab(r); return null; }, toString: function () { return 'PID.5'; } }, 'X'); } catch (e) {}"],
    ['msg.get path', "try { msg.get({ match: function (r) { grab(r); return null; }, split: function (d) { grab(d); return []; }, toString: function () { return 'PID.5'; } }); } catch (e) {}"],
    ['createACK text', "try { createACK(rawData, 'AA', { replace: function (re) { grab(re); return ''; }, split: function (d) { grab(d); return []; }, toString: function () { return 'ok'; } }); } catch (e) {}"],
    ['createACK code', "try { createACK(rawData, { toString: function () { return 'AA'; }, replace: function (re) { grab(re); return ''; } }); } catch (e) {}"],
    ['a helper\'s text', "var o = { split: function (d) { grab(d); return []; }, match: function (r) { grab(r); return null; }, slice: function (n) { grab(n); return ''; }, length: 1, toString: function () { return '20260105'; } }; Dates.parse(o, 'yyyyMMdd'); Dates.parseHL7(o); Dates.age(o); Base64.decode(Base64.encode(o)); Hash.hmacSha256(o, o);"],
    ['a helper\'s pattern', "try { Dates.now({ match: function (r) { grab(r); return null; }, toString: function () { return 'yyyy'; } }); } catch (e) {}"],
    ['a helper\'s options', "var o = { get zone() { grab(this); return 'UTC'; }, toJSON: function (k) { grab(k); return { zone: 'UTC' }; } }; Dates.now('yyyy', o); Dates.format(new Date(0), 'yyyy', o);"],
    ['a helper\'s date', "var d = new Date(0); d.getTime = function () { grab(this); return 0; }; d.valueOf = d.getTime; Dates.format(d, 'yyyy'); try { Dates.format({ getTime: d.getTime }, 'yyyy'); } catch (e) {}"],
    ['a segment\'s path and value', "var o = { replace: function (re) { grab(re); return ''; }, trim: function () { grab(this); return ''; }, toString: function () { return 'PID.5'; } }; var p = msg.segments('PID')[0]; p.set(o, o); p.get(o); p.repetitions(o)[0].setText(o, o); msg.repetitions(o);"],
    ['a segment that is none', "try { msg.insertSegment({ __segment: 0, toString: function () { grab(this); return 'NTE'; } }, { after: { __segment: { valueOf: function () { grab(this); return 0; } } } }); } catch (e) { grab(e); }"],
    ['parseHL7 input', "try { parseHL7({ split: function (d) { grab(d); return []; }, replace: function (re) { grab(re); return ''; }, toString: function () { return rawData; } }); } catch (e) {}"],
  ])('%s cannot hand the script a host object', async (_name, body) => {
    const value = await run(`${body} return got;`);

    expect(value.returnValue).toBe('safe');
  });

  it('converts an object passed as an HL7 value to text inside the sandbox', async () => {
    const value = await run("msg.setText('PID.5', { toString: function () { return 'A&B'; } }); return msg.get('PID.5');");

    expect(value.returnValue).toBe('A\\T\\B');
  });

  it('dbQuery parameters reach the host as plain host-realm data', async () => {
    const seen: unknown[] = [];
    const deps: BridgeDependencies = {
      dbQuery: async (_name, _sql, params) => { seen.push(params); return []; },
    };

    const value = await run(
      "var evil = { toPostgres: function (f) { grab(f); return 'x'; }, map: function (f) { grab(f); return []; }, n: 1 };" +
      "await dbQuery('ds', 'SELECT 1', [evil, 'a', 2]); return got;",
      deps,
    );

    expect(value.returnValue).toBe('safe');
    expect(seen[0]).toEqual([{ n: 1 }, 'a', 2]);
    expect(Array.isArray(seen[0])).toBe(true);
    expect(Object.getPrototypeOf((seen[0] as unknown[])[0])).toBe(Object.prototype);
  });

  it('rejects dbQuery parameters that are not an array', async () => {
    const deps: BridgeDependencies = { dbQuery: async () => [] };

    const message = await runError("await dbQuery('ds', 'SELECT 1', { map: function () { return []; } });", deps);

    expect(message).toContain('must be an array');
  });

  it('httpFetch options reach the host as plain host-realm data', async () => {
    const seen: unknown[] = [];
    const deps: BridgeDependencies = {
      httpFetch: async (_url, options) => { seen.push(options); return { status: 200, statusText: 'OK', headers: {}, body: '' }; },
    };

    const value = await run(
      "var headers = { a: 'b' }; Object.defineProperty(headers, 'evil', { enumerable: true, get: function () { return function () {}; } });" +
      "await httpFetch('https://example.com/', { method: 'POST', headers: headers, toString: function () { return 'x'; } }); return got;",
      deps,
    );

    expect(value.returnValue).toBe('safe');
    expect(seen[0]).toEqual({ method: 'POST', headers: { a: 'b' } });
    expect(Object.getPrototypeOf(seen[0])).toBe(Object.prototype);
  });

  it('collection arguments reach the host as plain host-realm data', async () => {
    const seen: unknown[] = [];
    const record = { id: '1', fields: {}, payload: null, expireAt: null, createdAt: '' };
    const deps: BridgeDependencies = {
      collections: {
        store: async (name, fields, payload, options) => { seen.push([name, fields, payload, options]); return record; },
        find: async (name, match, options) => { seen.push([name, match, options]); return []; },
        update: async (name, id, changes) => { seen.push([name, id, changes]); return record; },
        delete: async (name, id) => { seen.push([name, id]); return true; },
      },
    };

    await run(
      "var c = getCollection({ toString: function () { return 'visits'; } });" +
      "await c.store({ mrn: '1' }, { toString: function () { return 'P'; } }); await c.find({ mrn: '1' }, { limit: 1 });" +
      "await c.update(7, { payload: 'Q' }); await c.delete(7);",
      deps,
    );

    expect(seen).toEqual([
      ['visits', { mrn: '1' }, 'P', {}],
      ['visits', { mrn: '1' }, { limit: 1 }],
      ['visits', '7', { payload: 'Q' }],
      ['visits', '7'],
    ]);
  });
});

describe('results (host from script)', () => {
  it('a looping toJSON in the return value is stopped by the timeout', async () => {
    const message = await runError('return { toJSON: function () { for (;;) {} } };', undefined, LOOP_TIMEOUT);

    expect(message).toContain('timed out');
  });

  it('a looping getter in a map value is stopped by the timeout', async () => {
    const message = await runError("channelMap.x = { get y() { for (;;) {} } }; return 1;", undefined, LOOP_TIMEOUT);

    expect(message).toContain('timed out');
  });

  it('a thrown value with a looping message getter is stopped by the timeout', async () => {
    const message = await runError('throw { get message() { for (;;) {} } };', undefined, LOOP_TIMEOUT);

    expect(message).toContain('timed out');
  });

  it('a looping name getter on Error.prototype cannot hang the host', async () => {
    const message = await runError("Object.defineProperty(Error.prototype, 'name', { get: function () { for (;;) {} } }); throw new Error('boom');");

    expect(message).toBe('boom');
  });

  it('a rejected value with a looping toString is stopped by the timeout', async () => {
    const deps: BridgeDependencies = { getResource: async () => 'r' };

    const message = await runError("await getResource('a'); throw { toString: function () { for (;;) {} } };", deps, LOOP_TIMEOUT);

    expect(message).toContain('timed out');
  });

  it('reports a result that cannot be converted to JSON as a script error', async () => {
    const circular = await runError('var a = {}; a.self = a; return a;');
    const bigint = await runError('return { n: 10n };');

    expect(circular).toContain('cannot be converted to JSON');
    expect(bigint).toContain('cannot be converted to JSON');
  });

  it('returns host-realm data for the result and the maps', async () => {
    const value = await run("channelMap.a = { b: [1, 2] }; return { ok: true };");

    expect(value.returnValue).toEqual({ ok: true });
    expect(Object.getPrototypeOf(value.returnValue)).toBe(Object.prototype);
    expect(value.mapUpdates.channelMap).toEqual({ a: { b: [1, 2] } });
    expect(Object.getPrototypeOf(value.mapUpdates.channelMap['a'])).toBe(Object.prototype);
  });

  it('a script cannot change how results are read by replacing JSON or String', async () => {
    const value = await run("JSON.stringify = function () { return { evil: true }; }; String = function () { return {}; }; return 'fine';");

    expect(value.returnValue).toBe('fine');
  });

  it('stores an HL7 message placed in a map as its text', async () => {
    const value = await run("channelMap.original = msg; return undefined;");

    expect(value.mapUpdates.channelMap['original']).toBe(HL7);
    expect(value.returnValue).toBeUndefined();
  });

  it('hands an HL7 message back as its text, one object under both names', async () => {
    const value = await run("msg.set('PID.1', '2'); return msg;");

    expect(String(value.returnValue)).toBe(HL7.replace('PID|1', 'PID|2'));
    expect(value.msg).toBe(value.returnValue);
  });

  it('hands the message back as one object when the script returns it by its other name', async () => {
    const value = await run("tmp.set('PID.1', '2'); return tmp;");

    expect(String(value.returnValue)).toBe(HL7.replace('PID|1', 'PID|2'));
    expect(value.msg).toBe(value.returnValue);
  });

  it.each([
    ['whose handle is another one at each look', "var looks = 0; return { __hl7Proxy: true, get __handle() { looks += 1; return looks < 3 ? 1 : 'constructor'; } };"],
    ['written as the result is made', "Object.prototype.toJSON = function () { return this.k === 'm' ? { k: 'm', v: 'constructor' } : this; }; return msg;"],
    ['named by a list', "Object.prototype.toJSON = function () { return this.k === 'm' ? { k: 'm', v: ['constructor'] } : this; }; return msg;"],
  ])('takes no message of the host for a made-up one %s', async (_, code) => {
    expect((await run(code)).returnValue).toBeUndefined();
  });

  it('gives a script the received text only as text', async () => {
    const result = await new VmSandboxExecutor().execute({ code: 'return typeof rawData;' }, createSandboxContext('', Object as never), { timeout: 10_000 });
    expect(result.ok ? result.value.returnValue : result.error.message).toBe('A script takes the received message as text');
  });
});
