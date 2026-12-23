// The maps that outlive a message. A script gets a copy and what it changed is written back when it
// ends, so of two scripts that run beside each other and count in a map, one would lose its count.

import type { Result } from '@galvanigraph/core-util';
import type { SandboxContext } from '../sandbox/sandbox-context.js';
import type { CompiledScript, ExecutionOptions, ExecutionResult, SandboxExecutor } from '../sandbox/sandbox-executor.js';
import type { GlobalChannelMap } from './global-channel-map.js';
import type { GlobalMapProxy } from './global-map-proxy.js';

export interface SharedMaps {
  readonly globalChannelMap?: GlobalChannelMap | undefined;
  readonly globalMap?: GlobalMapProxy | undefined;
}

/**
 * How long a script may keep the scripts of other channels waiting for the global map. The global
 * channel map needs no such limit: only its own channel waits for it.
 */
export const GLOBAL_MAP_TURN_MS = 1_000;

// By the text, so a name in a comment counts too. `$('key')` only reads, but a script that writes
// what it read names the map.
const NAMES_CHANNEL_MAP = /(?:\$gc|globalChannelMap)(?![\w$])/;
const NAMES_GLOBAL_MAP = /(?:\$g|globalMap)(?![\w$])/;

/**
 * Runs a script on the maps as they are when its turn comes. The turn ends with the script, or when
 * it first waits for a call: the script it calls may use the same map.
 */
export async function runWithSharedMaps(
  sandbox: SandboxExecutor, script: CompiledScript, context: SandboxContext, options: ExecutionOptions,
  { globalChannelMap, globalMap }: SharedMaps,
): Promise<Result<ExecutionResult>> {
  const { signal } = options;
  const turns: Array<() => void> = [];
  const endTurns = (): void => { for (const end of turns) end(); };
  try {
    if (globalChannelMap && NAMES_CHANNEL_MAP.test(script.code)) turns.push(await globalChannelMap.turns.take({ signal }));
    if (globalMap && NAMES_GLOBAL_MAP.test(script.code)) turns.push(await globalMap.turns.take({ signal, limitMs: GLOBAL_MAP_TURN_MS }));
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
