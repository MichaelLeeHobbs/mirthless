// Security model (./README.md): no host-realm object or function ever reaches user code, and
// host code never touches a sandbox object. Data enters as JSON parsed inside the context, and the
// received text as a string;
// bridges are sandbox-realm wrappers around one host dispatch that takes and returns only
// primitives; results leave as one JSON string made inside the sandbox, under the timeout.

import * as vm from 'node:vm';
import { randomUUID } from 'node:crypto';
import type { Result } from '@galvanigraph/core-util';
import { tryCatch } from '@galvanigraph/core-util';
import { firstChars } from './first-chars.js';
import { MAX_SCRIPT_LOG_LATER_LINE_CHARS, MAX_SCRIPT_LOG_LINES, MAX_SCRIPT_LOG_LINE_CHARS, MAX_SCRIPT_LOG_RUN_CHARS, type ScriptLogLevel } from '@galvanigraph/core-models';
import type { SandboxContext } from './sandbox-context.js';
import { createBridgeFunctions, RefusedCallError, type BridgeDependencies, type BridgeFunctions, type Hl7MessageProxy } from './bridge-functions.js';
import { isHl7MessageProxy, isX12MessageProxy, type X12MessageProxy } from '../pipeline/data-type-handler.js';
import { ESCAPED_IMPORT, withoutDynamicImport } from './dynamic-import.js';
import { FIXED_RUN_SRC, fixedClock, REAL_CLOCK, scriptSeed, type FixedRun, type RunClock } from './run-clock.js';
import { helperOp } from './script-helpers.js';
import { SCRIPT_HELPERS_SRC } from './script-helpers-source.js';
import { SegmentHandles, messageSegmentOp, segmentOp } from './segment-ops.js';
import { ownString, thrownText } from './sandbox-value.js';
import { fromJson, optStr, scriptCalls, str, type CallAnswer, type Offer, type ScriptCalls } from './script-calls.js';
import { readScriptOutput, readScriptText, scriptInput, type ScriptInput, type ScriptOutput, type ScriptValue } from './script-input.js';
import { watchScript } from './script-watch.js';
import type { ScriptLogSink } from './script-run-log.js';

export interface CompiledScript {
  readonly code: string;
  readonly sourceMap?: string;
}

export interface ExecutionOptions {
  /** Wall-clock milliseconds, covering synchronous and async work. */
  readonly timeout: number;
  readonly signal?: AbortSignal | undefined;
  /** Whose script it is: the channels share the processes that scripts run in. */
  readonly channelId?: string | undefined;
  /** Without one, what the script logs is dropped. */
  readonly log?: ScriptLogSink | undefined;
  /** Which variable `ExecutionResult.msg` is read from: `msg` when left out, `tmp` for a script that fills an outbound template. */
  readonly builds?: 'msg' | 'tmp' | undefined;
  /**
   * Called once when the script can start, for what of its context must be from then: a script may first wait
   * for a process. When it fails, so does the run.
   */
  readonly atStart?: (() => Promise<Partial<SandboxContext>>) | undefined;
  /** Ends the wait of a script that has not begun, and not one that has. */
  readonly waitSignal?: AbortSignal | undefined;
  /** The script has made a call it can wait for. Every executor must say so, or that call may wait for ever (D-573). Must not throw. */
  readonly onIo?: (() => void) | undefined;
}

export interface ExecutionResult {
  readonly returnValue: unknown;
  readonly msg: unknown;
  readonly mapUpdates: {
    readonly channelMap: Readonly<Record<string, unknown>>;
    readonly connectorMap: Readonly<Record<string, unknown>>;
    readonly globalChannelMap: Readonly<Record<string, unknown>>;
    readonly globalMap: Readonly<Record<string, unknown>>;
    readonly responseMap: Readonly<Record<string, unknown>>;
  };
}

export const DEFAULT_EXECUTION_OPTIONS: ExecutionOptions = {
  timeout: 30_000,
} as const;

export interface SandboxExecutor {
  execute(
    script: CompiledScript,
    context: SandboxContext,
    options: ExecutionOptions,
  ): Promise<Result<ExecutionResult>>;

  dispose(): void;
}

interface HostBridgeState {
  readonly log: ScriptLogSink | undefined;
  /** Lines of the script that are kept, and their characters. */
  logged: number;
  loggedChars: number;
  /** Lines after those. */
  leftOut: number;
  readonly bridges: BridgeFunctions;
  readonly clock: RunClock;
  readonly hl7Handles: Map<number, Hl7MessageProxy>;
  readonly x12Handles: Map<number, X12MessageProxy>;
  readonly segments: SegmentHandles;
  readonly destSet: object | undefined;
  readonly calls: ScriptCalls;
  nextHandle: number;
  /** The parsed messages that the script's result names. */
  readonly named: Set<number>;
  /** Set from inside the sandbox; the host never reads the value a script threw. */
  failure: string | undefined;
  /** Whether a call was refused for good. Without one, no error of the script is taken for a refusal. */
  refused: boolean;
}

function isPrimitive(value: unknown): boolean {
  return value === null || (typeof value !== 'object' && typeof value !== 'function');
}

function registerHl7(state: HostBridgeState, proxy: Hl7MessageProxy): number {
  const id = state.nextHandle;
  state.nextHandle += 1;
  state.hl7Handles.set(id, proxy);
  return id;
}

function getHl7(state: HostBridgeState, id: unknown): Hl7MessageProxy {
  const proxy = state.hl7Handles.get(id as number);
  if (!proxy) throw new Error('Invalid HL7 handle');
  return proxy;
}

