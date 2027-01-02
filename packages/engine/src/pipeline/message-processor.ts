import { charsetFlag, halfCharacter, loneSurrogate, tryCatch, type Result } from '@galvanigraph/core-util';
import { CONTENT_TYPE, type ScriptLogRun } from '@galvanigraph/core-models';
import type { SandboxExecutor, CompiledScript, ExecutionOptions, ExecutionResult } from '../sandbox/sandbox-executor.js';
import type { SandboxContext } from '../sandbox/sandbox-context.js';
import { createSandboxContext } from '../sandbox/sandbox-context.js';
import { scriptReturnText } from '../sandbox/sandbox-value.js';
import { ScriptRunLog, type ScriptLogSink, type ScriptRunAt } from '../sandbox/script-run-log.js';
import type { ChannelErrorEvent, RaisedErrorType } from '../alerts/alert-evaluator.js';
import type { GlobalChannelMap } from '../runtime/global-channel-map.js';
import { applyMapChanges, makeChanges, type MapChanges } from '../runtime/map-diff.js';
import type { GlobalMapProxy } from '../runtime/global-map-proxy.js';
import { runWithSharedMaps } from '../runtime/shared-maps.js';
import { MessageText } from '../sandbox/script-input.js';
import { DestinationSet } from './destination-set.js';
import { parseForSandbox, responseDataTypeOptions, serializeFromSandbox, serializeTransformed, type DataTypeOptions, type TypedText } from './data-type-handler.js';
import { parseFailureReason } from './parse-failure.js';
import { mergeVariables, renderDestinationTemplate } from './destination-template.js';
import { parseStoredMaps, parseStoredVariables, type DestinationMaps } from './stored-variables.js';
import { answerEntry } from './answer-fault.js';
import { reportUnsaved } from './report-unsaved.js';
import { sendFailureReason } from './send-failure.js';

export interface ChannelScripts {
  readonly preprocessor?: CompiledScript;
  readonly postprocessor?: CompiledScript;
  readonly sourceFilter?: CompiledScript;
  readonly sourceTransformer?: CompiledScript;
  readonly globalPreprocessor?: CompiledScript;
  readonly globalPostprocessor?: CompiledScript;
  readonly deploy?: CompiledScript;
  readonly undeploy?: CompiledScript;
  readonly globalDeploy?: CompiledScript;
  readonly globalUndeploy?: CompiledScript;
}

export interface DestinationScripts {
  readonly filter?: CompiledScript;
  readonly transformer?: CompiledScript;
  readonly responseTransformer?: CompiledScript;
  /** The globals it names that hold the message's maps. Without one, nothing is stored for it. */
  readonly responseTransformerReads?: readonly string[];
}

export interface DestinationConfig {
  readonly metaDataId: number;
  readonly name: string;
  readonly enabled: boolean;
  readonly scripts: DestinationScripts;
  /**
   * NEVER — send directly, mark ERROR on failure.
   * ALWAYS — always enqueue (the queue consumer delivers + retries).
   * ON_FAILURE — try a direct send, unless an earlier message waits on the queue; enqueue for retry if it fails.
   */
  readonly queueMode: 'NEVER' | 'ON_FAILURE' | 'ALWAYS';
  /** The queue goes on past a message that fails, so ON_FAILURE keeps no order either: nothing waits behind it. */
  readonly rotateQueue?: boolean | undefined;
  /** Run after the preceding destination finishes instead of in parallel with it (default false). */
  readonly waitForPrevious?: boolean | undefined;
  /** Sent instead of the transformed message, with `${...}` references filled. */
  readonly template?: string | undefined;
  /** See `PipelineConfig.outboundTemplate`. */
  readonly outboundTemplate?: TypedText | undefined;
  /** Its connector runs a script, which gets the maps of the message apart, as every other script does (D-544). */
  readonly runsScript?: boolean | undefined;
}

export function groupDestinationChains(
  destinations: readonly DestinationConfig[],
): ReadonlyArray<readonly DestinationConfig[]> {
  const chains: DestinationConfig[][] = [];
  for (const dest of destinations) {
    const current = chains[chains.length - 1];
    if (dest.waitForPrevious && current) {
      current.push(dest);
    } else {
      chains.push([dest]);
    }
  }
  return chains;
}

/** Runs the destination's response transformer, if it has one, on what a delivery after the pipeline was answered. */
export type TransformResponse = (messageId: number, metaDataId: number, delivered: DestinationResponse, signal: AbortSignal) => Promise<void>;

/** Limits how long the send may take; the signal is only a halt's. */
export type SendToDestination = (
  metaDataId: number,
  messageId: number,
  content: string,
  signal: AbortSignal,
  correlationId?: string,
  variables?: Readonly<Record<string, unknown>>,
  /** Only from the pipeline, for a destination that runs a script. A later send reads them from the store. */
  maps?: DestinationMaps,
) => Promise<Result<DestinationResponse>>;

/** The message variables that sending this content to the destination looks up. */
export type VariablesUsed = (metaDataId: number, messageId: number, content: string) => readonly string[];

export interface DestinationResponse {
  readonly status: 'SENT' | 'ERROR';
  readonly content: string;
  readonly errorMessage?: string;
  /** Why `content` may not be what the partner answered. Holds none of the content (D-514). */
  readonly charsetError?: string;
  /** Of a SENT over HTTP: the status and the headers of the answer (D-582). */
  readonly statusCode?: number;
  readonly headers?: Readonly<Record<string, string | readonly string[]>>;
  /** Sending it again would do harm or cannot help: no queue sends it again (D-393, D-401). */
  readonly final?: true;
  /** Of an ERROR without content: the partner did answer, so its earlier answer is no longer the latest (D-557). */
  readonly answered?: true;
  /** Of a SENT: what the destination's own script changed in the message's maps (D-544). */
  readonly mapChanges?: MessageMapChanges;
}

export interface MessageMapChanges {
  readonly channelMap: MapChanges;
  readonly connectorMap: MapChanges;
  readonly responseMap: MapChanges;
}

export interface ContentRow {
  readonly metaDataId: number;
  readonly contentType: number;
  readonly content: string;
  readonly dataType: string;
}

export interface MessageStore {
  createMessage(channelId: string, serverId: string, correlationId?: string): Promise<Result<{ messageId: number; correlationId: string }>>;
  createConnectorMessage(channelId: string, messageId: number, metaDataId: number, name: string, status: string): Promise<Result<void>>;
  updateConnectorMessageStatus(channelId: string, messageId: number, metaDataId: number, status: string, errorCode?: number): Promise<Result<void>>;
  storeContent(channelId: string, messageId: number, metaDataId: number, contentType: number, content: string, dataType: string): Promise<Result<void>>;
  markProcessed(channelId: string, messageId: number): Promise<Result<void>>;
  enqueue(channelId: string, messageId: number, metaDataId: number): Promise<Result<void>>;
  /**
   * Queues the message if an earlier one waits for the destination or is being sent from its queue, and
   * says whether it did. In one step, or the queue could empty between the look and the write (D-469).
   */
  enqueueBehind(channelId: string, messageId: number, metaDataId: number): Promise<Result<boolean>>;
  loadContent(channelId: string, messageId: number, metaDataId: number, contentType: number): Promise<Result<string | null>>;
  /** `rotate`: least-attempted messages first, so a message that keeps failing goes to the back. */
  dequeue(channelId: string, metaDataId: number, batchSize: number, rotate?: boolean): Promise<Result<readonly unknown[]>>;
  release(channelId: string, messageId: number, metaDataId: number, newStatus: string): Promise<Result<void>>;
  incrementStats(channelId: string, metaDataId: number, serverId: string, field: 'received' | 'filtered' | 'sent' | 'errored'): Promise<Result<void>>;
  storeAttachment?(channelId: string, messageId: number, attachmentId: string, mimeType: string, content: string, size: number): Promise<Result<void>>;
  /** Drops what an earlier attempt or answer left. */
  removeContent?(channelId: string, messageId: number, metaDataId: number, ...contentTypes: readonly number[]): Promise<Result<void>>;
  storeCustomMetadata?(channelId: string, messageId: number, metaDataId: number, metadata: Readonly<Record<string, unknown>>): Promise<Result<void>>;
  /** Adds to what the connector's scripts logged before. */
  storeScriptLog?(channelId: string, messageId: number, metaDataId: number, run: ScriptLogRun): Promise<Result<void>>;

