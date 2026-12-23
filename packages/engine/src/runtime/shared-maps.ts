// The maps that outlive a message. A script gets a copy and what it changed is written back when it
// ends, so of two scripts that run beside each other and count in a map, one would lose its count.

import { tryCatch, type Result } from '@galvanigraph/core-util';
import type { SandboxContext } from '../sandbox/sandbox-context.js';
import type { CompiledScript, ExecutionOptions, ExecutionResult, SandboxExecutor } from '../sandbox/sandbox-executor.js';
import type { GlobalChannelMap } from './global-channel-map.js';
import type { GlobalMapProxy } from './global-map-proxy.js';

export interface SharedMaps {
  readonly globalChannelMap?: GlobalChannelMap | undefined;
  readonly globalMap?: GlobalMapProxy | undefined;
  /** For a script that a halt lets run to its end: ends the wait for its turn, and then it does not run. */
  readonly halted?: AbortSignal | undefined;
}

/**
 * How long one script may keep the scripts of other channels waiting for the global map. The global
 * channel map needs no such limit: only its own channel waits for it.
 */
export const GLOBAL_MAP_TURN_MS = 1_000;

// By the text and not by `globalsNamed`, which reads `globalThis.globalMap` as `globalThis` alone and
// would have to be asked at every deploy. A name in a quoted text costs a turn it did not need.
// `$('key')` only reads, but a script that writes what it read names the map.
const NAMES_CHANNEL_MAP = /(?:\$gc|globalChannelMap)(?![\w$])/;
const NAMES_GLOBAL_MAP = /(?:\$g|globalMap)(?![\w$])/;

/**
 * Runs a script on the maps as they are when its turn comes. The turn ends with the script, or when
 * it first makes a call: the script it calls may use the same map.
 */
export async function runWithSharedMaps(
  sandbox: SandboxExecutor, script: CompiledScript, context: SandboxContext, options: ExecutionOptions,
  { globalChannelMap, globalMap, halted }: SharedMaps,
): Promise<Result<ExecutionResult>> {
  const signal = halted ?? options.signal;
  const turns: Array<() => void> = [];
  const endTurns = (): void => { for (const end of turns) end(); };
  try {
    if (globalChannelMap && NAMES_CHANNEL_MAP.test(script.code)) turns.push(await globalChannelMap.turns.take({ signal }));
    if (globalMap && NAMES_GLOBAL_MAP.test(script.code)) turns.push(await globalMap.turns.take({ signal, limitMs: GLOBAL_MAP_TURN_MS }));
    if (halted?.aborted) return await tryCatch(() => { throw new Error('The channel was halted before the script ran'); });
    const channelBefore = globalChannelMap?.toRecord();
    const globalBefore = globalMap?.toRecord();
    const result = await sandbox.execute(script, {
      ...context,
      ...(channelBefore ? { globalChannelMap: channelBefore } : {}),
      ...(globalBefore ? { globalMap: globalBefore } : {}),
    }, { ...options, onIo: endTurns });
    if (result.ok) {
      const { mapUpdates } = result.value;
      if (channelBefore) globalChannelMap?.applyChanges(channelBefore, mapUpdates.globalChannelMap);
      if (globalBefore) globalMap?.applyChanges(globalBefore, mapUpdates.globalMap);
    }
    return result;
  } finally {
    endTurns();
  }
}