function hl7Op(state: HostBridgeState, op: string, args: readonly unknown[]): unknown {
  const proxy = getHl7(state, args[0]);
  switch (op) {
    case 'hl7.get': return proxy.get(str(args[1]));
    case 'hl7.find': return proxy.find(str(args[1]));
    case 'hl7.getRaw': return proxy.getRaw(str(args[1]));
    case 'hl7.getText': return proxy.getText(str(args[1]));
    case 'hl7.isNull': return proxy.isNull(str(args[1]));
    case 'hl7.setNull': proxy.setNull(str(args[1])); return undefined;
    case 'hl7.set': proxy.set(str(args[1]), str(args[2])); return undefined;
    case 'hl7.setText': proxy.setText(str(args[1]), str(args[2])); return undefined;
    case 'hl7.delete': proxy.delete(str(args[1])); return undefined;
    case 'hl7.toString': return proxy.toString();
    case 'hl7.messageType': return proxy.messageType;
    case 'hl7.controlId': return proxy.messageControlId;
    case 'hl7.segCount': return proxy.getSegmentCount(str(args[1]));
    case 'hl7.repCount': return proxy.getRepetitionCount(str(args[1]));
    case 'hl7.segString': return proxy.getSegmentString(str(args[1]), typeof args[2] === 'number' ? args[2] : undefined);
    default: return messageSegmentOp(state.segments, proxy, op, args.slice(1));
  }
}

function registerX12(state: HostBridgeState, proxy: X12MessageProxy): number {
  const id = state.nextHandle;
  state.nextHandle += 1;
  state.x12Handles.set(id, proxy);
  return id;
}

function x12Op(state: HostBridgeState, op: string, args: readonly unknown[]): unknown {
  const proxy = state.x12Handles.get(args[0] as number);
  if (!proxy) throw new Error('Invalid X12 handle');
  switch (op) {
    case 'x12.get': return proxy.get(str(args[1]));
    case 'x12.set': proxy.set(str(args[1]), str(args[2])); return undefined;
    case 'x12.delete': proxy.delete(str(args[1])); return undefined;
    case 'x12.toString': return proxy.toString();
    case 'x12.segCount': return proxy.getSegmentCount(str(args[1]));
    default: return undefined;
  }
}

function dsOp(state: HostBridgeState, op: string, args: readonly unknown[]): unknown {
  const set = state.destSet;
  if (!set) return undefined;
  const call = (name: string, ...a: unknown[]): unknown =>
    ((set as Record<string, unknown>)[name] as (...x: unknown[]) => unknown).apply(set, a);
  const change = (name: string): undefined => {
    const warning = call(name, fromJson(args[0]));
    if (typeof warning === 'string') writeLog(state, 'WARN', warning);
  };
  switch (op) {
    case 'ds.removeAll': call('removeAll'); return undefined;
    case 'ds.remove': return change('remove');
    case 'ds.removeAllExcept': return change('removeAllExcept');
    case 'ds.add': return change('add');
    case 'ds.contains': return call('contains', fromJson(args[0]));
    case 'ds.getConnectorNames': return JSON.stringify(call('getConnectorNames'));
    default: return undefined;
  }
}

/**
 * Never throws into the sandbox: a script that catches a host Error reaches the host `Function`
 * through `e.constructor.constructor`, and from there `process`. A failure is kept here and
 * reported as `errToken`, a random string only this execution knows; the sandbox wrapper
 * fetches the message with `err.take` and throws a sandbox-realm Error.
 */
function makeNonThrowingDispatch(
  dispatch: (op: string, ...args: unknown[]) => unknown,
  errToken: string,
): (op: string, ...args: unknown[]) => unknown {
  let lastError = '';
  return (op: string, ...args: unknown[]): unknown => {
    if (op === 'err.take') {
      const message = lastError;
      lastError = '';
      return message;
    }
    // Checked before any host code sees the arguments: an object or function from
    // the sandbox must never be touched on the host (see the security model).
    if (typeof op !== 'string' || !args.every(isPrimitive)) {
      lastError = 'Bridge arguments must be primitive values';
      return errToken;
    }
    try {
      return dispatch(op, ...args);
    } catch (e) {
      lastError = e instanceof Error ? e.message : String(e);
      return errToken;
    }
  };
}

function writeLog(state: HostBridgeState, level: ScriptLogLevel, text: string): void {
  if (state.logged === MAX_SCRIPT_LOG_LINES) {
    state.leftOut += 1;
    return;
  }
  const max = state.loggedChars < MAX_SCRIPT_LOG_RUN_CHARS ? MAX_SCRIPT_LOG_LINE_CHARS : MAX_SCRIPT_LOG_LATER_LINE_CHARS;
  state.logged += 1;
  state.loggedChars += Math.min(text.length, max);
  state.log?.line({ level, time: new Date().toISOString(), text: firstChars(text, max) });
}

function makeHostDispatch(state: HostBridgeState): (op: string, ...args: unknown[]) => unknown {
  const { bridges } = state;
  return (op: string, ...args: unknown[]): unknown => {
    if (op.startsWith('hl7.')) return hl7Op(state, op, args);
    if (op.startsWith('x12.')) return x12Op(state, op, args);
    if (op.startsWith('seg.')) return segmentOp(state.segments, op, args);
    if (op.startsWith('help.')) return helperOp(op, args, state.clock);
    if (op.startsWith('ds.')) return dsOp(state, op, args);
    switch (op) {
      case 'log':
        writeLog(state, args[0] as ScriptLogLevel, String(args[1] ?? ''));
        return undefined;
      case 'fail': state.failure = String(args[0] ?? ''); return undefined;
      case 'parseHL7': return registerHl7(state, bridges.parseHL7(args[0] as string));
      case 'createACK': return bridges.createACK(str(args[0]), str(args[1]), optStr(args[2]));
      case 'collect.message':
        if (state.hl7Handles.has(args[0] as number) || state.x12Handles.has(args[0] as number)) state.named.add(args[0] as number);
        return undefined;
      default: return state.calls.answer(op, args) ?? undefined;
    }
  };
}