  /**
   * Message, source connector, content rows and stats in one round-trip; without it the pipeline makes individual calls.
   * With a `handOff`, the same statement records the new message on the sending channel's message.
   */
  initializeMessage?(
    channelId: string, serverId: string, connectorName: string,
    contentRows: readonly ContentRow[], correlationId?: string, origin?: MessageOrigin,
  ): Promise<Result<{ messageId: number; correlationId: string }>>;

  /**
   * The final status of the source, its count and the processed mark: all of them or none, in one round-trip.
   * Recovery looks at no message that is marked, so a mark without the status would stay so (#947).
   */
  finalizeMessage?(
    channelId: string, messageId: number, serverId: string, status: FinalStatus,
  ): Promise<Result<void>>;

  /**
   * Applies the channel's removeContentOnCompletion / removeAttachmentsOnCompletion
   * policy. Called only when no destination errored or is still queued, so it never
   * races the queue consumer or destroys content needed to investigate a failure.
   */
  removeCompletedContent?(channelId: string, messageId: number): Promise<Result<void>>;

  /**
   * Called by a queue consumer after it delivers a queued message. Applies the
   * same removal policy only if every destination has now finished without an
   * error: the consumer sees one destination and cannot tell; the store can.
   */
  removeContentIfDelivered?(channelId: string, messageId: number): Promise<Result<void>>;

  /**
   * Optional: true when every connector of the message (the source and each
   * destination) is SENT or FILTERED. Settles whether a message with a queued
   * destination has finished, whichever of the pipeline and the queue consumer
   * gets there last.
   */
  isFullyDelivered?(channelId: string, messageId: number): Promise<Result<boolean>>;
}

/** A message to store and run later. */
export interface NewMessage {
  readonly contentRows: readonly ContentRow[];
  readonly correlationId?: string | undefined;
  readonly origin?: MessageOrigin | undefined;
}

export interface ReceiptStore {
  /** Stores all of them or none, in their order. */
  receiveMessages(channelId: string, serverId: string, received: readonly NewMessage[]): Promise<Result<readonly ReceivedMessage[]>>;
}

/** What is stored of a message before anything runs. */
export function receivedContent(rawContent: string, sourceMap: Readonly<Record<string, unknown>>, dataType: string): readonly ContentRow[] {
  return [
    { metaDataId: 0, contentType: CONTENT_TYPE.RAW, content: rawContent, dataType },
    { metaDataId: 0, contentType: CONTENT_TYPE.SOURCE_MAP, content: JSON.stringify(sourceMap), dataType: 'JSON' },
  ];
}

export interface PipelineInput {
  readonly rawContent: string;
  readonly sourceMap: Readonly<Record<string, unknown>>;
  /** Reuses an existing cross-channel correlation chain. */
  readonly correlationId?: string | undefined;
  /** A message in the store to run again, left as it was when it was received, instead of creating one. */
  readonly received?: ReceivedMessage | undefined;
  /** Called once a new message is in the store, before any script or destination runs. */
  readonly onStored?: ((messageId: number) => void) | undefined;
  readonly origin?: MessageOrigin | undefined;
  /** The names `ProcessedMessage.variables` is to have. */
  readonly variablesWanted?: readonly string[] | undefined;
}

export interface MessageOrigin {
  /** The Channel Writer send the message comes from (D-403). */
  readonly handOff?: HandOff | undefined;
  /** The message of this channel that it runs again: the first of them, when it runs one that was a reprocess itself. */
  readonly originalMessageId?: number | undefined;
  /** What asks for that, when it is a reprocess job (D-680). */
  readonly jobItem?: JobItem | undefined;
}

export interface JobItem {
  readonly jobId: string;
  readonly position: number;
}

/** A destination of another channel's message that hands this message on. */
export interface HandOff {
  readonly channelId: string;
  readonly messageId: number;
  readonly metaDataId: number;
}

export interface ReceivedMessage {
  readonly messageId: number;
  readonly correlationId: string;
}

export type FinalStatus = 'SENT' | 'FILTERED' | 'ERROR';

export interface ProcessedMessage {
  readonly messageId: number;
  readonly correlationId: string;
  readonly status: FinalStatus;
  /**
   * Where an ERROR happened. SOURCE: before routing (invalid content, or a
   * preprocessor, source filter or source transformer failed), so nothing was
   * sent. DESTINATION: the source accepted the message and a destination or
   * postprocessor failed afterwards. Absent unless status is ERROR.
   */
  readonly errorStage?: 'SOURCE' | 'DESTINATION';
  readonly response?: string;
  /** Of the destination's answer that `response` is, or was before its response transformer. */
  readonly charsetError?: string;
  readonly destinationResults: readonly DestinationResult[];
  /**
   * True when a queued destination had not delivered the message by the time
   * the pipeline finished. Absent otherwise.
   */
  readonly queued?: true;
  /** What the script maps hold in the end of the names its source asked for. Absent when it asked for none. */
  readonly variables?: Readonly<Record<string, unknown>>;
}

export interface DestinationResult {
  readonly metaDataId: number;
  readonly status: 'SENT' | 'FILTERED' | 'QUEUED' | 'ERROR';
  readonly response?: string;
  readonly charsetError?: string;
  /** Of a script that failed; a failed send has none. */
  readonly errorType?: RaisedErrorType;
}

export type AlertEventHandler = (event: ChannelErrorEvent) => Promise<void>;

export interface StageTiming {
  readonly stage: string;
  readonly durationMs: number;
}

/** Called once per message. */
export type TimingCallback = (messageId: number, totalMs: number, stages: readonly StageTiming[]) => void;

export interface PipelineConfig {
  readonly channelId: string;
  readonly serverId: string;
  readonly dataType: string;
  readonly dataTypeOptions?: DataTypeOptions | undefined;
  readonly scripts: ChannelScripts;
  /**
   * What `tmp` is when the source filter and transformer start. The transformer then sends `tmp`, not `msg`,
   * and what follows reads the message in the data type of the template. It needs a transformer script (D-521).
   */
  readonly outboundTemplate?: TypedText | undefined;
  readonly destinations: readonly DestinationConfig[];
  readonly scriptTimeoutMs?: number | undefined;
  readonly globalChannelMap?: GlobalChannelMap | undefined;
  readonly globalMapProxy?: GlobalMapProxy | undefined;
  readonly configMap?: Readonly<Record<string, unknown>> | undefined;
  readonly onError?: AlertEventHandler | undefined;
  readonly onTiming?: TimingCallback | undefined;
  /** For the log: a message store write failed. The message was failed for it where that was still possible. */
  readonly onStoreFailure?: ((failure: StoreFailure) => void) | undefined;
  /** For the log: a message store read failed, and the message was not failed for it. */
  readonly onReadFailure?: ((failure: StoreReadFailure) => void) | undefined;
  /** For the log: the message had ended, and what the pipeline does after that threw. */
  readonly onFailureAfterEnd?: ((failure: { readonly channelId: string; readonly messageId: number; readonly error: unknown }) => void) | undefined;
  /** Absent: the first destination that returned a response. */
  readonly responseSource?: ResponseSource | undefined;
  /** Absent: no destination uses any. */
  readonly variablesUsed?: VariablesUsed | undefined;
  /** For the server log: where what a script logs goes besides the message. */
  readonly scriptLog?: ((at: ScriptRunAt) => ScriptLogSink) | undefined;
  /** Filled after the source transformer. */
  readonly metadataColumns?: readonly MetadataColumnConfig[] | undefined;
}

