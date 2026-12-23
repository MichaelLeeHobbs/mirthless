// Runs the scripts a channel has outside its pipeline: deploy, undeploy and those of its JavaScript connectors.

import {
  diffMap, isRefusedCall, parseForSandbox, reportUnsaved, runWithSharedMaps, ScriptRunLog,
  type CompiledScript, type DataTypeOptions, type DestinationMaps, type ExecutionResult, type GlobalChannelMap, type GlobalMapProxy,
  type MessageStore, type PipelineConfig, type SandboxExecutor, type ScriptLogSink, type TypedText,
} from '@galvanigraph/engine';
import { UnsendableError, type DestScriptRunner } from '@galvanigraph/connectors';
import { tryCatch, type Result } from 'stderr-lib';
import type { ChannelProgram, DestinationScript } from './channel-program.js';

const NAME = 'JavaScript destination';

/** The maps a channel's own scripts (deploy, undeploy, JavaScript connectors) share with its pipeline. */
export interface ChannelMaps {
  readonly gcm: GlobalChannelMap;
  readonly globalMap: GlobalMapProxy;
  readonly configMap: Readonly<Record<string, unknown>>;
}

export interface ScriptChannel {
  readonly id: string;
  readonly name: string;
  readonly scriptTimeoutSeconds: number;
}

/** What a deploy, JavaScript Reader or JavaScript Writer script runs on. */
export interface ChannelScriptInput {
  /** The raw text (`rawData`). */
  readonly content: string;
  /** The message as `msg`; the raw text when absent. */
  readonly msg?: unknown;
  readonly maps?: DestinationMaps;
  readonly halted?: AbortSignal;
}

const NO_MAPS: DestinationMaps = { channelMap: {}, connectorMap: {}, responseMap: {} };

/** The raw text when it does not parse, as the pipeline falls back. */
export function parsedOrRaw(content: string, dataType: string, options?: DataTypeOptions): unknown {
  try {
    return parseForSandbox(content, dataType, options);
  } catch {
    return content;
  }
}

/** By `metaDataId`: the data type of what each destination sends. */
export type SentAs = ReadonlyMap<number, Pick<TypedText, 'dataType' | 'options'>>;

/** What the source hands on, and what each destination sends in its place. */
export function sentTypes({ pipeline }: ChannelProgram): { readonly routedAs: Pick<TypedText, 'dataType' | 'options'>; readonly sentAs: SentAs } {
  const routedAs = pipeline.outboundTemplate ?? { dataType: pipeline.dataType, options: pipeline.dataTypeOptions };
  return { routedAs, sentAs: new Map(pipeline.destinations.map((d) => [d.metaDataId, d.outboundTemplate ?? routedAs])) };
}

/**
 * Changes the script makes to the global and global channel maps are kept,
 * key by key, as they are for pipeline scripts.
 */
export async function runChannelScript(
  sandbox: SandboxExecutor,
  script: CompiledScript,
  channel: ScriptChannel,
  maps: ChannelMaps,
  input: ChannelScriptInput,
  extras: Readonly<Record<string, unknown>>,
  log: ScriptLogSink,
): Promise<Result<ExecutionResult>> {
  const msg = input.msg ?? input.content;
  const context = {
    msg, tmp: msg, rawData: input.content,
    sourceMap: {}, ...(input.maps ?? NO_MAPS),
    configMap: maps.configMap,
    extras: { channelId: channel.id, channelName: channel.name, ...extras },
  };
  return runWithSharedMaps(
    sandbox, script, context, { timeout: channel.scriptTimeoutSeconds * 1_000, channelId: channel.id, log },
    { globalChannelMap: maps.gcm, globalMap: maps.globalMap, halted: input.halted },
  );
}

export interface DestinationScriptRun {
  readonly sandbox: SandboxExecutor;
  readonly channel: ScriptChannel;
  readonly maps: ChannelMaps;
  readonly store: MessageStore;
  readonly sentAs: SentAs;
  readonly scriptLog?: PipelineConfig['scriptLog'];
  readonly onStoreFailure?: PipelineConfig['onStoreFailure'];
}

/** What a JavaScript destination runs its script with. */
export function destinationScriptRunner({ script, reads }: DestinationScript, { sandbox, channel, maps, store, sentAs, scriptLog, onStoreFailure }: DestinationScriptRun): DestScriptRunner {
  return async (_script, content, connectorMessage, halted) => {
    // The script sees the message as every other stage does: parsed for its
    // data type, with what earlier stages put in the maps.
    const { maps: kept, ...shown } = connectorMessage;
    const { messageId, metaDataId } = connectorMessage;
    if (kept === undefined && reads.length > 0) {
      return tryCatch(() => { throw new UnsendableError(`the script uses the message's maps (${reads.join(', ')}), and they were not kept when the message was routed`); });
    }
    const own = kept ?? NO_MAPS;
    const log = new ScriptRunLog(NAME, scriptLog?.({ channelId: channel.id, messageId, metaDataId, script: NAME }));
    const execResult = await runChannelScript(sandbox, script, channel, maps, {
      content,
      msg: parsedOrRaw(content, connectorMessage.dataType, sentAs.get(metaDataId)?.options),
      maps: own,
      halted,
    }, { connectorMessage: shown }, log);
    const run = log.run();
    if (run !== null && store.storeScriptLog) {
      await reportUnsaved([store.storeScriptLog(channel.id, messageId, metaDataId, run)], { channelId: channel.id, messageId, metaDataId, what: 'what a script logged' }, onStoreFailure);
    }
    // Refused again at each retry, it would hold the queue for good (D-468).
    if (!execResult.ok && isRefusedCall(execResult.error)) return tryCatch(() => { throw new UnsendableError(execResult.error.message); });
    if (!execResult.ok) return execResult;
    const { returnValue, mapUpdates } = execResult.value;
    const mapChanges = {
      channelMap: diffMap(own.channelMap, mapUpdates.channelMap),
      connectorMap: diffMap(own.connectorMap, mapUpdates.connectorMap),
      responseMap: diffMap(own.responseMap, mapUpdates.responseMap),
    };
    return { ok: true as const, value: { returned: returnValue, mapChanges }, error: null };
  };
}