interface SandboxPayload {
  readonly errToken: string;
  readonly msgKind: MessageKind;
  readonly tmpKind: MessageKind;
  readonly builds: 'msg' | 'tmp';
  readonly hasDestinationSet: boolean;
  readonly offers: Readonly<Partial<Record<Offer, true>>>;
}

type MessageKind = 'hl7' | 'x12' | 'data';

/** A handle for a parsed message, or the data itself, as JSON. */
interface Given { readonly kind: MessageKind; readonly json: string | undefined }

function given(state: HostBridgeState, value: unknown): Given {
  if (isHl7MessageProxy(value)) return { kind: 'hl7', json: String(registerHl7(state, value)) };
  if (isX12MessageProxy(value)) return { kind: 'x12', json: String(registerX12(state, value)) };
  return { kind: 'data', json: JSON.stringify(value) };
}

function member(name: string, json: string | undefined): string {
  return json === undefined ? '' : `,"${name}":${json}`;
}

/** The payload as JSON, and `rawData` beside it: as a string of its own, a large one is not escaped and read again. */
function buildPayload(state: HostBridgeState, input: ScriptInput, builds: 'msg' | 'tmp', errToken: string): { readonly json: string; readonly rawData: string } {
  const read = (value: ScriptValue): Given => ('text' in value ? given(state, readScriptText(value.text)) : { kind: 'data', json: value.json });
  const msg = read(input.msg);
  // One parsed message under both names, so a change of either is one of both. Data is given twice.
  const tmp = input.tmp ? read(input.tmp) : msg;
  const head: SandboxPayload = {
    errToken,
    msgKind: msg.kind,
    tmpKind: tmp.kind,
    builds,
    hasDestinationSet: state.destSet !== undefined,
    offers: Object.fromEntries(state.calls.offers.map((offer) => [offer, true])),
  };
  return {
    json: `{"head":${JSON.stringify(head)},"variables":${input.variables}${member('msg', msg.json)}${member('tmp', tmp.json)}}`,
    rawData: input.rawData ?? ('text' in input.msg ? input.msg.text.content : ''),
  };
}