/** `mapping` names a map variable, looked up in the connector, channel and source maps in that order, as Mirth does. */
export interface MetadataColumnConfig {
  readonly name: string;
  readonly dataType: string;
  readonly mapping: string;
}

export type ResponseSource =
  | { readonly kind: 'NONE' }
  | { readonly kind: 'POSTPROCESSOR' }
  | { readonly kind: 'DESTINATION'; readonly destinationName: string };

export interface StoreFailure {
  readonly channelId: string;
  readonly messageId: number;
  /** 0 for the source, otherwise the destination. */
  readonly metaDataId: number;
  /** In words a log reader can act on. */
  readonly what: string;
  readonly error: Error;
}

export interface StoreReadFailure {
  readonly channelId: string;
  /** Absent when it was not for one destination. */
  readonly metaDataId?: number | undefined;
  /** Absent when it was a queue. */
  readonly messageId?: number | undefined;
  readonly errorMessage: string;
  /** What `errorMessage` tells of. */
  readonly error: unknown;
}

/** The connector a script runs for, and the script's name for a reader. */
interface RunFor {
  readonly messageId: number;
  readonly metaDataId: number;
  readonly script: string;
}

/** What a script gets besides the message and its maps. */
interface RunWith {
  readonly extras?: Readonly<Record<string, unknown>> | undefined;
  readonly outboundTemplate?: TypedText | undefined;
}

/** Of the stages that run a script; any other is the connector's. */
const SCRIPT_ERROR_TYPE: Readonly<Partial<Record<string, RaisedErrorType>>> = {
  globalPreprocessor: 'PREPROCESSOR_SCRIPT',
  preprocessor: 'PREPROCESSOR_SCRIPT',
  sourceFilter: 'SOURCE_FILTER',
  sourceTransformer: 'SOURCE_TRANSFORMER',
  destinationFilter: 'DESTINATION_FILTER',
  destinationTransformer: 'DESTINATION_TRANSFORMER',
};

/** The count of the source that each final status adds to. */
export const FINAL_STAT = { SENT: 'sent', FILTERED: 'filtered', ERROR: 'errored' } as const satisfies Record<FinalStatus, string>;

/** What the destinations of a chain share. */
interface ChainMaps {
  readonly channelMap: Record<string, unknown>;
  readonly responseMap: Record<string, unknown>;
}

interface PipelineMapState extends ChainMaps {
  /** Scoped to one connector: the source, or a single destination. */
  readonly connectorMap: Record<string, unknown>;
}

function changeMaps(maps: PipelineMapState, changes: MessageMapChanges | undefined): void {
  if (!changes) return;
  makeChanges(maps.channelMap, changes.channelMap);
  makeChanges(maps.connectorMap, changes.connectorMap);
  makeChanges(maps.responseMap, changes.responseMap);
}

/**
 * A boolean return (the filter-style `return true`) is a common mistake that must
 * not overwrite the message with the string "true". Boolean and empty returns
 * fall back to the (possibly mutated) `msg` variable.
 */
function scriptReplacement(returnValue: unknown, msg: unknown): unknown {
  if (returnValue != null && typeof returnValue !== 'boolean') return returnValue;
  return msg;
}

/** A column with no value, or a NUMBER that is not a number, is left out. */
export function metadataValues(
  columns: readonly MetadataColumnConfig[],
  maps: readonly Readonly<Record<string, unknown>>[],
): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const column of columns) {
    const raw = maps.map((m) => m[column.mapping]).find((v) => v !== undefined && v !== null);
    if (raw === undefined) continue;
    const value = column.dataType === 'NUMBER' ? numberValue(raw)
      : column.dataType === 'BOOLEAN' ? (raw === true || String(raw).toLowerCase() === 'true')
        : typeof raw === 'object' ? JSON.stringify(raw) : String(raw);
    if (value === undefined) continue;
    values[column.name] = value;
  }
  return values;
}

