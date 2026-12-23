// The calls of a script that the server makes for it. They are made where the server's connections
// are, which need not be where the script runs: arguments are primitives and an answer is text.

import { jsonBytes, textBytes } from './crossing-size.js';
import { createBridgeFunctions, isRefusedCall, type BridgeDependencies, type BridgeFunctions, type CollectionBridge, type CollectionFindOptions, type CollectionScalar, type CollectionStoreOptions, type CollectionUpdateChanges, type HttpFetchOptions } from './bridge-functions.js';

/** What a script may be offered. `getCollection` is four calls. */
export const OFFERS = ['httpFetch', 'dbQuery', 'routeMessage', 'getResource', 'getCollection'] as const;
export type Offer = typeof OFFERS[number];

export interface CallAnswer {
  /** `{ ok: true, v }` or `{ ok: false, e, refused }`. */
  readonly json: string;
  /** The call is refused again however often the script runs (D-468). */
  readonly refused: boolean;
}

export interface ScriptCalls {
  readonly offers: readonly Offer[];
  /** Null when `op` is no call of the server. The promise never rejects. */
  answer(op: string, args: readonly unknown[]): Promise<CallAnswer> | null;
}

/** Sandbox wrappers already convert; this is the host's own check. */
export function str(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Bridge argument must be a string');
  return value;
}

export function optStr(value: unknown): string | undefined {
  return value === undefined || value === null ? undefined : str(value);
}

export function fromJson(value: unknown): unknown {
  return JSON.parse(str(value)) as unknown;
}

function jsonObject(value: unknown): Record<string, unknown> {
  const parsed = fromJson(value);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Bridge argument must be an object');
  }
  return parsed as Record<string, unknown>;
}

function jsonArray(value: unknown): readonly unknown[] {
  const parsed = fromJson(value);
  if (!Array.isArray(parsed)) throw new Error('Bridge argument must be an array');
  return parsed as readonly unknown[];
}

function offered<T>(call: T | undefined): T {
  if (call === undefined) throw new Error('This call is not available here');
  return call;
}

function collectionCall(op: string, collections: CollectionBridge, args: readonly unknown[]): Promise<unknown> {
  const name = str(args[0]);
  switch (op) {
    case 'collectionStore': return collections.store(name, jsonObject(args[1]) as Record<string, CollectionScalar>, str(args[2]), jsonObject(args[3]) as CollectionStoreOptions);
    case 'collectionFind': return collections.find(name, jsonObject(args[1]) as Record<string, CollectionScalar>, jsonObject(args[2]) as CollectionFindOptions);
    case 'collectionUpdate': return collections.update(name, str(args[1]), jsonObject(args[2]) as CollectionUpdateChanges);
    default: return collections.delete(name, str(args[1]));
  }
}

type Call = (bridges: BridgeFunctions, args: readonly unknown[]) => Promise<unknown>;

const CALLS: ReadonlyMap<string, Call> = new Map<string, Call>([
  ['httpFetch', async (b, args) => offered(b.httpFetch)(str(args[0]), jsonObject(args[1]) as HttpFetchOptions)],
  ['dbQuery', async (b, args) => offered(b.dbQuery)(str(args[0]), str(args[1]), jsonArray(args[2]))],
  ['routeMessage', async (b, args) => offered(b.routeMessage)(str(args[0]), str(args[1]))],
  ['getResource', async (b, args) => offered(b.getResource)(str(args[0]))],
  ...['collectionStore', 'collectionFind', 'collectionUpdate', 'collectionDelete'].map((op): [string, Call] =>
    [op, async (b, args) => collectionCall(op, offered(b.collections), args)]),
]);

export function isServerCall(op: string): boolean {
  return CALLS.has(op);
}

/** Which arguments of a call the server reads as JSON. The others stay the texts they are. */
const JSON_ARGUMENTS: ReadonlyMap<string, readonly number[]> = new Map([
  ['httpFetch', [1]], ['dbQuery', [2]], ['collectionStore', [1, 3]], ['collectionFind', [1, 2]], ['collectionUpdate', [2]],
]);

/** What the server needs for a call. */
export function callBytes(op: string, args: readonly unknown[]): number {
  const asJson = JSON_ARGUMENTS.get(op) ?? [];
  return args.reduce<number>((sum, arg, i) => (typeof arg === 'string' ? sum + (asJson.includes(i) ? jsonBytes(arg) : textBytes(arg)) : sum), 0);
}

/** JSON-encoded so no host object, not even an Error, crosses the boundary. */
async function answered(call: () => Promise<unknown>): Promise<CallAnswer> {
  try {
    return { json: JSON.stringify({ ok: true, v: await call() }), refused: false };
  } catch (e) {
    const refused = isRefusedCall(e);
    return { json: JSON.stringify({ ok: false, e: e instanceof Error ? e.message : String(e), refused }), refused };
  }
}

export function scriptCalls(deps: BridgeDependencies | undefined): ScriptCalls {
  const bridges = createBridgeFunctions(deps);
  const has: Readonly<Record<Offer, boolean>> = {
    httpFetch: Boolean(bridges.httpFetch),
    dbQuery: Boolean(bridges.dbQuery),
    routeMessage: Boolean(bridges.routeMessage),
    getResource: Boolean(bridges.getResource),
    getCollection: Boolean(bridges.collections),
  };
  return {
    offers: OFFERS.filter((offer) => has[offer]),
    answer: (op, args) => {
      const call = CALLS.get(op);
      return call ? answered(() => call(bridges, args)) : null;
    },
  };
}