// Runs inside the vm context, so every function it defines is sandbox-realm.
const BOOTSTRAP_SRC = `'use strict';
// Node assigns \`code\` to the timeout error it makes in this realm, with no time limit. This stops
// the assignment at Error.prototype: without it, a setter the script put there or further up the
// chain would run, and one that throws aborts the process. Writable, so that the assignment (and a
// script's own) succeeds; not configurable, so that a script can't turn it into an accessor.
Object.defineProperty(Error.prototype, 'code', { value: undefined, writable: true, enumerable: false, configurable: false });
// Without a numeric limit V8 captures no stack. Reading a captured one calls Node's formatter, and
// near the stack limit that call fails with a host-realm error.
Object.defineProperty(Error, 'stackTraceLimit', { value: undefined, writable: false, enumerable: false, configurable: false });
// V8 runs a registry's callbacks and settles a compile from tasks of its own, with no time limit.
// Node reads a private symbol of a rejected promise, also with none, and only a Proxy can catch that.
delete globalThis.FinalizationRegistry;
delete globalThis.WebAssembly;
delete globalThis.Proxy;
// Its methods convert their arguments in V8's inspector, which loses the stop of a script that
// goes over its limit there.
delete globalThis.console;
// The engine calls a derived promise's resolve function as a job of its own. A script's own
// function can throw out of that job: Node takes it for the server's own uncaught exception, and
// V8, describing what was thrown, can lose the stop of a script that goes over its limit there.
// So then() derives a plain promise whatever the promise says its constructor is.
(function () {
  var RealPromise = Promise;
  var realThen = Promise.prototype.then;
  var define = Object.defineProperty;
  var apply = Reflect.apply;
  var own = { __proto__: null, value: RealPromise, writable: false, enumerable: false, configurable: false };
  define(RealPromise, Symbol.species, own);
  define(RealPromise.prototype, 'then', {
    __proto__: null, writable: true, enumerable: false, configurable: true,
    value: function then(onFulfilled, onRejected) {
      define(this, 'constructor', own);
      return apply(realThen, this, [onFulfilled, onRejected]);
    }
  });
  // The script's text says import with an escape, which only raw text shows.
  var realRaw = String.raw;
  define(String, 'raw', {
    __proto__: null, writable: true, enumerable: false, configurable: true,
    value: function raw(strings) {
      var parts = [];
      for (var i = 0; i < strings.raw.length; i += 1) { parts[i] = ''.concat(strings.raw[i]).replaceAll(${JSON.stringify(ESCAPED_IMPORT)}, 'import'); }
      arguments[0] = { raw: parts };
      return apply(realRaw, this, arguments);
    }
  });
})();
globalThis.__build = function (hostDispatch, input, rawData) {
  var payload = input.head;
  var variables = input.variables;
  // The host never throws across the boundary (a host Error would hand the script the
  // host realm's Function). It returns errToken instead; the Error is created here,
  // in the sandbox realm.
  var errToken = payload.errToken;
  // Captured before any user code runs, so a script that replaces the globals
  // cannot change how values cross the boundary.
  var S = String;
  var N = Number;
  var stringify = JSON.stringify;
  var parse = JSON.parse;
  var apply = Reflect.apply;
  var RealError = Error;
  var RealPromise = Promise;
  // The errors made here for calls that were refused for good. Not by a property: a script could set it.
  var refusals = new WeakSet();
  var addTo = WeakSet.prototype.add;
  var isIn = WeakSet.prototype.has;
  var finite = isFinite;
  var timeOf = Date.prototype.getTime;
  var isList = Array.isArray;
  var Paths = WeakMap;
  var pathOf = WeakMap.prototype.get;
  var setPath = WeakMap.prototype.set;
  var includes = String.prototype.includes;
  // Every value handed to the host is converted here, in the sandbox, to a string,
  // a number or a JSON string. The host refuses anything else.
  function text(v) { return v == null ? '' : S(v); }
  function json(v, fallback) { return isText(stringify(v === undefined || v === null ? fallback : v)); }
  function isText(out) {
    if (typeof out !== 'string') { throw new TypeError('Value cannot be converted to JSON'); }
    return out;
  }
  // The name of a number or a date that JSON would write as null, or undefined for any other value.
  // JSON unwraps a Number object only after this, and a date has been through its toJSON, so it is
  // looked up again.
  function nameless(key, v) {
    if (v instanceof N) { v = N(v); }
    if (typeof v === 'number') { return finite(v) ? undefined : S(v); }
    if (v !== null) { return undefined; }
    var own = this[key];
    if (own === null || typeof own !== 'object') { return undefined; }
    try { return finite(apply(timeOf, own, [])) ? undefined : 'Invalid Date'; } catch (notADate) { return undefined; }
  }
  function omitted(v) { return v === undefined || typeof v === 'function' || typeof v === 'symbol'; }
  // The JSON of root, or the place and the name of the first value in it that JSON would lose. With
  // allNeeded, one that JSON leaves out counts too.
  function look(root, base, allNeeded) {
    var paths = new Paths();
    var lost = null;
    var out = stringify(root, function (key, v) {
      if (lost !== null) { return undefined; }
      var holder = apply(pathOf, paths, [this]);
      var at = base;
      if (holder !== undefined) {
        at = isList(this) ? holder + '[' + key + ']'
          : /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) ? holder + '.' + key : holder + '[' + stringify(key) + ']';
      }
      var name = apply(nameless, this, [key, v]);
      if (name === undefined && allNeeded && omitted(v)) { name = v === undefined ? 'undefined' : 'a ' + typeof v; }
      if (name !== undefined) { lost = { at: at, name: name }; return undefined; }
      if (v !== null && typeof v === 'object') { apply(setPath, paths, [v, at]); }
      return v;
    });
    return { lost: lost, out: out };
  }
  // An argument of a call of the server, which a null would reach as a value the script never gave (D-542).
  function given(call, name, v, fallback) {
    var seen = look(v == null ? fallback : v, name, false);
    if (seen.lost !== null) { throw new TypeError(call + ': ' + seen.lost.at + ' is ' + seen.lost.name + ', which would be sent as null'); }
    return isText(seen.out);
  }
  // A condition without a value would be gone, and the search find the records of others (D-543).
  function conditions(name, v) {
    var seen = v === null ? { lost: { at: name, name: 'null' } } : look(v, name, true);
    if (seen.lost !== null) { throw new TypeError('find: ' + seen.lost.at + ' is ' + seen.lost.name + ', which is no value to search for'); }
    return isText(seen.out);
  }
  function describe(e, asText) {
    try {
      if (asText) { return S(e); }
      return (e !== null && typeof e === 'object' && 'message' in e) ? S(e.message) : S(e);
    } catch (ignored) { return 'Script threw a value that could not be read'; }
  }
  // Near the stack limit a call into the host fails before the host's own try is entered, and the
  // error is a host-realm one: it must not leave this catch.
  function callHost() {
    try { return apply(hostDispatch, null, arguments); } catch (ignored) { throw new Error('Maximum call stack size exceeded'); }
  }
  function dispatch() {
    var out = apply(callHost, null, arguments);
    if (out === errToken) { throw new Error(callHost('err.take')); }
    return out;
  }
  // IO bridges: the host returns a ticket id synchronously and later settles the
  // tickets that are ready, all at once, by running __settle() in this context.
  // Awaiting a sandbox-realm promise keeps every continuation on this context's
  // microtask queue, which only drains inside a timed runInContext call, so
  // post-await code is bounded by the script timeout.
  var pendingIo = {};
  function io() {
    var id = apply(dispatch, null, arguments);
    return new RealPromise(function (resolve) { pendingIo[id] = resolve; });
  }
  // One result at a time: many large results in one string could pass V8's
  // string limit. An empty string means none is left.
  Object.defineProperty(globalThis, '__settle', { value: function () {
    for (;;) {
      var next = dispatch('io.next');
      if (next === '') { return; }
      var t = JSON.parse(next);
      var resolve = pendingIo[t[0]];
      delete pendingIo[t[0]];
      if (resolve) { resolve(t[1]); }
    }
  } });
  Object.defineProperty(globalThis, '__watch', { value: function (p) {
    p.then(
      function (v) { globalThis.__result = v; dispatch('io.done', true); },
      function (e) { dispatch('io.done', false, describe(e, true), apply(isIn, refusals, [e])); }
    );
  } });
  // Runs a synchronous script. Whatever it throws is described here, under the
  // timeout, so the host never reads a property of a thrown value.
  Object.defineProperty(globalThis, '__run', { value: function (f) {
    try { globalThis.__result = f(); } catch (e) { dispatch('fail', describe(e, false)); }
  } });
  // Hands the result, msg and maps to the host as one JSON string.
  function enc(v) {
    if (v === undefined || typeof v === 'function' || typeof v === 'symbol') { return { k: 'u' }; }
    if (v !== null && typeof v === 'object' && (v.__hl7Proxy === true || v.__x12Proxy === true) && typeof v.__handle === 'number') {
      dispatch('collect.message', v.__handle);
      return { k: 'm', v: v.__handle };
    }
    return { k: 'j', v: v };
  }
  // In a map, a number or a date that JSON would write as null goes by its name (D-510).
  function named(key, v) {
    var name = apply(nameless, this, [key, v]);
    return name === undefined ? v : name;
  }
  // The message is converted by then: a second look that fails must not fail it.
  function warnOfNull(root, base) {
    try {
      var lost = look(root, base, false).lost;
      if (lost !== null) { dispatch('log', 'WARN', lost.at + ' is ' + lost.name + ', which JSON writes as null'); }
    } catch (ignored) { return; }
  }
  Object.defineProperty(globalThis, '__collect', { value: function () {
    try {
      var maps = stringify({
        channelMap: globalThis.channelMap || {},
        connectorMap: globalThis.connectorMap || {},
        globalChannelMap: globalThis.globalChannelMap || {},
        globalMap: globalThis.globalMap || {},
        responseMap: globalThis.responseMap || {}
      }, named);
      var r = globalThis.__result;
      var m = globalThis[payload.builds];
      var data = stringify({ r: enc(r), m: enc(m) });
      // A large message without a null is not gone through a second time.
      if (apply(includes, data, ['null'])) {
        warnOfNull(m, payload.builds);
        if (r !== m) { warnOfNull(r, 'returned'); }
      }
      return '{"data":' + data + ',"maps":' + maps + '}';
    } catch (e) {
      return stringify({ err: 'Script result cannot be converted to JSON: ' + describe(e, false) });
    }
  } });
${SCRIPT_HELPERS_SRC}
  function makeHl7(handle) {
    return addSegmentMethods({
      __hl7Proxy: true,
      __handle: handle,
      get: function (p) { return dispatch('hl7.get', handle, text(p)); },
      find: function (p) { return dispatch('hl7.find', handle, text(p)); },
      getRaw: function (p) { return dispatch('hl7.getRaw', handle, text(p)); },
      getText: function (p) { return dispatch('hl7.getText', handle, text(p)); },
      isNull: function (p) { return dispatch('hl7.isNull', handle, text(p)); },
      setNull: function (p) { dispatch('hl7.setNull', handle, text(p)); },
      set: function (p, v) { dispatch('hl7.set', handle, text(p), text(v)); },
      setText: function (p, v) { dispatch('hl7.setText', handle, text(p), text(v)); },
      delete: function (p) { dispatch('hl7.delete', handle, text(p)); },
      toString: function () { return dispatch('hl7.toString', handle); },
      // A message stored inside a map or another object is saved as its HL7 text.
      toJSON: function () { return dispatch('hl7.toString', handle); },
      get messageType() { return dispatch('hl7.messageType', handle); },
      get messageControlId() { return dispatch('hl7.controlId', handle); },
      getSegmentCount: function (n) { return dispatch('hl7.segCount', handle, text(n)); },
      getRepetitionCount: function (p) { return dispatch('hl7.repCount', handle, text(p)); },
      getSegmentString: function (n, i) { return dispatch('hl7.segString', handle, text(n), i == null ? undefined : N(i)); }
    }, handle);
  }
  function makeX12(handle) {
    return {
      __x12Proxy: true,
      __handle: handle,
      get: function (p) { return dispatch('x12.get', handle, text(p)); },
      set: function (p, v) { dispatch('x12.set', handle, text(p), text(v)); },
      delete: function (p) { dispatch('x12.delete', handle, text(p)); },
      getSegmentCount: function (n) { return dispatch('x12.segCount', handle, text(n)); },
      toString: function () { return dispatch('x12.toString', handle); },
      toJSON: function () { return dispatch('x12.toString', handle); }
    };
  }
  function message(kind, value) {
    if (kind === 'hl7') { return makeHl7(value); }
    return kind === 'x12' ? makeX12(value) : value;
  }
  globalThis.rawData = rawData;
  globalThis.channelMap = variables.channelMap;
  globalThis.connectorMap = variables.connectorMap;
  globalThis.globalChannelMap = variables.globalChannelMap;
  globalThis.globalMap = variables.globalMap;
  globalThis.responseMap = variables.responseMap;
  function readOnly(name, map) {
    Object.defineProperty(globalThis, name, { value: Object.freeze(map), writable: false, enumerable: true, configurable: false });
  }
  readOnly('sourceMap', variables.sourceMap);
  readOnly('configMap', variables.configMap);
  globalThis.msg = message(payload.msgKind, input.msg);
  globalThis.tmp = message(payload.tmpKind, input.tmp);
  globalThis.logger = {
    info: function (m) { dispatch('log', 'INFO', S(m)); },
    warn: function (m) { dispatch('log', 'WARN', S(m)); },
    error: function (m) { dispatch('log', 'ERROR', S(m)); },
    debug: function (m) { dispatch('log', 'DEBUG', S(m)); }
  };
  globalThis.parseHL7 = function (raw) {
    if (raw && typeof raw === 'object' && raw.__hl7Proxy === true) { return raw; }
    // null, undefined and numbers reach the host as they are and are rejected there.
    return makeHl7(dispatch('parseHL7', (raw !== null && typeof raw === 'object') || typeof raw === 'function' ? S(raw) : raw));
  };
  globalThis.createACK = function (originalRaw, ackCode, textMessage) {
    return dispatch('createACK', text(originalRaw), text(ackCode), textMessage == null ? undefined : S(textMessage));
  };
  globalThis.$ = function (key) {
    var maps = [responseMap, connectorMap, channelMap, globalChannelMap, globalMap, configMap, sourceMap];
    for (var i = 0; i < maps.length; i++) { var v = maps[i][key]; if (v !== undefined) { return v; } }
    return undefined;
  };
  globalThis.$r = function (key, value) {
    if (arguments.length >= 2) { responseMap[key] = value; return undefined; }
    return responseMap[key];
  };
  globalThis.$g = function (key, value) {
    if (arguments.length >= 2) { globalMap[key] = value; return undefined; }
    return globalMap[key];
  };
  // $s and $cfg fail on a second argument, as a write to their frozen maps does.
  // Mirth-compatible shortcuts: $c channelMap, $co connectorMap, $s sourceMap,
  // $gc globalChannelMap, $cfg configMap.
  globalThis.$c = function (key, value) {
    if (arguments.length >= 2) { channelMap[key] = value; return undefined; }
    return channelMap[key];
  };
  globalThis.$co = function (key, value) {
    if (arguments.length >= 2) { connectorMap[key] = value; return undefined; }
    return connectorMap[key];
  };
  globalThis.$s = function (key, value) {
    if (arguments.length >= 2) { sourceMap[key] = value; }
    return sourceMap[key];
  };
  globalThis.$gc = function (key, value) {
    if (arguments.length >= 2) { globalChannelMap[key] = value; return undefined; }
    return globalChannelMap[key];
  };
  globalThis.$cfg = function (key, value) {
    if (arguments.length >= 2) { configMap[key] = value; }
    return configMap[key];
  };
  if (payload.offers.httpFetch) {
    globalThis.httpFetch = async function (url, options) {
      var r = JSON.parse(await io('httpFetch', text(url), given('httpFetch', 'options', options, {})));
      if (!r.ok) { throw new Error(r.e); }
      return r.v;
    };
  }
  if (payload.offers.dbQuery) {
    globalThis.dbQuery = async function (dataSourceName, sqlText, params) {
      var r = JSON.parse(await io('dbQuery', text(dataSourceName), text(sqlText), given('dbQuery', 'params', params, [])));
      if (!r.ok) { throw new Error(r.e); }
      return r.v;
    };
  }
  if (payload.offers.routeMessage) {
    globalThis.routeMessage = async function (channelName, data) {
      var r = parse(await io('routeMessage', text(channelName), text(data)));
      if (r.ok) { return r.v; }
      var failure = new RealError(r.e);
      if (r.refused) { apply(addTo, refusals, [failure]); }
      throw failure;
    };
  }
  if (payload.offers.getResource) {
    globalThis.getResource = async function (name) {
      var r = JSON.parse(await io('getResource', text(name)));
      if (!r.ok) { throw new Error(r.e); }
      return r.v;
    };
  }
  if (payload.offers.getCollection) {
    globalThis.getCollection = function (collectionName) {
      var name = text(collectionName);
      return {
        store: async function (fields, payload, options) {
          var r = JSON.parse(await io('collectionStore', name, given('store', 'fields', fields, {}), text(payload), given('store', 'options', options, {})));
          if (!r.ok) { throw new Error(r.e); }
          return r.v;
        },
        find: async function (match, options) {
          var wanted = arguments.length === 0 ? '{}' : conditions('match', match);
          if (options && 'filter' in options) { conditions('options.filter', options.filter); }
          var r = JSON.parse(await io('collectionFind', name, wanted, given('find', 'options', options, {})));
          if (!r.ok) { throw new Error(r.e); }
          return r.v;
        },
        update: async function (id, changes) {
          var r = JSON.parse(await io('collectionUpdate', name, text(id), given('update', 'changes', changes, {})));
          if (!r.ok) { throw new Error(r.e); }
          return r.v;
        },
        delete: async function (id) {
          var r = JSON.parse(await io('collectionDelete', name, text(id)));
          if (!r.ok) { throw new Error(r.e); }
          return r.v;
        }
      };
    };
  }
  if (payload.hasDestinationSet) {
    // Mostly a lookup that found nothing. As a name it is one that no destination has (D-549).
    var targets = function (call, n) {
      var valueless = function (v) { return v === undefined || v === null || (typeof v === 'number' && !finite(v)); };
      var refuse = function (at, v) { throw new TypeError('destinationSet.' + call + ': ' + at + ' is ' + S(v) + ', which names no destination'); };
      if (valueless(n)) { refuse('the target', n); }
      if (isList(n)) { for (var i = 0; i < n.length; i += 1) { if (valueless(n[i])) { refuse('target[' + i + ']', n[i]); } } }
      return json(n, null);
    };
    globalThis.destinationSet = {
      removeAll: function () { dispatch('ds.removeAll'); },
      remove: function (n) { dispatch('ds.remove', targets('remove', n)); },
      removeAllExcept: function (n) { dispatch('ds.removeAllExcept', targets('removeAllExcept', n)); },
      add: function (n) { dispatch('ds.add', targets('add', n)); },
      contains: function (n) { return dispatch('ds.contains', json(n, null)); },
      getConnectorNames: function () { return JSON.parse(dispatch('ds.getConnectorNames')); }
    };
  }
  var extras = variables.extrasData;
  for (var k in extras) { if (Object.prototype.hasOwnProperty.call(extras, k)) { globalThis[k] = extras[k]; } }
  globalThis.__result = undefined;
};`;