function numberValue(raw: unknown): number | undefined {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : undefined;
  if (typeof raw !== 'string' || raw.trim() === '') return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

export class MessageProcessor {
  private readonly sandbox: SandboxExecutor;
  private readonly store: MessageStore;
  private readonly sendFn: SendToDestination;
  private readonly config: PipelineConfig;
  private readonly execOptions: ExecutionOptions;

  constructor(
    sandbox: SandboxExecutor,
    store: MessageStore,
    sendFn: SendToDestination,
    config: PipelineConfig,
    execOptions: ExecutionOptions,
  ) {
    this.sandbox = sandbox;
    this.store = store;
    this.sendFn = sendFn;
    this.config = config;
    this.execOptions = {
      ...execOptions,
      channelId: config.channelId,
      ...(config.scriptTimeoutMs ? { timeout: config.scriptTimeoutMs } : {}),
    };
  }

  async processMessage(
    input: PipelineInput,
    signal: AbortSignal,
  ): Promise<Result<ProcessedMessage>> {
    const mapState: PipelineMapState = { channelMap: {}, responseMap: {}, connectorMap: {} };
    const processed = await this.runMessage(input, signal, mapState);
    const { variablesWanted: wanted } = input;
    if (!processed.ok || wanted === undefined) return processed;
    // Mirth's order for a reader's update statement, and not the one of a destination (D-516).
    const held = mergeVariables([
      mapState.responseMap, mapState.channelMap, mapState.connectorMap,
      this.config.globalChannelMap?.toRecord() ?? {}, this.config.globalMapProxy?.toRecord() ?? {}, this.config.configMap ?? {},
    ]);
    const variables = Object.fromEntries(wanted.filter((name) => Object.hasOwn(held, name)).map((name) => [name, held[name]]));
    return { ...processed, value: { ...processed.value, variables } };
  }

  private async runMessage(
    input: PipelineInput,
    signal: AbortSignal,
    mapState: PipelineMapState,
  ): Promise<Result<ProcessedMessage>> {
    return tryCatch(async () => {
      const { channelId, dataType } = this.config;
      const timing = this.config.onTiming;

      const stages: StageTiming[] = [];
      let lastMark = timing ? performance.now() : 0;
      const mark = (stage: string): void => {
        if (!timing) return;
        const now = performance.now();
        stages.push({ stage, durationMs: Math.round((now - lastMark) * 100) / 100 });
        lastMark = now;
      };

      const { messageId, correlationId } = input.received ?? await this.createMessage(input);
      mark('initialize');
      let ended: ProcessedMessage | undefined;

      // From here the message exists in the store. Whatever goes wrong below must
      // leave it finished with an ERROR status, never sitting in RECEIVED where a
      // polling source would read the same input again and recovery would retry it
      // on every deploy.
      try {
      input.onStored?.(messageId);
      let message: TypedText = { content: input.rawContent, dataType, options: this.config.dataTypeOptions };

      const failSource = async (stage: string, errMsg: string, alertText: string): Promise<ProcessedMessage> => {
        await this.recordSourceError(messageId, errMsg);
        ended = { messageId, correlationId, status: 'ERROR' as const, errorStage: 'SOURCE' as const, destinationResults: [] };
        mark(stage);
        if (this.config.onError) {
          await this.config.onError({ channelId, errorTypes: [SCRIPT_ERROR_TYPE[stage] ?? 'SOURCE_CONNECTOR'], errorMessage: alertText, timestamp: Date.now() });
        }
        if (timing) timing(messageId, stages.reduce((s, t) => s + t.durationMs, 0), stages);
        return ended;
      };
      const errorOut = (stage: string, errMsg: string): Promise<ProcessedMessage> =>
        failSource(stage, errMsg, `Script error in ${stage}: ${errMsg}`);
      const unsaved = (stage: string, what: string, error: Error): Promise<ProcessedMessage> => {
        this.config.onStoreFailure?.({ channelId, messageId, metaDataId: 0, what, error });
        return errorOut(stage, error.message);
      };

      // A preprocessor may repair it, so it is refused only if it does not parse after them either.
      const invalid = this.whyInvalid(message.content);
      const preprocessorFailed = (stage: string, errMsg: string): Promise<ProcessedMessage> =>
        errorOut(stage, invalid === null ? errMsg : `${errMsg} (as received: ${invalid})`);

      if (this.config.scripts.globalPreprocessor) {
        const gpreResult = await this.rewrite(
          { messageId, metaDataId: 0, script: 'Global preprocessor' }, this.config.scripts.globalPreprocessor, message, input, signal, mapState,
        );
        if (!gpreResult.ok) return await preprocessorFailed('globalPreprocessor', gpreResult.error.message);
        message = { ...message, content: gpreResult.value ?? message.content };
        mark('globalPreprocessor');
      }

      if (this.config.scripts.preprocessor) {
        const preResult = await this.rewrite(
          { messageId, metaDataId: 0, script: 'Preprocessor' }, this.config.scripts.preprocessor, message, input, signal, mapState,
        );
        if (!preResult.ok) return await preprocessorFailed('preprocessor', preResult.error.message);
        message = { ...message, content: preResult.value ?? message.content };
        mark('preprocessor');
      }

      const stillInvalid = invalid === null ? null : this.whyInvalid(message.content);
      if (stillInvalid !== null) return await failSource('parseInbound', stillInvalid, stillInvalid);

      const destSet = new DestinationSet(this.config.destinations);
      const { outboundTemplate } = this.config;
      const sourceWith: RunWith = { extras: { destinationSet: destSet }, outboundTemplate };

      if (this.config.scripts.sourceFilter) {
        const filterResult = await this.runScript(
          { messageId, metaDataId: 0, script: 'Source filter' }, this.config.scripts.sourceFilter, message, input, signal, mapState, sourceWith,
        );
        if (!filterResult.ok) return await errorOut('sourceFilter', filterResult.error.message);
        mark('sourceFilter');
        if (filterResult.value.returnValue !== true) {
          await this.finish(messageId, 'FILTERED', 'the FILTERED status of a message');
          ended = { messageId, correlationId, status: 'FILTERED' as const, destinationResults: [] };
          mark('filterFinalize');
          if (timing) timing(messageId, stages.reduce((s, t) => s + t.durationMs, 0), stages);
          return ended;
        }
      }

      if (this.config.scripts.sourceTransformer) {
        const txResult = await this.rewrite(
          { messageId, metaDataId: 0, script: 'Source transformer' }, this.config.scripts.sourceTransformer, message, input, signal, mapState, sourceWith,
        );
        if (!txResult.ok) return await errorOut('sourceTransformer', txResult.error.message);
        message = { ...(outboundTemplate ?? message), content: txResult.value ?? '' };
        mark('sourceTransformer');
      }

      // Every destination row must exist before the source is marked TRANSFORMED:
      // recovery reads TRANSFORMED as "routing began", so a destination later in a
      // waitForPrevious chain would otherwise be missing after a crash and never
      // be delivered. Nothing has been sent yet, so a failure here fails cleanly.
      const activeIds = destSet.getActiveMetaDataIds();
      const activeDests = this.config.destinations
        .filter((d) => d.enabled && (!activeIds || activeIds.has(d.metaDataId)));
      const prepared = await Promise.all([
        // First: it throws on a value it cannot read, and writes begun before it would go on behind the failed message.
        this.storeSourceMetadata(messageId, mapState, input.sourceMap),
        this.config.scripts.sourceTransformer
          ? this.store.storeContent(channelId, messageId, 0, CONTENT_TYPE.TRANSFORMED, message.content, message.dataType)
          : Promise.resolve({ ok: true as const, value: undefined, error: null }),
        ...activeDests.map((d) => this.store.createConnectorMessage(channelId, messageId, d.metaDataId, d.name, 'RECEIVED')),
      ]);
      const notPrepared = prepared.find((r) => !r.ok);
      if (notPrepared && !notPrepared.ok) return await unsaved('prepareDestinations', 'what a message is to be sent from', notPrepared.error);
      const routed = await this.store.updateConnectorMessageStatus(channelId, messageId, 0, 'TRANSFORMED');
      if (!routed.ok) return await unsaved('storeTransformed', 'the TRANSFORMED status of a message', routed.error);
      mark('storeTransformed');

      const destResults = await this.routeToDestinations(
        messageId, message, input, signal, mapState, activeDests, correlationId,
      );
      mark('destinations');

      const destHasError = destResults.some((r) => r.status === 'ERROR');
      // Both postprocessors can fail for one message. Their errors are stored
      // together: the store keeps one error text per connector message.
      const postErrors: string[] = [];

      let postprocessorResponse: string | undefined;
      if (this.config.scripts.postprocessor) {
        const postResult = await this.runScript(
          { messageId, metaDataId: 0, script: 'Postprocessor' }, this.config.scripts.postprocessor, message, input, signal, mapState,
        );
        if (!postResult.ok) {
          postErrors.push(`Script error in postprocessor: ${postResult.error.message}`);
        } else {
          postprocessorResponse = scriptReturnText(postResult.value.returnValue);
        }
        mark('postprocessor');
      }

      if (this.config.scripts.globalPostprocessor) {
        const gpostResult = await this.runScript(
          { messageId, metaDataId: 0, script: 'Global postprocessor' }, this.config.scripts.globalPostprocessor, message, input, signal, mapState,
        );
        if (!gpostResult.ok) {
          postErrors.push(`Script error in globalPostprocessor: ${gpostResult.error.message}`);
        }
        mark('globalPostprocessor');
      }

      const postprocessorFailed = postErrors.length > 0;
      if (postprocessorFailed) await this.storeAndAlertPostError(messageId, postErrors.join('\n'));
      const hasError = destHasError || postprocessorFailed;

      // Never record the source as SENT when a destination or postprocessor
      // failed: that would overcount throughput and hide failures.
      const hasQueued = destResults.some((r) => r.status === 'QUEUED');
      const firstResponse = this.pickResponse(destResults, postprocessorResponse);
      const result: ProcessedMessage = {
        messageId,
        correlationId,
        status: hasError ? 'ERROR' as const : 'SENT' as const,
        ...(hasError ? { errorStage: 'DESTINATION' as const } : {}),
        destinationResults: destResults,
        ...(firstResponse?.response ? { response: firstResponse.response, ...charsetFlag(firstResponse) } : {}),
      };
      await this.finish(messageId, result.status, 'the final message status');
      ended = { ...result, ...(hasQueued ? { queued: true as const } : {}) };

      // A queued destination may have delivered while the rest of the pipeline
      // ran. Its consumer then saw the message unfinished and left the
      // completion work to us.
      const stillQueued = hasQueued && !(await this.deliveredMeanwhile(messageId));

      // Apply removeContentOnCompletion only when the message is fully done — no
      // errors and nothing still queued (a queued destination needs the stored
      // content to deliver later, and error content must be kept for investigation).
      if (!hasError && !stillQueued && this.store.removeCompletedContent) {
        await this.saved(messageId, 0, 'the removal of the content of a completed message', [this.store.removeCompletedContent(channelId, messageId)]);
      }
      mark('finalize');

      if (timing) {
        timing(messageId, stages.reduce((s, t) => s + t.durationMs, 0), stages);
      }

      if (destHasError && this.config.onError) {
        await this.config.onError({
          channelId,
          errorTypes: [...new Set(destResults.flatMap((r) => (r.status === 'ERROR' ? [r.errorType ?? 'DESTINATION_CONNECTOR'] : [])))],
          errorMessage: `Destination error in message ${String(messageId)}`,
          timestamp: Date.now(),
        });
      }

      return { ...result, ...(stillQueued ? { queued: true as const } : {}) };
      } catch (unexpected) {
        // Ended and counted: a second end would count it again, and could tell a sender to send what was delivered.
        if (ended) {
          this.config.onFailureAfterEnd?.({ channelId, messageId, error: unexpected });
          return ended;
        }
        const reason = unexpected instanceof Error ? unexpected.message : String(unexpected);
        await this.failUnexpected(messageId, reason);
        return { messageId, correlationId, status: 'ERROR' as const, errorStage: 'SOURCE' as const, destinationResults: [] };
      }
    });
  }

  /** Null for content its data type can be read as. */
  private whyInvalid(content: string): string | null {
    try {
      parseForSandbox(content, this.config.dataType, this.config.dataTypeOptions);
      return null;
    } catch (error) {
      return `Invalid ${this.config.dataType}: ${parseFailureReason(error, this.config.dataType)}`;
    }
  }

  private async createMessage(input: PipelineInput): Promise<ReceivedMessage> {
    const { channelId, serverId, dataType } = this.config;
    const contentRows = receivedContent(input.rawContent, input.sourceMap, dataType);
    if (this.store.initializeMessage) {
      const initResult = await this.store.initializeMessage(channelId, serverId, 'Source', contentRows, input.correlationId, input.origin);
      if (!initResult.ok) throw new Error(`Failed to initialize message: ${initResult.error.message}`, { cause: initResult.error });
      return initResult.value;
    }
    const createResult = await this.store.createMessage(channelId, serverId, input.correlationId);
    if (!createResult.ok) throw new Error(`Failed to create message: ${createResult.error.message}`, { cause: createResult.error });
    const { messageId } = createResult.value;
    const initial = await Promise.all([
      this.store.createConnectorMessage(channelId, messageId, 0, 'Source', 'RECEIVED'),
      ...contentRows.map((row) => this.store.storeContent(channelId, messageId, row.metaDataId, row.contentType, row.content, row.dataType)),
      this.store.incrementStats(channelId, 0, serverId, 'received'),
    ]);
    // A message whose raw content was not stored cannot be recovered or
    // reprocessed, so refuse it: the sender gets an error and resends.
    const refused = initial.find((r) => !r.ok);
    if (refused?.error) throw new Error(`Failed to initialize message: ${refused.error.message}`, { cause: refused.error });
    return createResult.value;
  }

  /**
   * Whether the queued destinations of a just-finished message have all
   * delivered already. A store that cannot tell, or a failed check, counts as
   * not delivered: the message's completion then waits for the queue consumer.
   */
  private async deliveredMeanwhile(messageId: number): Promise<boolean> {
    if (!this.store.isFullyDelivered) return false;
    const delivered = await this.store.isFullyDelivered(this.config.channelId, messageId);
    if (delivered.ok) return delivered.value;
    // If the queue already delivered and saw the message unfinished, nobody
    // finishes it, and its content stays. Say so.
    const { channelId } = this.config;
    const errorMessage = `Message ${String(messageId)} has a queued destination, and whether it has delivered could not be read: ` +
      `${delivered.error.message}. If it has, its content is not removed.`;
    this.config.onReadFailure?.({ channelId, messageId, errorMessage, error: delivered.error });
    if (this.config.onError) {
      await this.config.onError({ channelId, errorTypes: ['DESTINATION_CONNECTOR'], errorMessage, timestamp: Date.now() });
    }
    return false;
  }

  /** Finish a message that failed with an error no stage handled. */
  private async failUnexpected(messageId: number, reason: string): Promise<void> {
    const { channelId } = this.config;
    const errorMessage = `Unexpected error while processing: ${reason}`;
    await this.recordSourceError(messageId, errorMessage);
    if (this.config.onError) {
      await this.config.onError({ channelId, errorTypes: ['SOURCE_CONNECTOR'], errorMessage, timestamp: Date.now() });
    }
  }

  private async recordSourceError(messageId: number, reason: string): Promise<void> {
    const { channelId } = this.config;
    // First: a message that is marked processed can be deleted, and what is stored after that outlives it.
    await this.saved(messageId, 0, 'why a message failed', [
      this.store.storeContent(channelId, messageId, 0, CONTENT_TYPE.PROCESSING_ERROR, reason, 'TEXT'),
    ]);
    await this.finish(messageId, 'ERROR', 'the ERROR status of a failed message');
  }

  private finish(messageId: number, status: FinalStatus, what: string): Promise<void> {
    const { channelId, serverId } = this.config;
    return this.saved(messageId, 0, what, [
      this.store.finalizeMessage?.(channelId, messageId, serverId, status) ?? this.finishInSteps(messageId, status),
    ]);
  }

  /** One after the other, and the mark last: none when the status was not saved. */
  private async finishInSteps(messageId: number, status: FinalStatus): Promise<Result<void>> {
    const { channelId, serverId } = this.config;
    const ended = await this.store.updateConnectorMessageStatus(channelId, messageId, 0, status);
    if (!ended.ok) return ended;
    const counted = await this.store.incrementStats(channelId, 0, serverId, FINAL_STAT[status]);
    const marked = await this.store.markProcessed(channelId, messageId);
    return counted.ok ? marked : counted;
  }

  /** The destinations' connector rows must already exist. */
  private async routeToDestinations(
    messageId: number,
    routedMessage: TypedText,
    input: PipelineInput,
    signal: AbortSignal,
    mapState: PipelineMapState,
    active: ReadonlyArray<DestinationConfig>,
    correlationId?: string | undefined,
  ): Promise<readonly DestinationResult[]> {
    const { channelId, serverId } = this.config;

    const processDestination = async (dest: DestinationConfig, chainMaps: ChainMaps): Promise<DestinationResult> => {
      const destMaps: PipelineMapState = {
        ...chainMaps,
        connectorMap: {},
      };
      const { outboundTemplate } = dest;
      let message = routedMessage;

      // A filter script error must fail the destination loudly, never fall through
      // as if the filter passed (which would send unfiltered PHI downstream).
      if (dest.scripts.filter) {
        const filterResult = await this.runScript(
          { messageId, metaDataId: dest.metaDataId, script: 'Destination filter' }, dest.scripts.filter, message, input, signal, destMaps, { outboundTemplate },
        );
        if (!filterResult.ok) {
          return this.destErrorOut(messageId, dest, 'destinationFilter', filterResult.error.message);
        }
        if (filterResult.value.returnValue !== true) {
          await this.saved(messageId, dest.metaDataId, 'the FILTERED status of a destination', [
            this.store.updateConnectorMessageStatus(channelId, messageId, dest.metaDataId, 'FILTERED'),
            this.store.incrementStats(channelId, dest.metaDataId, serverId, 'filtered'),
          ]);
          return { metaDataId: dest.metaDataId, status: 'FILTERED' as const };
        }
      }

      // Never send untransformed content downstream on a transformer failure.
      if (dest.scripts.transformer) {
        const txResult = await this.rewrite(
          { messageId, metaDataId: dest.metaDataId, script: 'Destination transformer' }, dest.scripts.transformer, message, input, signal, destMaps, { outboundTemplate },
        );
        if (!txResult.ok) {
          return this.destErrorOut(messageId, dest, 'destinationTransformer', txResult.error.message);
        }
        message = { ...(outboundTemplate ?? message), content: txResult.value ?? '' };
      }
      let destContent = message.content;

      // What scripts put in this message's maps travels with the send (and is
      // stored for a queued one). The source map is already stored with the
      // message, and the shared maps are read in memory only: the configuration
      // map can hold credentials that must not be copied into every message.
      const variables = mergeVariables([destMaps.connectorMap, destMaps.channelMap, destMaps.responseMap]);
      if (dest.template !== undefined) {
        destContent = renderDestinationTemplate(dest.template, { encoded: destContent, raw: input.rawContent, messageId }, [
          variables, input.sourceMap, this.config.globalChannelMap?.toRecord() ?? {}, this.config.globalMapProxy?.toRecord() ?? {}, this.config.configMap ?? {},
        ]);
      }
      // The store would keep U+FFFD in its place, and a queued message be sent so.
      const half = loneSurrogate(destContent);
      if (half !== null) {
        return this.destErrorOut(messageId, dest, 'sentContent', `the message holds ${halfCharacter(half)}; nothing was sent`);
      }
      const variablesStored = await this.storeVariables(messageId, dest, variables, destContent, destMaps);
      if (!variablesStored.ok) {
        return this.destUnsaved(messageId, dest, 'storeVariables', 'the variables of a destination', variablesStored.error);
      }

      // Stored before queuing or sending: a queued destination reloads exactly this
      // row, and crash recovery redispatches from it. If the write fails, error now
      // rather than silently lose the message or deliver un-persisted PHI.
      const storeSentResult = await this.store.storeContent(
        channelId, messageId, dest.metaDataId, CONTENT_TYPE.SENT, destContent, message.dataType,
      );
      if (!storeSentResult.ok) {
        return this.destUnsaved(messageId, dest, 'storeSentContent', 'what a destination is to send', storeSentResult.error);
      }

      if (dest.queueMode === 'ALWAYS') {
        return this.enqueueDestination(messageId, dest);
      }
      const waiting = await this.enqueueInOrder(messageId, dest);
      if (waiting !== null) return waiting;

      const sendResult = await this.sendFn(
        dest.metaDataId, messageId, destContent, signal, correlationId,
        Object.keys(variables).length > 0 ? variables : undefined,
        ...(dest.runsScript ? [destMaps] : []),
      );

      if (!sendResult.ok) {
        await this.recordSendFailure(messageId, dest.metaDataId, sendResult);
        if (dest.queueMode === 'ON_FAILURE') {
          return this.enqueueDestination(messageId, dest);
        }
        await this.saved(messageId, dest.metaDataId, 'the ERROR status of a failed destination', [
          this.store.updateConnectorMessageStatus(channelId, messageId, dest.metaDataId, 'ERROR'),
          this.store.incrementStats(channelId, dest.metaDataId, serverId, 'errored'),
        ]);
        return { metaDataId: dest.metaDataId, status: 'ERROR' as const };
      }

      const response = sendResult.value;

      if (response.status === 'SENT') {
        // What the destination answered is in its own format (an ACK, an HTTP
        // body, a file path), not the channel's inbound data type.
        await this.saved(messageId, dest.metaDataId, 'the response of a delivered destination', [
          this.store.storeContent(channelId, messageId, dest.metaDataId, CONTENT_TYPE.RESPONSE, response.content, 'TEXT'),
          ...this.storeAnswerFault(messageId, dest.metaDataId, response),
        ]);

        changeMaps(destMaps, response.mapChanges);
        chainMaps.responseMap[dest.name] = answerEntry(response);

        const responseContent = await this.transformResponse(messageId, dest, response.content, input, signal, destMaps);

        // The message is delivered and cannot be taken back. If this write
        // fails, a restart would find the destination still RECEIVED and send
        // it again, so say so loudly rather than carry on in silence.
        await this.saved(messageId, dest.metaDataId, 'the SENT status of a delivered destination', [
          this.store.updateConnectorMessageStatus(channelId, messageId, dest.metaDataId, 'SENT'),
          this.store.incrementStats(channelId, dest.metaDataId, serverId, 'sent'),
        ]);
        return {
          metaDataId: dest.metaDataId,
          status: 'SENT' as const,
          response: responseContent,
          ...charsetFlag(response),
        };
      }

      await this.recordSendFailure(messageId, dest.metaDataId, sendResult);
      if (dest.queueMode === 'ON_FAILURE' && response.final !== true) {
        return this.enqueueDestination(messageId, dest);
      }
      await this.saved(messageId, dest.metaDataId, 'the ERROR status of a failed destination', [
        this.store.updateConnectorMessageStatus(channelId, messageId, dest.metaDataId, 'ERROR'),
        this.store.incrementStats(channelId, dest.metaDataId, serverId, 'errored'),
      ]);
      return { metaDataId: dest.metaDataId, status: 'ERROR' as const };
    };

    // Chains run in parallel; destinations within a chain run in order, so a
    // waitForPrevious destination sees the earlier destination's responseMap entry.
    // Each chain has maps of its own, or a destination would send what one beside it left there (D-511).
    // All of them are waited for when one throws: the message must not read processed while another is being sent.
    const routed: ChainMaps = { channelMap: { ...mapState.channelMap }, responseMap: { ...mapState.responseMap } };
    const settled = await Promise.allSettled(groupDestinationChains(active).map(async (chain) => {
      const maps: ChainMaps = { channelMap: { ...routed.channelMap }, responseMap: { ...routed.responseMap } };
      const results: DestinationResult[] = [];
      for (const dest of chain) {
        results.push(await processDestination(dest, maps));
      }
      return { maps, results };
    }));
    return settled.flatMap((chain) => {
      if (chain.status === 'rejected') throw chain.reason;
      applyMapChanges(mapState.channelMap, routed.channelMap, chain.value.maps.channelMap);
      applyMapChanges(mapState.responseMap, routed.responseMap, chain.value.maps.responseMap);
      return chain.value.results;
    });
  }

  /**
   * For a delivery from the queue, or after a server stop, once `replaceEarlierAnswer` has run.
   * What the script puts in the message's maps ends with it.
   */
  readonly transformLaterResponse: TransformResponse = async (messageId, metaDataId, delivered, signal) => {
    const dest = this.config.destinations.find((d) => d.metaDataId === metaDataId);
    if (!dest?.scripts.responseTransformer) return;
    const stored = await tryCatch(() => this.storedForResponse(messageId, dest));
    if (!stored.ok) return this.responseTransformerFailed(messageId, metaDataId, stored.error.message, 'The responseTransformer did not run');
    const { input, maps } = stored.value;
    const mapState: PipelineMapState = {
      channelMap: { ...maps.channelMap }, connectorMap: { ...maps.connectorMap }, responseMap: { ...maps.responseMap },
    };
    changeMaps(mapState, delivered.mapChanges);
    mapState.responseMap[dest.name] = answerEntry(delivered);
    await this.transformResponse(messageId, dest, delivered.content, input, signal, mapState);
  };

  private async storedForResponse(messageId: number, dest: DestinationConfig): Promise<{ readonly input: PipelineInput; readonly maps: DestinationMaps }> {
    const load = async (metaDataId: number, contentType: number, what: string): Promise<string | null> => {
      const loaded = await this.store.loadContent(this.config.channelId, messageId, metaDataId, contentType);
      if (!loaded.ok) {
        this.config.onReadFailure?.({
          channelId: this.config.channelId, messageId, metaDataId: dest.metaDataId, error: loaded.error,
          errorMessage: `The response transformer of message ${String(messageId)} did not run: ${what} could not be read`,
        });
        throw new Error(`${what} could not be read: ${loaded.error.message}`, { cause: loaded.error });
      }
      return loaded.value;
    };
    const reads = dest.scripts.responseTransformerReads ?? [];
    const maps = parseStoredMaps(reads.length === 0 ? null : await load(dest.metaDataId, CONTENT_TYPE.DESTINATION_MAPS, "the message's maps"));
    if (maps === 'INVALID') throw new Error("the maps stored for it are not the message's maps");
    if (maps === undefined && reads.length > 0) {
      throw new Error(`it uses the message's maps (${reads.join(', ')}), and they were not kept: the message was routed before the script used them`);
    }
    const rawContent = await load(0, CONTENT_TYPE.RAW, 'the raw message');
    if (rawContent === null) throw new Error('the raw message is not stored');
    const sourceMap = parseStoredVariables(await load(0, CONTENT_TYPE.SOURCE_MAP, 'the source map'));
    if (sourceMap === 'INVALID') throw new Error('the stored source map is not a JSON object');
    return { input: { rawContent, sourceMap: sourceMap ?? {} }, maps: maps ?? { channelMap: {}, connectorMap: {}, responseMap: {} } };
  }

  /**
   * The answer as the script left it, or as it came when there is no script or the script failed. A failure is
   * kept and raised, but the message is delivered: ERROR could have it sent again.
   */
  private async transformResponse(
    messageId: number, dest: DestinationConfig, response: string, input: PipelineInput, signal: AbortSignal, maps: PipelineMapState,
  ): Promise<string> {
    const { metaDataId, scripts: { responseTransformer } } = dest;
    if (!responseTransformer) return response;
    const { channelId, dataType } = this.config;
    const options = responseDataTypeOptions(this.config.dataTypeOptions);
    const transformed = await tryCatch(async () => {
      const run = await this.runScript({ messageId, metaDataId, script: 'Response transformer' }, responseTransformer, { content: response, dataType, options }, input, signal, maps);
      if (!run.ok) throw run.error;
      return serializeFromSandbox(scriptReplacement(run.value.returnValue, run.value.msg), dataType, response, options);
    });
    if (!transformed.ok) {
      await this.responseTransformerFailed(messageId, metaDataId, transformed.error.message);
      return response;
    }
    await this.saved(messageId, metaDataId, 'the transformed response of a delivered destination', [
      this.store.storeContent(channelId, messageId, metaDataId, CONTENT_TYPE.RESPONSE_TRANSFORMED, transformed.value, dataType),
    ]);
    return transformed.value;
  }

  private async responseTransformerFailed(messageId: number, metaDataId: number, reason: string, what = 'Script error in responseTransformer'): Promise<void> {
    const { channelId } = this.config;
    await this.saved(messageId, metaDataId, 'why the response transformer of a delivered destination failed', [
      this.store.storeContent(channelId, messageId, metaDataId, CONTENT_TYPE.PROCESSING_ERROR, `${what}: ${reason}`, 'TEXT'),
    ]);
    if (this.config.onError) {
      await this.config.onError({
        channelId, errorTypes: ['DESTINATION_TRANSFORMER'], errorMessage: `Response transformer error in message ${String(messageId)}: ${reason}`, timestamp: Date.now(),
      });
    }
  }

  /** Kept so the message browser can say what went wrong whether the destination ends ERROR or waits in the queue. */
  private async recordSendFailure(messageId: number, metaDataId: number, result: Result<DestinationResponse>): Promise<void> {
    const { channelId } = this.config;
    const response = result.ok ? result.value.content : '';
    await Promise.all([
      this.saved(messageId, metaDataId, 'why a destination failed', [
        this.store.storeContent(channelId, messageId, metaDataId, CONTENT_TYPE.ERROR, sendFailureReason(result), 'TEXT'),
      ]),
      ...(result.ok && response ? [this.saved(messageId, metaDataId, 'the response of a failed destination', [
        this.store.storeContent(channelId, messageId, metaDataId, CONTENT_TYPE.RESPONSE, response, 'TEXT'),
        ...this.storeAnswerFault(messageId, metaDataId, result.value),
      ])] : []),
    ]);
  }

  /** The first send of the destination, so there is no earlier answer to replace. */
  private storeAnswerFault(messageId: number, metaDataId: number, { charsetError }: DestinationResponse): ReadonlyArray<Promise<Result<void>>> {
    return charsetError === undefined ? [] : [this.store.storeContent(this.config.channelId, messageId, metaDataId, CONTENT_TYPE.RESPONSE_ERROR, charsetError, 'TEXT')];
  }

  /** Null when the message may be sent now. */
  private async enqueueInOrder(messageId: number, dest: DestinationConfig): Promise<DestinationResult | null> {
    if (dest.queueMode !== 'ON_FAILURE' || dest.rotateQueue === true) return null;
    const { channelId } = this.config;
    const queued = await this.store.enqueueBehind(channelId, messageId, dest.metaDataId);
    if (queued.ok) return queued.value ? { metaDataId: dest.metaDataId, status: 'QUEUED' as const } : null;
    // Not known whether one waits: the queue keeps the order either way.
    this.config.onStoreFailure?.({ channelId, messageId, metaDataId: dest.metaDataId, what: 'the QUEUED status of a destination', error: queued.error });
    return this.enqueueDestination(messageId, dest);
  }

  private async enqueueDestination(
    messageId: number,
    dest: DestinationConfig,
  ): Promise<DestinationResult> {
    const enqueueResult = await this.store.enqueue(this.config.channelId, messageId, dest.metaDataId);
    if (!enqueueResult.ok) {
      // Otherwise it would be marked QUEUED but sit undelivered forever (the queue
      // consumer never sees it, recovery skips processed rows). Fail loud, not lost.
      return this.destUnsaved(messageId, dest, 'enqueue', 'the QUEUED status of a destination', enqueueResult.error);
    }
    return { metaDataId: dest.metaDataId, status: 'QUEUED' as const };
  }

  private destUnsaved(messageId: number, dest: DestinationConfig, stage: string, what: string, error: Error): Promise<DestinationResult> {
    this.config.onStoreFailure?.({ channelId: this.config.channelId, messageId, metaDataId: dest.metaDataId, what, error });
    return this.destErrorOut(messageId, dest, stage, error.message);
  }

  private async destErrorOut(
    messageId: number,
    dest: DestinationConfig,
    stage: string,
    errMsg: string,
  ): Promise<DestinationResult> {
    const { channelId, serverId } = this.config;
    await Promise.all([
      this.saved(messageId, dest.metaDataId, 'why a destination failed', [
        this.store.storeContent(channelId, messageId, dest.metaDataId, CONTENT_TYPE.PROCESSING_ERROR, `Script error in ${stage}: ${errMsg}`, 'TEXT'),
      ]),
      this.saved(messageId, dest.metaDataId, 'the ERROR status of a failed destination', [
        this.store.updateConnectorMessageStatus(channelId, messageId, dest.metaDataId, 'ERROR'),
        this.store.incrementStats(channelId, dest.metaDataId, serverId, 'errored'),
      ]),
    ]);
    return { metaDataId: dest.metaDataId, status: 'ERROR' as const, errorType: SCRIPT_ERROR_TYPE[stage] ?? 'DESTINATION_CONNECTOR' };
  }

  private async storeAndAlertPostError(messageId: number, errorMessage: string): Promise<void> {
    const { channelId } = this.config;
    await this.saved(messageId, 0, 'a postprocessor error', [
      this.store.storeContent(channelId, messageId, 0, CONTENT_TYPE.PROCESSING_ERROR, errorMessage, 'TEXT'),
    ]);
    if (this.config.onError) {
      await this.config.onError({ channelId, errorTypes: ['POSTPROCESSOR_SCRIPT'], errorMessage, timestamp: Date.now() });
    }
  }

  private saved(
    messageId: number,
    metaDataId: number,
    what: string,
    writes: ReadonlyArray<Promise<Result<unknown>>>,
  ): Promise<void> {
    return reportUnsaved(writes, { channelId: this.config.channelId, messageId, metaDataId, what }, this.config.onStoreFailure);
  }

  /**
   * Keep the variables a queued destination will send with: the queue sends
   * later, from the store, when the message's maps are gone. A destination that
   * never queues gets them from memory. An empty set is kept only for one that
   * uses variables, whose later send must tell none from none kept.
   * The maps are kept apart too for a script that reads them so: that of a destination that runs one,
   * and a response transformer, whatever the queue mode: crash recovery delivers for each (D-494).
   */
  private async storeVariables(
    messageId: number, dest: DestinationConfig, variables: Readonly<Record<string, unknown>>, content: string, maps: DestinationMaps,
  ): Promise<Result<void>> {
    const store = (contentType: number, value: object): Promise<Result<void>> =>
      this.store.storeContent(this.config.channelId, messageId, dest.metaDataId, contentType, JSON.stringify(value), 'JSON');
    const kept = dest.queueMode !== 'NEVER'
      && (Object.keys(variables).length > 0 || (this.config.variablesUsed?.(dest.metaDataId, messageId, content) ?? []).length > 0);
    const written = await Promise.all([
      ...(kept ? [store(CONTENT_TYPE.CHANNEL_MAP, variables)] : []),
      ...((dest.scripts.responseTransformerReads ?? []).length > 0 || (kept && dest.runsScript)
        ? [store(CONTENT_TYPE.DESTINATION_MAPS, { channelMap: maps.channelMap, connectorMap: maps.connectorMap, responseMap: maps.responseMap })]
        : []),
    ]);
    return written.find((result) => !result.ok) ?? { ok: true, value: undefined, error: null } as Result<void>;
  }

  private storeSourceMetadata(
    messageId: number,
    mapState: PipelineMapState,
    sourceMap: Readonly<Record<string, unknown>>,
  ): Promise<Result<void>> {
    const values = metadataValues(this.config.metadataColumns ?? [], [mapState.connectorMap, mapState.channelMap, sourceMap]);
    if (Object.keys(values).length === 0 || !this.store.storeCustomMetadata) {
      return Promise.resolve({ ok: true, value: undefined, error: null } as Result<void>);
    }
    return this.store.storeCustomMetadata(this.config.channelId, messageId, 0, values);
  }

  private pickResponse(destResults: readonly DestinationResult[], postprocessorResponse: string | undefined): Pick<DestinationResult, 'response' | 'charsetError'> | undefined {
    const source = this.config.responseSource;
    if (source?.kind === 'NONE') return undefined;
    if (source?.kind === 'POSTPROCESSOR') return postprocessorResponse === undefined ? undefined : { response: postprocessorResponse };
    if (source?.kind === 'DESTINATION') {
      const dest = this.config.destinations.find((d) => d.name === source.destinationName);
      return dest ? destResults.find((r) => r.metaDataId === dest.metaDataId) : undefined;
    }
    return destResults.find((r) => r.response);
  }

  /** Before the caller writes a status: a message that is processed can be deleted, and what is stored after that outlives it. */
  private async storeScriptLog(at: RunFor, run: ScriptLogRun | null): Promise<void> {
    if (run === null || !this.store.storeScriptLog) return;
    await this.saved(at.messageId, at.metaDataId, 'what a script logged', [
      this.store.storeScriptLog(this.config.channelId, at.messageId, at.metaDataId, run),
    ]);
  }

  /**
   * The content as the script leaves it, or null when it leaves none. What cannot be written in its
   * data type is the script's failure too.
   */
  private async rewrite(
    at: RunFor, script: CompiledScript, message: TypedText, input: PipelineInput, signal: AbortSignal, maps: PipelineMapState,
    given: RunWith = {},
  ): Promise<Result<string | null>> {
    const run = await this.runScript(at, script, message, input, signal, maps, given);
    if (!run.ok) return run;
    return tryCatch(async () => {
      const replacement = scriptReplacement(run.value.returnValue, run.value.msg);
      if (replacement == null) return null;
      // A template no step changed is written too: as it was entered, an HL7 one can end its segments with a line feed.
      return given.outboundTemplate
        ? serializeFromSandbox(replacement, given.outboundTemplate.dataType, given.outboundTemplate.content, given.outboundTemplate.options)
        : serializeTransformed(replacement, message.content, message.dataType, message.options);
    });
  }

  private async runScript(
    at: RunFor,
    script: CompiledScript,
    message: TypedText,
    input: PipelineInput,
    signal: AbortSignal,
    mapState: PipelineMapState,
    { extras, outboundTemplate }: RunWith = {},
  ): Promise<Result<ExecutionResult>> {
    const asText = ({ content, dataType, options }: TypedText): MessageText => new MessageText(content, dataType, options);
    const base = createSandboxContext(asText(message), input.rawContent, outboundTemplate && asText(outboundTemplate));
    const context: SandboxContext = {
      ...base,
      channelMap: { ...mapState.channelMap },
      responseMap: { ...mapState.responseMap },
      connectorMap: { ...mapState.connectorMap },
      sourceMap: input.sourceMap,
      ...(this.config.configMap ? { configMap: this.config.configMap } : {}),
      ...(extras ? { extras } : {}),
    };
    const log = new ScriptRunLog(at.script, this.config.scriptLog?.({ channelId: this.config.channelId, ...at }));
    const result = await runWithSharedMaps(
      this.sandbox, script, context, { ...this.execOptions, signal, log, builds: outboundTemplate ? 'tmp' : 'msg' },
      { globalChannelMap: this.config.globalChannelMap, globalMap: this.config.globalMapProxy },
    );
    if (result.ok) {
      const updates = result.value.mapUpdates;
      applyMapChanges(mapState.channelMap, context.channelMap, updates.channelMap);
      applyMapChanges(mapState.responseMap, context.responseMap, updates.responseMap);
      applyMapChanges(mapState.connectorMap, context.connectorMap, updates.connectorMap);
    }
    await this.storeScriptLog(at, log.run());
    return result;
  }
}
