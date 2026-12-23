// What a script is given and what it leaves, as plain data, so that it can run in another process.

import { isPlainObject } from '@galvanigraph/core-util';
import { isHl7MessageProxy, isX12MessageProxy, parseForSandbox, type DataTypeOptions, type TypedText } from '../pipeline/data-type-handler.js';
import type { SandboxContext } from './sandbox-context.js';
import type { CompiledScript, ExecutionResult } from './sandbox-executor.js';

/** A message for a script, read in its data type where the script runs. What cannot be read is given as the text. */
export class MessageText implements TypedText {
  constructor(readonly content: string, readonly dataType: string, readonly options?: DataTypeOptions) {}
}

/** Without `json`, undefined. */
export type ScriptValue = { readonly text: TypedText } | { readonly json: string | undefined };

export interface ScriptInput {
  readonly code: string;
  readonly msg: ScriptValue;
  /** Left out when it is the message. */
  readonly tmp?: ScriptValue;
  /** Left out when it is the text of the message. */
  readonly rawData?: string;
  /** The maps and the globals of the caller's own, as JSON. */
  readonly variables: string;
}

/** What a script left. */
export interface ScriptOutput {
  /** Made in the sandbox, of what the script returned, its message and its maps. */
  readonly json: string;
  /** The text of each parsed message that `json` names. A map, because a script can write any name into `json`. */
  readonly messages: ReadonlyMap<number, string>;
}

function scriptValue(value: unknown): ScriptValue {
  if (value instanceof MessageText) {
    const { content, dataType, options } = value;
    return { text: { content, dataType, options } };
  }
  if (isHl7MessageProxy(value) || isX12MessageProxy(value)) throw new Error('A script takes a message as MessageText, not parsed');
  return { json: JSON.stringify(value) };
}

export function readScriptText({ content, dataType, options }: TypedText): unknown {
  try {
    return parseForSandbox(content, dataType, options);
  } catch {
    return content;
  }
}

export function scriptInput(script: CompiledScript, context: SandboxContext): ScriptInput {
  // It goes into the sandbox as it is, where anything but a primitive would be a way out.
  if (typeof context.rawData !== 'string') throw new Error('A script takes the received message as text');
  const extras = Object.fromEntries(Object.entries(context.extras ?? {}).filter(([name]) => name !== 'destinationSet'));
  const { msg, tmp, rawData } = context;
  return {
    code: script.code,
    msg: scriptValue(msg),
    ...(tmp === msg ? {} : { tmp: scriptValue(tmp) }),
    ...(msg instanceof MessageText && msg.content === rawData ? {} : { rawData }),
    variables: JSON.stringify({
      channelMap: context.channelMap,
      connectorMap: context.connectorMap,
      globalChannelMap: context.globalChannelMap ?? {},
      globalMap: context.globalMap ?? {},
      responseMap: context.responseMap,
      sourceMap: context.sourceMap,
      configMap: context.configMap ?? {},
      extrasData: extras,
    }),
  };
}

/** `k`: undefined, a parsed message, or JSON data. */
interface Collected { readonly k: 'u' | 'm' | 'j'; readonly v?: unknown }

interface CollectedResult {
  readonly err?: string;
  readonly data: { readonly r: Collected; readonly m: Collected };
  readonly maps: ExecutionResult['mapUpdates'];
}

const MAP_NAMES = ['channelMap', 'connectorMap', 'globalChannelMap', 'globalMap', 'responseMap'] as const satisfies ReadonlyArray<keyof ExecutionResult['mapUpdates']>;

export function readScriptOutput({ json, messages }: ScriptOutput): ExecutionResult {
  const parsed = JSON.parse(json) as CollectedResult;
  if (parsed.err !== undefined) throw new Error(parsed.err);
  for (const name of MAP_NAMES) {
    if (!isPlainObject(parsed.maps[name])) throw new Error(`The script replaced ${name} with a value that is not an object`);
  }
  // One object for each message, so that a caller can tell that a script returned its own.
  const made = new Map([...messages].map(([handle, text]) => [handle, { toString: () => text }]));
  const value = ({ k, v }: Collected): unknown => {
    if (k === 'm') return made.get(v as number);
    return k === 'u' ? undefined : v;
  };
  const { data, maps } = parsed;
  return { returnValue: value(data.r), msg: value(data.m), mapUpdates: maps };
}