const INVOKE_SRC =
  '__build(__dispatch, JSON.parse(__payloadJson), __rawData);' +
  'delete globalThis.__build; delete globalThis.__dispatch; delete globalThis.__payloadJson; delete globalThis.__rawData;';

/**
 * Script code runs inside sandbox-side try/catch blocks, but a script that replaces a built-in
 * those blocks use (`Promise.prototype.then`, `Object.prototype.toJSON`) can throw past them, so
 * `e` may be any value it made. Only its own `message` data property is read, and no `instanceof`:
 * that would run a Proxy's getPrototypeOf trap with nothing to stop it.
 */
function toHostError(e: unknown): Error {
  return new Error(thrownText(e, 'Script failed'));
}

interface TimeLimit {
  readonly deadline: number;
  readonly ms: number;
}

function timedOut(limit: TimeLimit): Error {
  return new Error(`Script execution timed out after ${String(limit.ms)}ms`);
}

function awaitWithSignal<T>(p: Promise<T>, signal: AbortSignal, aborted: () => Error): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) { reject(aborted()); return; }
    const onAbort = (): void => reject(aborted());
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => { signal.removeEventListener('abort', onAbort); resolve(v); },
      (e: unknown) => { signal.removeEventListener('abort', onAbort); reject(e); },
    );
  });
}

/**
 * The context uses `microtaskMode: 'afterEvaluate'`, so sandbox microtasks run only inside a
 * timed `runInContext` call (the first evaluation or a `__settle()`): code after an `await` is
 * bounded by the timeout, and no sandbox code resumes once the run is finished.
 *
 * Every timed call starts and joins a watchdog thread, which on a busy machine waits to be
 * scheduled, so ready IO results are settled together on the next event-loop turn, not one
 * call each: a script with hundreds of reads must not spend its limit entering the sandbox (#188).
 */
class AsyncRun {
  private readonly ioResults: Array<[number, string]> = [];
  private nextTicket = 1;
  private finished = false;
  private settleScheduled = false;
  private resolveDone!: () => void;
  private rejectDone!: (e: unknown) => void;
  readonly done = new Promise<void>((resolve, reject) => { this.resolveDone = resolve; this.rejectDone = reject; });

  /** Set by `start`; no IO can complete before the script has started. */
  private limit: TimeLimit = { deadline: 0, ms: 0 };

  constructor(
    private readonly contextObj: vm.Context, private readonly state: HostBridgeState,
    private readonly onIo: (() => void) | undefined, private readonly onWait: (() => void) | undefined,
  ) {}

  start(limit: TimeLimit): void {
    this.limit = limit;
  }

  wrap(dispatch: (op: string, ...args: unknown[]) => unknown): (op: string, ...args: unknown[]) => unknown {
    return (op: string, ...args: unknown[]): unknown => {
      if (op === 'io.next') {
        const next = this.ioResults.shift();
        return next === undefined ? '' : JSON.stringify(next);
      }
      if (op === 'io.done') {
        const ErrorKind = this.state.refused && args[2] === true ? RefusedCallError : Error;
        this.finish(args[0] === true ? undefined : new ErrorKind(String(args[1])), args[0] === true);
        return undefined;
      }
      const out = dispatch(op, ...args);
      if (!(out instanceof Promise)) return out;
      if (this.finished) throw new Error('Script execution has already finished');
      this.onIo?.();
      const ticket = this.nextTicket++;
      void (out as Promise<CallAnswer>).then(({ json, refused }) => {
        if (refused) this.state.refused = true;
        this.settle(ticket, json);
      });
      return ticket;
    };
  }

  finish(error: unknown, ok: boolean): void {
    if (this.finished) return;
    this.finished = true;
    if (ok) this.resolveDone(); else this.rejectDone(error);
  }

  /** The code that could run has run. A call that was refused without the server is answered by the next turn, and the script then runs on. */
  paused(): void {
    if (this.finished || !this.onWait) return;
    setImmediate(() => { if (!this.finished && !this.settleScheduled) this.onWait?.(); });
  }

  private settle(ticket: number, json: string): void {
    if (this.finished) return;
    this.ioResults.push([ticket, json]);
    if (this.settleScheduled) return;
    this.settleScheduled = true;
    setImmediate(() => { this.settleReady(); });
  }

  private settleReady(): void {
    this.settleScheduled = false;
    if (this.finished) return;
    try {
      runTimed('__settle()', this.contextObj, this.limit);
    } catch (e) {
      this.finish(e, false);
    }
    this.paused();
  }
}

/** node:vm makes its timeout error in the sandbox realm, so it is matched by its own `code`. */
function isVmTimeout(e: unknown): boolean {
  return ownString(e, 'code') === 'ERR_SCRIPT_EXECUTION_TIMEOUT';
}

/**
 * A timeout names the whole limit, not the few milliseconds this call had left. With
 * `displayErrors`, Node would read and write the `stack` of an error after the limit stopped
 * counting, running the script's accessors for it.
 */
function runTimed(code: string, contextObj: vm.Context, limit: TimeLimit): unknown {
  const left = limit.deadline - Date.now();
  if (left <= 0) throw timedOut(limit);
  try {
    return watchScript(left, () => vm.runInContext(code, contextObj, { timeout: left, displayErrors: false }) as unknown);
  } catch (e) {
    throw isVmTimeout(e) ? timedOut(limit) : toHostError(e);
  }
}

function limitFromNow({ timeout }: Pick<ExecutionOptions, 'timeout'>): TimeLimit {
  return { deadline: Date.now() + timeout, ms: timeout };
}

/**
 * Has a limit of its own, so a script that finished in time is never reported as timed out
 * because a busy host reached its result late (D-323). The limit still stops a looping toJSON
 * or getter in the result.
 */
function collect(contextObj: vm.Context, options: ExecutionOptions, state: HostBridgeState): ScriptOutput {
  const json = runTimed('__collect()', contextObj, limitFromNow(options));
  if (typeof json !== 'string') throw new Error('Script result could not be read');
  const text = (handle: number): string => (state.x12Handles.get(handle) ?? getHl7(state, handle)).toString();
  return { json, messages: new Map([...state.named].map((handle) => [handle, text(handle)])) };
}

/**
 * Not contextified: node:vm would otherwise look a missing global up on a host object. Without code
 * from strings, the only code in the context is the bootstrap's and the script's own text, so what
 * the script may not contain cannot be built at run time either.
 */
function createSandboxGlobal(): vm.Context {
  return vm.createContext(vm.constants.DONT_CONTEXTIFY, {
    microtaskMode: 'afterEvaluate',
    codeGeneration: { strings: false, wasm: false },
  });
}

export interface SandboxHost {
  readonly calls: ScriptCalls;
  /** Its methods are called by name. */
  readonly destinationSet: object | undefined;
  /** The script has nothing to do until a call is answered or its time is up. */
  readonly onWait?: (() => void) | undefined;
  /** For a test of a channel; what a running channel sends must have the real time and new ids. */
  readonly fixed?: FixedRun | undefined;
}

/** Runs a script in this process: hardened node:vm, not isolated-vm (D-018). Throws what the script fails with. */
export async function runInSandbox(input: ScriptInput, host: SandboxHost, options: ExecutionOptions): Promise<ScriptOutput> {
  if (options.signal?.aborted) {
    throw new Error('Execution aborted before start');
  }

  const clock = host.fixed ? fixedClock(host.fixed) : undefined;
  const state: HostBridgeState = {
    log: options.log,
    logged: 0,
    loggedChars: 0,
    leftOut: 0,
    bridges: createBridgeFunctions(undefined, clock),
    clock: clock ?? REAL_CLOCK,
    hl7Handles: new Map(),
    x12Handles: new Map(),
    segments: new SegmentHandles(),
    destSet: host.destinationSet,
    calls: host.calls,
    nextHandle: 1,
    named: new Set(),
    failure: undefined,
    refused: false,
  };
  const dispatch = makeHostDispatch(state);
  const errToken = `__host_error_${randomUUID()}__`;
  const payload = buildPayload(state, input, options.builds ?? 'msg', errToken);

  const hasAsyncBridges = host.calls.offers.length > 0;
  const contextObj = createSandboxGlobal();
  const run = new AsyncRun(contextObj, state, options.onIo, host.onWait);
  contextObj['__dispatch'] = makeNonThrowingDispatch(run.wrap(dispatch), errToken);
  contextObj['__payloadJson'] = payload.json;
  contextObj['__rawData'] = payload.rawData;
  // Building the globals has a limit of its own and the script's starts when the
  // script does, so one execute can take the setup time plus the limit (D-300).
  const setup = limitFromNow(options);
  // First: the bootstrap keeps the Date it finds.
  if (host.fixed) {
    contextObj['__fixed'] = JSON.stringify([host.fixed.now, scriptSeed(host.fixed)]);
    runTimed(FIXED_RUN_SRC, contextObj, setup);
  }
  runTimed(BOOTSTRAP_SRC, contextObj, setup);
  runTimed(INVOKE_SRC, contextObj, setup);

  // Each script gets its own wall-clock limit. A caller's signal can cancel
  // it sooner, but can never let it run longer than `timeout`.
  const limit = limitFromNow(options);
  const expiry = AbortSignal.timeout(options.timeout);
  const signal = options.signal ? AbortSignal.any([options.signal, expiry]) : expiry;
  run.start(limit);

  const code = withoutDynamicImport(input.code);
  const wrappedCode = hasAsyncBridges
    ? `'use strict'; __watch((async function() {\n${code}\n})());`
    : `'use strict'; __run(function() {\n${code}\n});`;

  try {
    try {
      runTimed(wrappedCode, contextObj, limit);
      if (state.failure !== undefined) throw new Error(state.failure);
      if (hasAsyncBridges) {
        run.paused();
        await awaitWithSignal(run.done, signal, () => (expiry.aborted ? timedOut(limit) : new Error('Script execution timed out')));
      }
    } finally {
      run.finish(undefined, true);
    }

    return collect(contextObj, options, state);
  } finally {
    if (state.leftOut > 0) state.log?.leftOut(state.leftOut);
  }
}

/** Runs scripts on the thread that calls it, which one that loops or runs out of memory takes down. */
export class VmSandboxExecutor implements SandboxExecutor {
  private readonly calls: ScriptCalls;

  constructor(deps?: BridgeDependencies, private readonly fixed?: FixedRun) {
    this.calls = scriptCalls(deps);
  }

  async execute(script: CompiledScript, context: SandboxContext, options: ExecutionOptions): Promise<Result<ExecutionResult>> {
    return tryCatch(async () => {
      const host = { calls: this.calls, destinationSet: context.extras?.['destinationSet'] as object | undefined, fixed: this.fixed };
      const current = { ...context, ...await options.atStart?.() };
      return readScriptOutput(await runInSandbox(scriptInput(script, current), host, options));
    });
  }

  dispose(): void {}
}
