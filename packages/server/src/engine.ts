import { randomUUID } from 'node:crypto';
import {
  ChannelRuntime,
  readyConnectors,
  VmSandboxExecutor,
  runWithSharedMaps,
  MessageProcessor,
  DEFAULT_EXECUTION_OPTIONS,
  GlobalChannelMap,
  GlobalMapProxy,
  QueueConsumer,
  ReceiptQueue,
  receivedContent,
  SourceHealth,
  compileScript,
  globalsNamed,
  compileFilterRulesToScript,
  compileTransformerStepsToScript,
  prependTemplates,
  AlertDeliveries,
  AlertManager,
  OpenAlerts,
  UndeliverableError,
  DestinationRedispatcher,
  type RedispatchConfig,
  type TransformerStepInput,
  RecoveryManager,
  type AlertDelivery,
  type AlertEventHandler,
  type ContentRow,
  type ReceiptStore,
  type ReceivedMessage,
  type RouteMessageResult,
  type RecoveryStore,
  type RedispatchDestinationFn,
  type ReprocessSourceFn,
  type RunCounter,
  type StoreFailure,
  type StoreReadFailure,
  type TransformResponse,
  type VariablesUsed,
  type ChannelRuntimeConfig,
  type PipelineConfig,
  type ChannelScripts,
  type DestinationConfig,
  type DestinationScripts,
  type SandboxExecutor,
  type ExecutionResult,
  type BridgeDependencies,
  type MessageStore,
  type SendToDestination,
  type CompiledScript,
  type CodeTemplateData,
  type QueueConsumerConfig,
  type LoadedAlert,
  type ResponseSource,
  isRefusedCall,
  parseForSandbox,
  RefusedCallError,
  reportUnsaved,
  ScriptRunLog,
  type ScriptLogSink,
  type DataTypeOptions,
  type TypedText,
  type DestinationResponse,
  type MessageOrigin,
  diffMap,
  type DestinationMaps,
} from '@galvanigraph/engine';
import { charsetFlag, errorInfo, halfCharacter, isPlainObject, loneSurrogate, settleUnlessAborted, settleWithin, splitHl7Batch } from '@galvanigraph/core-util';
import { tryCatch, type Result } from 'stderr-lib';
import {
  createSourceConnector,
  createDestinationConnector,
  JavaScriptReceiver,
  JavaScriptDispatcher,
  DISPATCH_STATUS,
  resolveTarget,
  hopRefusal,
  isHandedOn,
  isRefused,
  onNextHop,
  SCRIPT_HAND_OFF,
  UnsendableError,
  withCorrelationId,
  withHopsOf,
  type DispatchStatus,
  type ConnectorMessage,
  type SourceConnectorRuntime,
  type DestinationConnectorRuntime,
} from '@galvanigraph/connectors';
import { EVENT_NAME, isQueueCheckSeconds, MESSAGE_STORAGE_MODE, QUEUE_CHECK_SECONDS, QUEUE_CHECK_SETTING, CONTENT_TYPE, RESPONSE_MODE, SOCKET_EVENT, type ContentType, type MessageStorageMode, storeRecordSchema, findRecordsSchema, updateRecordSchema, collectionRecordIdSchema, destinationTemplate, withScriptLogRun } from '@galvanigraph/core-models';
import { inputStates } from './services/input-state.js';
import { MessageService, type StoredSourceState } from './services/message.service.js';
import { RunsUnderWay, type MessageRun } from './lib/runs-under-way.js';
import { GlobalMapService } from './services/global-map.service.js';
import { ConfigMapService } from './services/config-map.service.js';
import { config } from './config/index.js';
import { CollectionService, type CollectionRecordResult } from './services/collection.service.js';
import { ResourceService } from './services/resource.service.js';
import { DataSourceService } from './services/data-source.service.js';
import { AlertDeliveryService } from './services/alert-delivery.service.js';
import { AlertService, type EnabledAlert } from './services/alert.service.js';
import { EmailService } from './services/email.service.js';
import { sendWebhook } from './lib/alert-webhook.js';
import { QueueManagerService, QUEUE_READ_MS } from './services/queue-manager.service.js';
import { SettingsService } from './services/settings.service.js';
import { DESTINATION_TLS_RESOLVERS, SOURCE_TLS_RESOLVERS } from './services/connector-tls-resolver.js';
import { ServiceError, isServiceError } from './lib/service-error.js';
import { SEND_BACKSTOP_MS, sendSignal } from './lib/send-backstop.js';
import { dataTypeOptionsFrom } from './lib/data-type-options.js';
import { outboundTemplatesOf, routedDataType } from './lib/outbound-template.js';
import { batchRefusal } from './lib/batch-source.js';
import { replyRefusal } from './lib/reply-refusal.js';
import { ERROR_CONTENT_TYPES, shouldStoreContent, storageRefusal } from './lib/storage-mode.js';
import { whyNotTaking } from './lib/taking-messages.js';
import { handOffIn, pauseBeforeNextLook, sendOnce, type HandOffStore } from './lib/channel-hand-off.js';
import { safeHttpFetch } from './lib/safe-http-fetch.js';
import { buildFileRoots } from './lib/file-roots.js';
import { encryptContent, isContentEncryptionConfigured } from './lib/content-crypto.js';
import logger from './lib/logger.js';
import { serverScriptLog } from './lib/script-log.js';
import { messagesProcessedTotal } from './lib/metrics.js';
import { emitEvent } from './lib/event-emitter.js';
import { emitToChannelAudience } from './lib/socket.js';
import type { ChannelDetail } from './services/channel.service.js';
import type { DeploymentBundle } from './services/deployment-record.service.js';

interface ChannelRecovery {
  readonly channel: ChannelDetail;
  readonly store: MessageStore;
  readonly runAgain: (message: ReceivedMessage, rawContent: string, sourceMap: Record<string, unknown>) => Promise<Result<unknown>>;
  readonly sendFn: SendToDestination;
  readonly destinations: readonly DestinationConfig[];
  readonly variablesUsed: VariablesUsed;
  readonly transformResponse: TransformResponse;
  readonly raiseAlert: AlertEventHandler;
  readonly countLaterFailure: () => void;
  readonly runSignal: AbortSignal;
  readonly haltSignal: AbortSignal;
  readonly answers?: RedispatchConfig['answers'];
}

/** The maps a channel's own scripts (deploy, undeploy, JavaScript connectors) share with its pipeline. */
interface ChannelMaps {
  readonly gcm: GlobalChannelMap;
  readonly globalMap: GlobalMapProxy;
  readonly configMap: Readonly<Record<string, unknown>>;
}


export interface DeployedChannel {
  readonly channelId: string;
  readonly runtime: ChannelRuntime;
  readonly config: ChannelDetail;
  readonly globalChannelMap: GlobalChannelMap;
  readonly globalMapProxy: GlobalMapProxy;
  /** The configuration map as it was at deploy time. */
  readonly configMap: Readonly<Record<string, unknown>>;
  readonly alertManager: AlertManager;
  readonly queueConsumers: readonly QueueConsumer[];
  /** Of a channel that answers on receipt. Each start starts it with the queue consumers. */
  readonly receiptQueue: ReceiptQueue | null;
  readonly scripts: ChannelScripts;
  readonly processMessage: (rawContent: string, sourceMap?: Record<string, unknown>, originalMessageId?: number) => Promise<Result<SourceDispatchOutcome>>;
  readonly variablesUsed: VariablesUsed;
  /** By `metaDataId`: the destinations whose content only names what they send, with `missingInput` of each. */
  readonly missingInput: ReadonlyMap<number, {
    readonly of: (content: string) => Promise<string | null>;
    /** No script or template of the channel can change the content on its way to the destination. */
    readonly sendsAsReceived: boolean;
  }>;
  /**
   * Recover messages a prior crash left unprocessed. Runs on the first start
   * after deploy (call it after the runtime has started): destination
   * dispatchers only accept sends once started, so recovering at deploy time
   * marked every pending destination ERROR. One that failed, or that a stop or
   * a halt interrupted, goes on at the next start; after one that went through
   * every message, calls are no-ops.
   */
  readonly recoverOnce: () => Promise<void>;
  /**
   * Releases queue claims left by a server stop. Every start awaits it before the queue consumers start.
   * Returns early when the channel begins to stop: read `runSignal` before starting them.
   * After one that failed, the next call tries again; after one that did not, calls are no-ops.
   */
  readonly resetClaimsOnce: () => Promise<void>;
  /** When the channel last received a message (or last (re)started); drives NO_MESSAGES alerts. */
  readonly activity: { lastAt: number; /** Since the last check for silence. */ received: boolean };
}

/**
 * What the source connector learns about a dispatched message. `status` lets a
 * source connector build the right response (e.g. an MLLP receiver returns an AA
 * ACK for SENT, AE for ERROR, AA for FILTERED).
 */
export interface SourceDispatchOutcome {
  readonly messageId: number;
  readonly status: DispatchStatus;
  readonly response?: string;
  /** Of `response` (see `DispatchResult.charsetError`). */
  readonly charsetError?: string;
  /** A queued destination has not delivered yet (see `DispatchResult.queued`). */
  readonly queued?: true;
  /** A destination failed although status is PROCESSED (see `DispatchResult.destinationFailed`). */
  readonly destinationFailed?: true;
  /** What the source asked for of the message's maps (see `DispatchResult.variables`). */
  readonly variables?: Readonly<Record<string, unknown>>;
}

/** What a script can read the maps of its message by. */
const MAP_GLOBALS: readonly string[] = ['channelMap', '$c', 'connectorMap', '$co', 'responseMap', '$r', '$', 'globalThis'];

/** What a JavaScript destination's script can read them by. */
const VARIABLE_GLOBALS: readonly string[] = [...MAP_GLOBALS, 'connectorMessage'];

const RESPOND_BEFORE_DESTINATIONS: ReadonlySet<string> = new Set(['AUTO_BEFORE', 'AUTO_AFTER_TRANSFORMER']);

/**
 * The channel's response mode decides whether a destination failure counts:
 * - AUTO_BEFORE / AUTO_AFTER_TRANSFORMER: no. The message was accepted and
 *   recorded, so the sender gets a success and does not resend (a resend would
 *   deliver a second copy to the destinations that worked).
 * - every other mode (AUTO_AFTER_DESTINATIONS is the default): yes.
 * An error before routing is reported (nothing was delivered), except under
 * AUTO_BEFORE, whose sender has its answer before the message runs.
 */
export function toDispatchStatus(
  outcome: { readonly status: 'SENT' | 'FILTERED' | 'ERROR'; readonly errorStage?: 'SOURCE' | 'DESTINATION' | undefined },
  responseMode: string,
): DispatchStatus {
  if (outcome.status === 'FILTERED') return DISPATCH_STATUS.FILTERED;
  if (outcome.status !== 'ERROR') return DISPATCH_STATUS.PROCESSED;
  // The failure stays on the message and raises its alert.
  if (responseMode === 'AUTO_BEFORE') return DISPATCH_STATUS.PROCESSED;
  if (outcome.errorStage === 'DESTINATION' && RESPOND_BEFORE_DESTINATIONS.has(responseMode)) {
    return DISPATCH_STATUS.PROCESSED;
  }
  return DISPATCH_STATUS.ERROR;
}

/**
 * A stored message as its sender would have been told of it, for a send that did not hear (D-403).
 * An ERROR counts as a destination's only when a destination is known to have been tried: one of a
 * message that went to none may be of its scripts or of its postprocessor, which nothing stored tells.
 */
export function reportedState(
  { processed, status, routed, responseMode }: StoredSourceState,
): { readonly processed: boolean; readonly status: string | null } {
  // It has been answered since it was stored, whatever becomes of it.
  if (responseMode === RESPONSE_MODE.AUTO_BEFORE) return { processed: true, status: 'SENT' };
  if (status !== 'ERROR') return { processed, status };
  const errorStage = routed ? 'DESTINATION' : 'SOURCE';
  const hidden = toDispatchStatus({ status: 'ERROR', errorStage }, handOffMode(responseMode ?? '')) !== DISPATCH_STATUS.ERROR;
  return { processed, status: hidden ? 'SENT' : status };
}

/** A channel that is set to send no response tells the channel that hands it a message of no failure (D-480). */
function handOffMode(responseMode: string): string {
  return responseMode === RESPONSE_MODE.NONE ? RESPONSE_MODE.AUTO_BEFORE : responseMode;
}

/**
 * What the source connector learns about a processed message: the status
 * the response mode gives it, plus what a source that removes its input
 * needs to keep it (a queued destination still waiting, or a failure the
 * status does not show).
 */
export function toSourceOutcome(
  processed: {
    readonly messageId: number;
    readonly status: 'SENT' | 'FILTERED' | 'ERROR';
    readonly errorStage?: 'SOURCE' | 'DESTINATION' | undefined;
    readonly response?: string | undefined;
    readonly charsetError?: string | undefined;
    readonly queued?: true | undefined;
    readonly variables?: Readonly<Record<string, unknown>> | undefined;
  },
  responseMode: string,
): SourceDispatchOutcome {
  const status = toDispatchStatus(processed, responseMode);
  const hiddenFailure = processed.status === 'ERROR' && status !== DISPATCH_STATUS.ERROR;
  return {
    messageId: processed.messageId,
    status,
    ...(processed.response === undefined ? {} : { response: processed.response }),
    ...charsetFlag(processed),
    ...(processed.queued ? { queued: true as const } : {}),
    ...(hiddenFailure ? { destinationFailed: true as const } : {}),
    ...(processed.variables === undefined ? {} : { variables: processed.variables }),
  };
}

/** `toSourceOutcome` for a message that another channel handed on. */
export function toHandOffOutcome(processed: Parameters<typeof toSourceOutcome>[0], responseMode: string): SourceDispatchOutcome {
  return toSourceOutcome(processed, handOffMode(responseMode));
}

/** What a deploy, JavaScript Reader or JavaScript Writer script runs on. */
interface ChannelScriptInput {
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

/**
 * Throws a ServiceError on settings that do not validate, so the channel
 * refuses to deploy instead of reading its messages the wrong way.
 */
export function dataTypeOptionsFor(channel: ChannelDetail): DataTypeOptions {
  const source = channel.transformers.find((t) => t.connectorId === null);
  try {
    return dataTypeOptionsFrom(channel.inboundDataType, source?.inboundProperties ?? {});
  } catch (err: unknown) {
    if (err instanceof ServiceError) throw new ServiceError(err.code, `Channel ${channel.name}: ${err.message}`);
    throw err;
  }
}

/**
 * What a deploy refuses in the channel's own settings, before it reads or opens anything. Returns the
 * data type settings it read.
 */
function refuseUndeployable(channel: ChannelDetail): DataTypeOptions {
  // Fail loud, never silent: a channel that asks for at-rest encryption must
  // not deploy (and store PHI as plaintext) when no key is configured.
  if (channel.encryptData && !isContentEncryptionConfigured()) {
    throw new ServiceError(
      'INVALID_INPUT',
      `Channel ${channel.id} has encryptData enabled but CONTENT_ENCRYPTION_KEY is not configured. ` +
      'Refusing to deploy — message content would be stored in plaintext. ' +
      'Set CONTENT_ENCRYPTION_KEY (64 hex chars) or disable encryptData on the channel.',
    );
  }
  const unstorable = storageRefusal(channel);
  if (unstorable !== null) throw new ServiceError('INVALID_INPUT', `Channel ${channel.name}: ${unstorable}`);
  // A response from a destination that does not exist would leave every
  // sender without the answer it waits for, with nothing logged.
  if (channel.responseMode === 'DESTINATION' && !channel.destinations.some((d) => d.name === channel.responseConnectorName)) {
    throw new ServiceError('INVALID_INPUT', `Channel ${channel.name}: it responds from destination "${channel.responseConnectorName ?? ''}", which it does not have`);
  }
  // Mirth's "Process Batch" splits what the source receives into messages. Only HL7v2 text can be split;
  // anything else refuses to deploy rather than treat a whole batch as one message or record none of it.
  const unbatchable = batchRefusal(channel);
  if (unbatchable !== null) throw new ServiceError('INVALID_INPUT', `Channel ${channel.name}: ${unbatchable}`);
  const unanswerable = replyRefusal(channel);
  if (unanswerable !== null) throw new ServiceError('INVALID_INPUT', `Channel ${channel.name}: ${unanswerable}`);
  outboundTemplatesOf(channel);
  return dataTypeOptionsFor(channel);
}

interface BuiltConnectors {
  readonly source: SourceConnectorRuntime;
  readonly destinations: Map<number, DestinationConnectorRuntime>;
}

/**
 * Cert-ID references resolve to PEM here, since connectors have no DB access. Fail loud: a channel
 * never deploys without the TLS it was configured for. Building a connector opens nothing.
 */
async function buildConnectors(channel: ChannelDetail): Promise<BuiltConnectors> {
  const connectorEnv = { fileRoots: buildFileRoots(config.FILE_CONNECTOR_ROOTS), channelId: channel.id };
  const resolveSourceTls = SOURCE_TLS_RESOLVERS[channel.sourceConnectorType];
  const sourceProperties = resolveSourceTls
    ? withTls(await resolveSourceTls(channel.sourceConnectorProperties), `Channel ${channel.id} source`)
    : channel.sourceConnectorProperties;
  const source = refusingSettings(`Channel ${channel.id} source`, () => createSourceConnector(channel.sourceConnectorType, sourceProperties, { ...connectorEnv, noResponse: channel.responseMode === RESPONSE_MODE.NONE }) as SourceConnectorRuntime);

  const destinations = new Map<number, DestinationConnectorRuntime>();
  for (const dest of channel.destinations) {
    const resolveDestTls = DESTINATION_TLS_RESOLVERS[dest.connectorType];
    const destProperties = resolveDestTls
      ? withTls(await resolveDestTls(dest.properties), `Channel ${channel.id} destination ${dest.metaDataId}`)
      : dest.properties;
    destinations.set(dest.metaDataId, refusingSettings(`Channel ${channel.id} destination ${dest.metaDataId}`, () => createDestinationConnector(dest.connectorType, destProperties, connectorEnv)));
  }
  return { source, destinations };
}

/** Building a connector only reads its settings, so whatever it throws is a refusal of them. */
function refusingSettings<T>(connector: string, build: () => T): T {
  try {
    return build();
  } catch (err: unknown) {
    throw new ServiceError('INVALID_INPUT', `${connector}: ${err instanceof Error ? err.message : String(err)}`, undefined, { cause: err });
  }
}

/** A certificate that is missing or cannot be used is the operator's to fix. A read of one that failed is not, and stays a server error. */
function withTls(resolved: Result<Record<string, unknown>>, connector: string): Record<string, unknown> {
  if (resolved.ok) return resolved.value;
  const { error } = resolved;
  const message = `${connector} TLS resolution failed: ${error.message}`;
  throw isServiceError(error) ? new ServiceError(error.code, message, undefined, { cause: error }) : new Error(message, { cause: error });
}

/**
 * A connector's deploy check refuses its settings. But one with a file path also looks up every file root, and a
 * lookup that failed, as on a share that is down, is no fault of the settings and names a root they do not hold.
 */
function runtimeNotDeployed(cause: Error): Error {
  const message = `Failed to deploy channel runtime: ${cause.message}`;
  const lookupFailed = cause.cause instanceof Error && 'syscall' in cause.cause;
  return lookupFailed ? new Error(message, { cause }) : new ServiceError('INVALID_INPUT', message, undefined, { cause });
}

export interface BatchRules {
  /** The source never offers its input again, so no message may wait for that. */
  readonly offeredOnce: boolean;
  /** What the channel receives is stored as plain text, which cannot hold U+0000. */
  readonly storesPlainText: boolean;
}

export function batchRulesFor(channel: Pick<ChannelDetail, 'sourceConnectorType' | 'encryptData' | 'messageStorageMode'>): BatchRules {
  return {
    offeredOnce: channel.sourceConnectorType === 'JAVASCRIPT',
    storesPlainText: storesPlainText(channel),
  };
}

interface MessageHooks {
  readonly onStored?: (() => void) | undefined;
  /** The halt signal the message takes, where it is not the channel's at the time (an HL7 batch's). */
  readonly haltSignal?: AbortSignal | undefined;
  /** With the hand-off only for a channel that records it (D-403). */
  readonly origin?: MessageOrigin | undefined;
  readonly variablesWanted?: readonly string[] | undefined;
}

export interface BatchRun extends BatchRules {
  /** The channel's halt signal when the batch came in; every message of the batch takes it (#484). */
  readonly haltSignal: AbortSignal;
  readonly split: (content: string) => string[];
  readonly processOne: (part: string) => Promise<Result<SourceDispatchOutcome>>;
}

/**
 * The first message recorded with an error, else the first whose destination failed behind an
 * early answer, so that what the source logs names that message; with what a source that keeps
 * its input needs from every message of the batch.
 */
function batchOutcome(recorded: readonly SourceDispatchOutcome[]): SourceDispatchOutcome {
  const reported = recorded.find((o) => o.status === DISPATCH_STATUS.ERROR)
    ?? recorded.find((o) => o.destinationFailed === true)
    ?? recorded.at(-1)!;
  return {
    ...reported,
    ...(recorded.some((o) => o.queued === true) ? { queued: true as const } : {}),
    ...(recorded.some((o) => o.destinationFailed === true) ? { destinationFailed: true as const } : {}),
  };
}

function batchNotTaken(message: string, cause?: unknown): Result<SourceDispatchOutcome> {
  return { ok: false, value: null, error: new Error(message, { cause }) } as Result<SourceDispatchOutcome>;
}

const BATCH_HALTED ='The channel was halted';

/** `at` is the message in flight when the halt came, from 1. */
function haltedText(at: number, total: number): string {
  const position = `${BATCH_HALTED} at message ${String(at)} of the ${String(total)} in the batch`;
  if (at === total) return position;
  const rest = at + 1 === total ? `message ${String(total)} was` : `messages ${String(at + 1)} to ${String(total)} were`;
  return `${position}; ${rest} not processed`;
}

function splitBatch(content: string, run: BatchRules & Pick<BatchRun, 'split'>): readonly string[] {
  const parts = run.split(content);
  if (parts.length === 0) throw new Error('The batch holds no messages');
  const unstorable = run.storesPlainText && !run.offeredOnce ? parts.findIndex((part) => part.includes('\0')) : -1;
  if (unstorable !== -1) {
    throw new Error(`Message ${String(unstorable + 1)} of ${String(parts.length)} in the batch holds U+0000, which the message store cannot hold as plain text; none of the batch was processed`);
  }
  return parts;
}

/**
 * Process each message of a batch, in order, as Mirth does, and report the batch as one outcome.
 * A message that was not recorded ends it and the batch is not taken, so the source offers it
 * again, and the messages before that one are then processed again (D-254, D-364). So does a halt,
 * after the message in flight, also the last one (D-394). Otherwise `batchOutcome`.
 */
export async function processBatch(content: string, run: BatchRun): Promise<Result<SourceDispatchOutcome>> {
  const parts = tryCatch(() => splitBatch(content, run));
  if (!parts.ok) return { ok: false, value: null, error: parts.error } as Result<SourceDispatchOutcome>;
  const total = parts.value.length;
  const recorded: SourceDispatchOutcome[] = [];
  const unrecorded: { readonly number: number; readonly error: Error }[] = [];
  for (const [index, part] of parts.value.entries()) {
    if (unrecorded.length > 0 && !run.offeredOnce) break;
    if (run.haltSignal.aborted && !run.offeredOnce) return batchNotTaken(haltedText(index, total));
    const outcome = await run.processOne(part);
    if (outcome.ok) recorded.push(outcome.value);
    else unrecorded.push({ number: index + 1, error: outcome.error });
  }
  const [first] = unrecorded;
  if (first !== undefined) {
    const numbers = unrecorded.map((message) => String(message.number)).join(', ');
    return batchNotTaken(`Not recorded of the ${String(total)} messages in the batch: ${numbers}. ${first.error.message}`, first.error);
  }
  if (run.haltSignal.aborted && !run.offeredOnce) return batchNotTaken(haltedText(total, total));
  return { ok: true, value: batchOutcome(recorded), error: null };
}

export function toResponseSource(responseMode: string, responseConnectorName: string | null): ResponseSource | undefined {
  if (responseMode === RESPONSE_MODE.NONE) return { kind: 'NONE' };
  if (responseMode === 'POSTPROCESSOR') return { kind: 'POSTPROCESSOR' };
  if (responseMode === 'DESTINATION' && responseConnectorName) {
    return { kind: 'DESTINATION', destinationName: responseConnectorName };
  }
  return undefined;
}

export interface StorageConfig {
  readonly messageStorageMode: MessageStorageMode;
  readonly removeContentOnCompletion: boolean;
  readonly removeAttachmentsOnCompletion: boolean;
  readonly encryptData: boolean;
}

const OK_VOID = { ok: true as const, value: undefined, error: null } as Result<void>;
const INTERRUPTED = { ok: false as const, value: null, error: new Error('Interrupted: the channel stopped') } as Result<never>;

function fail<T>(error: Error): Result<T> {
  return { ok: false, value: null, error } as Result<T>;
}

/** Kept for people to read. Nothing sends or runs it again, so it may differ from the original where the original cannot be stored. */
const READ_ONLY_CONTENT_TYPES: ReadonlySet<number> = new Set([
  CONTENT_TYPE.RESPONSE, CONTENT_TYPE.RESPONSE_TRANSFORMED, ...ERROR_CONTENT_TYPES,
]);

/** Never for what is sent on, or run again, from the store (D-367). */
function shownNul(text: string): string {
  return text.replaceAll('\u0000', '\u2400');
}

function storesPlainText(channel: Pick<ChannelDetail, 'encryptData' | 'messageStorageMode'>): boolean {
  return !channel.encryptData && shouldStoreContent(channel.messageStorageMode as MessageStorageMode, CONTENT_TYPE.RAW);
}

export function createMessageStoreAdapter(config?: StorageConfig): MessageStore & ReceiptStore {
  const mode = config?.messageStorageMode ?? MESSAGE_STORAGE_MODE.DEVELOPMENT;
  const encrypt = config?.encryptData ?? false;
  const removesOnCompletion = Boolean(config?.removeContentOnCompletion) || Boolean(config?.removeAttachmentsOnCompletion);
  const removeContent = async (channelId: string, messageId: number): Promise<Result<void>> => {
    const deletes: Promise<Result<void>>[] = [];
    if (config?.removeContentOnCompletion) deletes.push(MessageService.deleteContent(channelId, messageId));
    if (config?.removeAttachmentsOnCompletion) deletes.push(MessageService.deleteAttachments(channelId, messageId));
    const results = await Promise.all(deletes);
    return results.find((r) => !r.ok) ?? OK_VOID;
  };
  const storeContent: MessageStore['storeContent'] = (channelId, messageId, metaDataId, contentType, content, dataType) => {
    if (!shouldStoreContent(mode, contentType)) {
      return Promise.resolve(OK_VOID);
    }
    let toStore = content;
    if (encrypt) {
      const enc = encryptContent(content);
      // Fail loud: never fall back to storing plaintext when encryption is on.
      if (!enc.ok) return Promise.resolve(fail<void>(enc.error));
      toStore = enc.value;
    } else if (READ_ONLY_CONTENT_TYPES.has(contentType) && content.includes('\u0000')) {
      logger.warn({ channelId, messageId, metaDataId, contentType }, 'A response or error holds U+0000, which PostgreSQL cannot store as text: U+2400 is stored for each');
      toStore = shownNul(content);
    }
    return MessageService.storeContent(channelId, messageId, metaDataId, contentType as Parameters<typeof MessageService.storeContent>[3], toStore, dataType, encrypt);
  };
  /** Those that the storage mode keeps, as they are stored. */
  const receivedRows = (contentRows: readonly ContentRow[]): Result<ContentRow[]> => tryCatch(() => contentRows
    .filter((r) => shouldStoreContent(mode, r.contentType))
    .map((r) => {
      if (!encrypt) return r;
      const encrypted = encryptContent(r.content);
      // Fail loud: the message is refused rather than stored readable under an encryptData channel.
      if (!encrypted.ok) throw encrypted.error;
      return { ...r, content: encrypted.value };
    }));
  const loadContent: MessageStore['loadContent'] = (channelId, messageId, metaDataId, contentType) =>
    MessageService.loadContent(channelId, messageId, metaDataId, contentType as Parameters<typeof MessageService.loadContent>[3]);
  return {
    createMessage: (channelId, serverId, correlationId) =>
      MessageService.createMessage(channelId, serverId, correlationId),
    createConnectorMessage: (channelId, messageId, metaDataId, name, status) =>
      MessageService.createConnectorMessage(channelId, messageId, metaDataId, name, status as Parameters<typeof MessageService.createConnectorMessage>[4]),
    updateConnectorMessageStatus: (channelId, messageId, metaDataId, status, errorCode) =>
      MessageService.updateConnectorMessageStatus(channelId, messageId, metaDataId, status as Parameters<typeof MessageService.updateConnectorMessageStatus>[3], errorCode),
    storeContent,
    // One script of a connector's message runs at a time, so nothing is added between the read and the write.
    storeScriptLog: async (channelId, messageId, metaDataId, run) => {
      if (!shouldStoreContent(mode, CONTENT_TYPE.SCRIPT_LOG)) return OK_VOID;
      const stored = await loadContent(channelId, messageId, metaDataId, CONTENT_TYPE.SCRIPT_LOG);
      if (!stored.ok) return fail<void>(stored.error);
      const text = tryCatch(() => withScriptLogRun(stored.value, run));
      if (!text.ok) return fail<void>(text.error);
      return storeContent(channelId, messageId, metaDataId, CONTENT_TYPE.SCRIPT_LOG, text.value, 'JSON');
    },
    // markProcessed runs on success and on error/recovery paths, so it must NOT
    // delete content: error content is needed for investigation, and a still-queued
    // destination needs its content to deliver. The pipeline calls
    // removeCompletedContent only on full successful completion.
    markProcessed: (channelId, messageId) => MessageService.markProcessed(channelId, messageId),
    removeCompletedContent: (channelId, messageId) => removeContent(channelId, messageId),
    // A queued delivery finished. The consumer knows one destination, so check
    // the whole message here: content goes only when every connector is done
    // and none failed.
    removeContentIfDelivered: async (channelId, messageId) => {
      if (!removesOnCompletion) return OK_VOID;
      const delivered = await MessageService.isFullyDelivered(channelId, messageId);
      if (!delivered.ok) return fail<void>(delivered.error);
      return delivered.value ? removeContent(channelId, messageId) : OK_VOID;
    },
    isFullyDelivered: (channelId, messageId) => MessageService.isFullyDelivered(channelId, messageId),
    enqueue: (channelId, messageId, metaDataId) =>
      MessageService.enqueue(channelId, messageId, metaDataId),
    enqueueBehind: (channelId, messageId, metaDataId) =>
      MessageService.enqueueBehind(channelId, messageId, metaDataId),
    loadContent,
    incrementStats: (channelId, metaDataId, serverId, field) =>
      MessageService.incrementStats(channelId, metaDataId, serverId, field),
    dequeue: (channelId, metaDataId, batchSize, rotate) =>
      MessageService.dequeue(channelId, metaDataId, batchSize, rotate === true),
    release: (channelId, messageId, metaDataId, newStatus) =>
      MessageService.release(channelId, messageId, metaDataId, newStatus as Parameters<typeof MessageService.release>[3]),
    storeAttachment: (channelId, messageId, attachmentId, mimeType, content, size) =>
      MessageService.storeAttachment(channelId, messageId, attachmentId, mimeType, content, size),
    removeContent: (channelId, messageId, metaDataId, ...contentTypes) =>
      MessageService.removeContent(channelId, messageId, metaDataId, ...(contentTypes as readonly ContentType[])),
    storeCustomMetadata: (channelId, messageId, metaDataId, metadata) =>
      MessageService.storeCustomMetadata(channelId, messageId, metaDataId, metadata),
    initializeMessage: (channelId, serverId, connectorName, contentRows, correlationId, origin) => {
      const rows = receivedRows(contentRows);
      if (!rows.ok) return Promise.resolve(fail<ReceivedMessage>(rows.error));
      return MessageService.initializeMessage(channelId, serverId, connectorName, rows.value, correlationId, { encrypted: encrypt, ...origin });
    },
    receiveMessages: async (channelId, serverId, received) => {
      const messages = tryCatch(() => received.map((message) => {
        const rows = receivedRows(message.contentRows);
        if (!rows.ok) throw rows.error;
        return { ...message, contentRows: rows.value };
      }));
      if (!messages.ok) return fail<readonly ReceivedMessage[]>(messages.error);
      return MessageService.receiveMessages(channelId, serverId, messages.value, encrypt);
    },
    finalizeMessage: (channelId, messageId, serverId) =>
      MessageService.finalizeMessage(channelId, messageId, serverId),
  };
}

/** Empty under a storage mode that does not keep it. */
async function storedSourceMap(store: MessageStore, channelId: string, messageId: number): Promise<Result<Record<string, unknown>>> {
  const stored = await store.loadContent(channelId, messageId, 0, CONTENT_TYPE.SOURCE_MAP);
  if (!stored.ok) return fail(stored.error);
  try {
    const parsed: unknown = stored.value === null ? {} : JSON.parse(stored.value);
    return { ok: true, value: isPlainObject(parsed) ? parsed : {}, error: null };
  } catch {
    // Not the parser's own message, which quotes the text: a source map can hold PHI.
    return { ok: false, value: null, error: new Error('Its stored source map is not valid JSON') } as Result<Record<string, unknown>>;
  }
}

/**
 * `run` with the hops and the correlation id of a stored message, which is worked on after the hand-off that
 * made it is over. `withoutId` instead when the id cannot be read.
 */
async function onStoredHops<T>(
  store: MessageStore, key: { readonly channelId: string; readonly messageId: number; readonly metaDataId: number },
  run: () => Promise<T>, withoutId: (why: Error) => Promise<T> = run,
): Promise<T> {
  const [sourceMap, row] = await Promise.all([
    storedSourceMap(store, key.channelId, key.messageId),
    MessageService.originOf(key.channelId, key.messageId),
  ]);
  // The source map of a message that names a stored input has the id too.
  const inSourceMap = sourceMap.ok ? sourceMap.value['correlationId'] : undefined;
  const correlationId = row.ok ? row.value?.correlationId : inSourceMap;
  if (!sourceMap.ok) {
    // Run all the same: a message that is not delivered is worse than a loop that is stopped some hops later.
    logger.error({ ...key, ...errorInfo(sourceMap.error) }, 'Could not read how many channels a message has passed through; its hops are counted from the start');
  }
  const hops = sourceMap.ok ? sourceMap.value : {};
  if (!row.ok && typeof correlationId !== 'string') {
    logger.error({ ...key, ...errorInfo(row.error) }, 'Could not read the correlation id of a message, by which a source keeps what the message names');
    return withHopsOf(hops, () => withoutId(row.error));
  }
  return withHopsOf(hops, () => withCorrelationId(typeof correlationId === 'string' ? correlationId : undefined, run));
}

/** A DICOM Listener would delete the image under a message that was handed on without the id (D-551). */
async function notHandedOn(why: Error): Promise<Result<DestinationResponse>> {
  return tryCatch(() => { throw new Error(`Not sent: the correlation id of the message could not be read: ${why.message}`, { cause: why }); });
}

function toBridgeRecord(v: CollectionRecordResult): {
  id: string; fields: Record<string, string>; payload: string | null; expireAt: string | null; createdAt: string;
} {
  return {
    id: v.id,
    fields: v.fields,
    payload: v.payload,
    expireAt: v.expireAt ? v.expireAt.toISOString() : null,
    createdAt: v.createdAt.toISOString(),
  };
}

/**
 * What a script's call of the server gives back. A failure is thrown into the script as its text alone, so a
 * statement of the server's own that failed is logged here (D-462). Any other failure is the script's to handle.
 */
function forScript<T>(call: string, result: Result<T>): T {
  if (result.ok) return result.value;
  const record = errorInfo(result.error);
  if (record['statement'] !== undefined) logger.error({ ...record, call }, 'A call that a script made failed in the database');
  throw isRefusedCall(result.error) ? result.error : new Error(result.error.message);
}

/** Validates script input with Zod; service errors are thrown into the script. */
export function createCollectionBridge(): NonNullable<BridgeDependencies['collections']> {
  return {
    store: async (name, fields, payload, options) => {
      const input = storeRecordSchema.parse({
        fields, payload, expireAt: options.expireAt, ttlSeconds: options.ttlSeconds,
      });
      return toBridgeRecord(forScript('getCollection', await CollectionService.store(name, input)));
    },
    find: async (name, match, options) => {
      const query = findRecordsSchema.parse({
        match, filter: options.filter, latest: options.latest, limit: options.limit, order: options.order,
      });
      return forScript('getCollection', await CollectionService.find(name, query)).map(toBridgeRecord);
    },
    update: async (name, id, changes) => {
      const recordId = collectionRecordIdSchema.parse(id);
      const input = updateRecordSchema.parse(changes);
      const updated = forScript('getCollection', await CollectionService.updateByName(name, recordId, input));
      return updated ? toBridgeRecord(updated) : null;
    },
    delete: async (name, id) => forScript('getCollection', await CollectionService.removeByName(name, collectionRecordIdSchema.parse(id))),
  };
}

export function createResourceBridge(): NonNullable<BridgeDependencies['getResource']> {
  return async (name) => forScript('getResource', await ResourceService.getByName(name));
}

function createDbQueryBridge(): NonNullable<BridgeDependencies['dbQuery']> {
  return async (dataSourceName, sql, params) => forScript('dbQuery', await DataSourceService.runQuery(dataSourceName, sql, params));
}

/**
 * safeHttpFetch re-checks every resolved address, never follows redirects and
 * caps the response size, so a DNS name or redirect cannot reach a blocked
 * address the hostname check missed.
 */
export function createHttpFetchBridge(): NonNullable<BridgeDependencies['httpFetch']> {
  return (url, options) => safeHttpFetch(url, options, config.SCRIPT_HTTP_ALLOWED_HOSTS);
}

/** Why nothing on the destination's queue is sent, or null. */
function whyQueueHeld(dest: ChannelDetail['destinations'][number] | undefined): string | null {
  if (!dest) return 'which the channel no longer has';
  if (!dest.enabled) return 'which is switched off';
  return dest.queueMode === 'NEVER' ? 'whose queue is off' : null;
}

/** Of silence and of error rates. The queues have an interval of their own, a setting. */
const ALERT_CHECK_INTERVAL_MS = 30_000;
/** Besides what a start and a stop go through. */
const SENDS_FROM_QUEUES: ReadonlySet<string> = new Set(['STARTED', 'PAUSED']);
/** A read on a dead connection would keep every later change from the running channels. */
const ALERTS_READ_MS = 30_000;
/** How long a server that stops waits for them: its undeploy scripts have just run. */
const ALERTS_SENT_MS = 5_000;
/** How often a start that waits for the claim reset says so. */
const CLAIM_RESET_REPORT_MS = 60_000;
const RAW_NOT_STORED = 'Not finished after a server stop: its raw content is not stored, so it cannot be run again. '
  + 'No destination was sent to, but its scripts may have run. Check whether the channel has received it again before you send it again.';
/** How long an undeploy waits for crash recovery to end the messages it was working on. */
const RECOVERY_ENDS_MS = 10_000;

interface ReceiptQueueParts extends Pick<ChannelRecovery, 'channel' | 'raiseAlert'> {
  readonly recovery: (stop: AbortSignal) => ChannelRecovery;
  /** What an earlier deployment of the channel is still working on. */
  readonly earlierWork: () => readonly Promise<void>[];
}

interface SourceFailureReport {
  readonly channelId: string;
  readonly runtime: ChannelRuntime;
  readonly error: Error;
  readonly raiseAlert: (event: Parameters<AlertManager['handleEvent']>[0]) => Promise<void>;
}

interface DeployScriptRun {
  readonly name: string;
  readonly errorType: 'DEPLOY_SCRIPT' | 'UNDEPLOY_SCRIPT';
  readonly raiseAlert: AlertEventHandler;
}

export class EngineManager {
  private readonly runtimes = new Map<string, DeployedChannel>();
  private readonly alertDeliveries = new AlertDeliveries({
    logger, journal: AlertDeliveryService, report: AlertDeliveryService.report, currentAction: AlertDeliveryService.currentAction,
    send: (delivery, signal) => this.sendAlert(delivery, signal),
  });
  private readonly sandbox: SandboxExecutor;
  private readonly serverId: string;
  /** By channel, so that an alert sent before a deploy is still known to be open after it. */
  private readonly openAlerts = new Map<string, OpenAlerts>();
  private alertTimer: ReturnType<typeof setInterval> | undefined;
  private queueTimer: ReturnType<typeof setTimeout> | undefined;
  /** The run of each channel, by its signal, whose queues were last checked. */
  private readonly queuesCheckedIn = new WeakMap<DeployedChannel, AbortSignal>();
  /** Shared by every channel. */
  private globalMap: Promise<GlobalMapProxy> | undefined;
  private readonly deploying = new Set<string>();
  /** The messages and recoveries still being worked on, by channel, whichever deployment of it began them. */
  private readonly working = new Map<string, Set<Promise<void>>>();
  /** The last claim reset of each channel, whichever deployment of it began that. */
  private readonly claimResets = new Map<string, Promise<boolean>>();
  private readonly runs = new RunsUnderWay(
    { countRun: (run) => MessageService.countRun(run), giveBackRuns: (given) => MessageService.giveBackRuns(given) },
    (given, error) => { logger.error({ runs: given, ...errorInfo(error) }, 'Runs that ended by themselves stay counted as interrupted by a server stop'); },
  );
  private alertChanges = 0;
  private alertsRefreshed = Promise.resolve();
  private alertsRefreshQueued = false;
  /** The last read of changed alerts failed. */
  private alertsStale = false;
  private startup: Promise<unknown> = Promise.resolve();
  private readonly handOffStore: HandOffStore = {
    handedTo: ({ channelId, messageId, metaDataId }) => MessageService.loadContent(channelId, messageId, metaDataId, CONTENT_TYPE.HAND_OFF),
    forget: ({ channelId, messageId, metaDataId }) => MessageService.removeContent(channelId, messageId, metaDataId, CONTENT_TYPE.HAND_OFF),
    reported: async (channelId, messageId) => {
      const state = await MessageService.sourceState(channelId, messageId);
      return state.ok ? { ok: true, value: state.value === null ? null : reportedState(state.value), error: null } : state;
    },
    isStarted: (channelId) => {
      const target = this.runtimes.get(channelId);
      return target !== undefined && whyNotTaking(target.runtime) === null;
    },
    onRepeat: (send, to) => {
      logger.info({ ...send, targetChannelId: to.channelId, targetMessageId: to.messageId }, 'A send to another channel that a server stop interrupted had been delivered there; it is not sent again');
    },
    onUnread: (send, error) => {
      logger.error({ ...send, ...errorInfo(error) }, 'Could not read or remove what the target channel recorded for a send; a send that a server stop interrupts may be delivered twice');
    },
    pause: pauseBeforeNextLook,
  };

  constructor(serverId?: string) {
    AlertService.onChange(() => {
      this.alertChanges += 1;
      void this.refreshAlerts();
    });
    this.sandbox = new VmSandboxExecutor({
      collections: createCollectionBridge(),
      getResource: createResourceBridge(),
      httpFetch: createHttpFetchBridge(),
      httpAllowedHosts: config.SCRIPT_HTTP_ALLOWED_HOSTS,
      dbQuery: createDbQueryBridge(),
      routeMessage: async (channelName, rawData) => forScript('routeMessage', await this.routeMessage(channelName, rawData)),
    });
    this.serverId = serverId ?? 'server-01';
  }

  private resolveChannelIdByName(name: string): string | undefined {
    for (const [id, deployed] of this.runtimes) {
      if (deployed.config.name === name) return id;
    }
    return undefined;
  }

  async routeMessage(channelName: string, rawData: string): Promise<Result<RouteMessageResult>> {
    return tryCatch(async () => {
      const refusal = hopRefusal(channelName);
      if (refusal !== null) throw new RefusedCallError(refusal);
      const targetId = this.resolveChannelIdByName(channelName);
      if (!targetId) {
        throw new Error(`routeMessage: no deployed channel named "${channelName}"`);
      }
      const result = await onNextHop((from) => this.sendMessage(targetId, rawData, { connectorType: SCRIPT_HAND_OFF, ...from }));
      if (!result.ok) throw new Error(result.error.message, { cause: result.error });
      const { messageId, status, response } = result.value;
      const failed = status === DISPATCH_STATUS.ERROR;
      return {
        success: !failed,
        messageId,
        filtered: status === DISPATCH_STATUS.FILTERED,
        ...(failed ? { error: `Channel "${channelName}" recorded message ${String(messageId)} with an ERROR status` } : {}),
        ...(response === undefined ? {} : { response }),
        ...charsetFlag(result.value),
      };
    });
  }

  /**
   * The bundle's channel has its configuration map references resolved.
   * Nothing a save changes is read from the database here, so a recorded
   * deployment runs as it was deployed (#225).
   */
  async deploy(bundle: DeploymentBundle): Promise<void> {
    const { channel } = bundle;
    if (this.runtimes.has(channel.id)) {
      throw new Error(`Channel ${channel.id} is already deployed`);
    }
    // Deploy awaits many things before the runtime is registered, so two
    // requests for the same channel could otherwise both get this far and
    // open the same port twice.
    if (this.deploying.has(channel.id)) {
      throw new Error(`Channel ${channel.id} is already being deployed`);
    }
    this.deploying.add(channel.id);
    try {
      await this.deployChannel(bundle);
    } finally {
      this.deploying.delete(channel.id);
    }
  }

  /**
   * What waits on receipt in a channel is run only once `work` has ended: it may hand on to a channel
   * whose turn to deploy has not come.
   */
  async deployAll<T>(work: () => Promise<T>): Promise<T> {
    const deployed = work();
    this.startup = deployed;
    return deployed;
  }

  private async deployChannel(bundle: DeploymentBundle): Promise<void> {
    const { channel } = bundle;
    const answersOnReceipt = channel.responseMode === RESPONSE_MODE.AUTO_BEFORE;
    const dataTypeOptions = refuseUndeployable(channel);
    const storageMode = channel.messageStorageMode as MessageStorageMode;

    const runtime = new ChannelRuntime();
    const gcm = new GlobalChannelMap();

    const store = createMessageStoreAdapter({
      messageStorageMode: storageMode,
      removeContentOnCompletion: channel.removeContentOnCompletion,
      removeAttachmentsOnCompletion: channel.removeAttachmentsOnCompletion,
      encryptData: channel.encryptData,
    });

    const { source, destinations } = await buildConnectors(channel);

    // Alerts, the configuration map and the global map are server settings,
    // read live at every deploy; the channel's own code comes from the bundle.
    const { alertChanges } = this;
    const [enabledAlerts, configMapResult, globalMapProxyInstance] = await Promise.all([
      AlertService.listEnabled(),
      ConfigMapService.list(),
      this.sharedGlobalMap(channel.id),
    ]);

    // Fail loud, never silent: a channel deployed without its alerts, config map or
    // global map would run with different behaviour from the one it was configured with.
    if (!enabledAlerts.ok) throw deployLoadError(channel.id, 'alerts', enabledAlerts.error);
    if (!configMapResult.ok) throw deployLoadError(channel.id, 'the configuration map', configMapResult.error);

    const templates = templateData(bundle);
    const filterTransformerData = filterTransformerDataOf(channel);

    const scripts = await this.compileChannelScripts(
      channel, templates, bundle.globalScripts, filterTransformerData,
    );

    const destConfigs: DestinationConfig[] = await this.buildDestinationConfigs(
      channel, templates, filterTransformerData,
    );
    const outboundTemplate = filterTransformerData.outboundTemplates.get(null);
    const routedAs = outboundTemplate ?? { dataType: channel.inboundDataType, options: dataTypeOptions };
    const sentAs: SentAs = new Map(destConfigs.map((d) => [d.metaDataId, d.outboundTemplate ?? routedAs]));

    const alertManager = new AlertManager({
      logger, channelName: channel.name,
      deliver: (delivery) => { this.alertDeliveries.start(delivery); },
      takeBack: (alertId, channelId) => this.alertDeliveries.takeBack(alertId, channelId),
    }, this.openAlertsOf(channel.id));
    alertManager.loadAlerts(alertsFor(channel.id, enabledAlerts.value));

    const raiseAlert = this.alertRaiser(alertManager);

    // A Kafka or AMQP source stops itself when a message keeps failing to store;
    // the channel must not then look STARTED while nothing is read.
    // The runtime identifies this deployment (and its source): a report that
    // arrives after an undeploy and redeploy must not stop the new one.
    source.setFatalHandler?.((error) => { void this.stopAfterSourceFailure({ channelId: channel.id, runtime, error, raiseAlert }); });
    alertOnOutages(source, { channelId: channel.id, runtime, raiseAlert });
    source.setInputLookup?.((correlationIds) => inputStates(channel.id, correlationIds));

    const configMapRecord: Record<string, unknown> = {};
    for (const entry of configMapResult.value) {
      configMapRecord[`${entry.category}.${entry.name}`] = entry.value;
    }
    const maps: ChannelMaps = { gcm, globalMap: globalMapProxyInstance, configMap: Object.freeze(configMapRecord) };

    // JavaScript connectors run their scripts with the same code templates and
    // maps as the rest of the channel (compiled once, here).
    await this.wireJavaScriptSource(channel, source, templates, maps);
    await this.wireJavaScriptDestinations(channel, destinations, templates, maps, store, sentAs);

    // Deploy scripts set the channel up (lookup tables, counters), so a channel
    // whose deploy script failed must not start half-configured: fail the deploy.
    if (scripts.globalDeploy) {
      await this.runDeployScript(scripts.globalDeploy, channel, maps, { name: 'Global deploy', errorType: 'DEPLOY_SCRIPT', raiseAlert });
    }
    if (scripts.deploy) {
      await this.runDeployScript(scripts.deploy, channel, maps, { name: 'Deploy', errorType: 'DEPLOY_SCRIPT', raiseAlert });
    }

    const messageFor = (metaDataId: number, messageId: number, content: string): ConnectorMessage => ({
      channelId: channel.id, messageId, metaDataId, content, dataType: sentAs.get(metaDataId)?.dataType ?? routedAs.dataType,
    });
    const variablesUsed: VariablesUsed = (metaDataId, messageId, content) =>
      destinations.get(metaDataId)?.variablesUsed(messageFor(metaDataId, messageId, content)) ?? [];
    const changedForAll = Boolean(scripts.globalPreprocessor ?? scripts.preprocessor ?? scripts.sourceTransformer);
    const missingInput = new Map(destConfigs.flatMap(({ metaDataId, scripts: { transformer }, template }) => {
      const destination = destinations.get(metaDataId);
      return destination?.missingInput
        ? [[metaDataId, { of: destination.missingInput.bind(destination), sendsAsReceived: !changedForAll && !transformer && template === undefined }] as const]
        : [];
    }));

    const pipelineConfig: PipelineConfig = {
      channelId: channel.id,
      serverId: this.serverId,
      dataType: channel.inboundDataType,
      dataTypeOptions,
      ...(outboundTemplate ? { outboundTemplate } : {}),
      scripts,
      destinations: destConfigs,
      globalChannelMap: gcm,
      globalMapProxy: globalMapProxyInstance,
      configMap: maps.configMap,
      scriptTimeoutMs: channel.scriptTimeoutSeconds * 1_000,
      responseSource: toResponseSource(channel.responseMode, channel.responseConnectorName),
      metadataColumns: channel.metadataColumns.flatMap((c) =>
        c.mappingExpression ? [{ name: c.name, dataType: c.dataType, mapping: c.mappingExpression }] : []),
      variablesUsed,
      onError: raiseAlert,
      onStoreFailure: logStoreFailure,
      onReadFailure: logReadFailure,
      scriptLog: serverScriptLog,
      onTiming: logger.level === 'debug' || logger.level === 'trace'
        ? (messageId, totalMs, stages) => {
            logger.debug(
              { channelId: channel.id, channelName: channel.name, messageId, totalMs, stages },
              'Pipeline timing',
            );
          }
        : undefined,
    };

    const connectorTypes = new Map(channel.destinations.map((d) => [d.metaDataId, d.connectorType]));
    const channelTargets = new Map(channel.destinations.flatMap((d) =>
      d.connectorType === 'CHANNEL' ? [[d.metaDataId, String(d.properties['targetChannelId'] ?? '')] as const] : []));
    const runsScript = new Set(channel.destinations.flatMap((d) => (d.connectorType === 'JAVASCRIPT' ? [d.metaDataId] : [])));
    // The pipeline's sends are the first of their destination, so there is no earlier one to ask about.
    const sendVia = (firstSend: boolean): SendToDestination => async (metaDataId, messageId, content, signal, correlationId, variables, maps) => {
      const connector = destinations.get(metaDataId);
      if (!connector) {
        return tryCatch(() => { throw new Error(`Destination ${String(metaDataId)} not found`); });
      }
      // As the pipeline sends them: an empty set, which the queue and recovery read from the store, is none.
      const sent = variables && Object.keys(variables).length > 0 ? variables : undefined;
      const key = { channelId: channel.id, messageId, metaDataId };
      const ending = (): AbortSignal => sendSignal(connectorTypes.get(metaDataId) ?? '', signal);
      // From when it begins: a Channel Writer may first have waited for the target.
      const send = async (): Promise<Result<DestinationResponse>> => {
        const called = await tryCatch(async () => connector.send({ ...messageFor(metaDataId, messageId, content), correlationId, variables: sent, maps }, ending()));
        // One that throws fails this send, not the whole message with its other destinations.
        return called.ok ? called.value : called;
      };
      const target = channelTargets.get(metaDataId);
      if (target === undefined) return firstSend || !runsScript.has(metaDataId) ? send() : onStoredHops(store, key, send, notHandedOn);
      const once = (to: string | null): Promise<Result<DestinationResponse>> =>
        sendOnce({ key, target: to, halt: signal, waitUntil: ending(), send }, this.handOffStore);
      if (firstSend) return once(null);
      const resolved = resolveTarget(target, sent);
      return onStoredHops(store, key, () => once(resolved.includes('${') ? null : resolved), notHandedOn);
    };
    const sendFn = sendVia(false);
    const processor = new MessageProcessor(
      this.sandbox, store, sendVia(true), pipelineConfig, DEFAULT_EXECUTION_OPTIONS,
    );
    const transformsResponse = new Set(destConfigs.flatMap((d) => (d.scripts.responseTransformer ? [d.metaDataId] : [])));
    const transformResponse: TransformResponse = async (messageId, metaDataId, delivered, signal) => {
      if (!transformsResponse.has(metaDataId)) return;
      await onStoredHops(store, { channelId: channel.id, messageId, metaDataId }, () => processor.transformLaterResponse(messageId, metaDataId, delivered, signal));
    };

    // A Channel Writer's send runs the scripts of its target.
    const mayStopServer = ({ metaDataId, connectorType }: (typeof channel.destinations)[number]): boolean =>
      connectorType === 'JAVASCRIPT' || connectorType === 'CHANNEL' || transformsResponse.has(metaDataId);
    // Its message was counted when it ran, but for one that a crash ended before.
    const countLaterFailure = (): void => { alertManager.countOutcome({ messages: 0, failed: 1 }, Date.now()); };
    const queueConsumers: QueueConsumer[] = [];
    for (const dest of channel.destinations) {
      if (whyQueueHeld(dest) !== null) continue;
      const queueConfig: QueueConsumerConfig = {
        channelId: channel.id,
        metaDataId: dest.metaDataId,
        serverId: this.serverId,
        retryCount: dest.retryCount ?? 0,
        rotate: dest.rotateQueue === true,
        retryIntervalMs: dest.retryIntervalMs ?? 10_000,
        batchSize: 10,
        pollIntervalMs: 1_000,
        onError: raiseAlert,
        onGaveUp: countLaterFailure,
        onStoreFailure: logStoreFailure,
        onReadFailure: logReadFailure,
        transformResponse,
        runsScript: runsScript.has(dest.metaDataId),
        runs: mayStopServer(dest) ? this.runCounter(channel.id, dest.metaDataId) : undefined,
      };
      queueConsumers.push(new QueueConsumer(queueConfig, store, sendFn));
    }

    const batched = channel.sourceConnectorProperties['processBatch'] === true;

    // Used by the source connector and the sendMessage API.
    const activity = { lastAt: Date.now(), received: false };
    const noteReceived = (): void => { Object.assign(activity, { lastAt: Date.now(), received: true }); };
    // Set by a hand-off, a reprocess, and a source whose input is found by it.
    const correlationIdIn = (sourceMap: Record<string, unknown> | undefined): string | undefined =>
      (typeof sourceMap?.['correlationId'] === 'string' ? sourceMap['correlationId'] : undefined);
    const processOne = async (rawContent: string, sourceMap?: Record<string, unknown>, received?: ReceivedMessage, hooks?: MessageHooks): Promise<Result<SourceDispatchOutcome>> => {
      if (!received) noteReceived();
      // Made here when nothing gave one, for what the message hands on.
      const correlationId = received?.correlationId ?? correlationIdIn(sourceMap) ?? randomUUID();
      let run: MessageRun | undefined;
      const onStored = (messageId: number): void => {
        run = { channelId: channel.id, messageId, metaDataId: 0 };
        this.runs.first(run);
        hooks?.onStored?.();
      };
      const result = await withCorrelationId(correlationId, () => processor.processMessage(
        { rawContent, sourceMap: sourceMap ?? {}, correlationId, received, onStored: received ? undefined : onStored, origin: hooks?.origin, variablesWanted: hooks?.variablesWanted },
        // Aborted by a halt, which cancels the scripts and sends in progress.
        // There is no deadline for the message as a whole: each script is
        // limited by the channel's script timeout and each send by its
        // connector's timeout.
        hooks?.haltSignal ?? runtime.haltSignal,
      ));
      if (run) await this.runs.end(run, true);
      alertManager.countOutcome({ messages: 1, failed: result.ok && result.value.status !== 'ERROR' ? 0 : 1 }, Date.now());
      if (!result.ok) return result;
      messagesProcessedTotal.inc();
      // Surface the pipeline's final status so the source connector can build the
      // right response (MLLP: PROCESSED→AA, ERROR→AE, FILTERED→AA), as the
      // channel's response mode defines it.
      const outcome = isHandedOn(sourceMap ?? {}) ? toHandOffOutcome : toSourceOutcome;
      return { ok: true, value: outcome(result.value, channel.responseMode), error: null };
    };

    const recovery = (runSignal: AbortSignal): ChannelRecovery => ({
      channel, store, sendFn, destinations: destConfigs, variablesUsed, transformResponse, raiseAlert, countLaterFailure, runSignal, haltSignal: runtime.haltSignal,
      runAgain: (message, raw, sourceMap) => withHopsOf(sourceMap, () => processOne(raw, sourceMap, message)),
    });
    const receiptQueue = answersOnReceipt ? this.receiptQueueFor({ channel, raiseAlert, recovery, earlierWork: () => earlierWork }) : null;
    const notTaken = (error: Error): Result<SourceDispatchOutcome> => {
      alertManager.countOutcome({ messages: 1, failed: 1 }, Date.now());
      return fail(error);
    };
    /** All of them or none: they are stored to wait, and the sender is told so. */
    const receive = async (parts: readonly string[], sourceMap: Record<string, unknown>, hooks?: MessageHooks): Promise<Result<SourceDispatchOutcome>> => {
      noteReceived();
      // The store would keep U+FFFD in its place, and the message be run so.
      const half = parts.map((part) => loneSurrogate(part)).find((found) => found !== null);
      if (half) {
        const errorMessage = `A message was not taken: it holds ${halfCharacter(half)}`;
        // Not every source offers it again. A batch that is not taken has its own alert.
        if (!batched) await raiseAlert({ channelId: channel.id, errorTypes: ['SOURCE_CONNECTOR'], errorMessage, timestamp: Date.now() });
        return notTaken(new Error(errorMessage));
      }
      const correlationId = correlationIdIn(sourceMap);
      const stored = await store.receiveMessages(channel.id, this.serverId, parts.map((part) => ({
        contentRows: receivedContent(part, sourceMap, channel.inboundDataType), correlationId, origin: hooks?.origin,
      })));
      if (!stored.ok) return notTaken(new Error(`Failed to initialize message: ${stored.error.message}`, { cause: stored.error }));
      hooks?.onStored?.();
      receiptQueue?.wake();
      return { ok: true, value: { messageId: stored.value.at(-1)!.messageId, status: DISPATCH_STATUS.PROCESSED, queued: true }, error: null };
    };
    const take = (rawContent: string, sourceMap?: Record<string, unknown>, hooks?: MessageHooks): Promise<Result<SourceDispatchOutcome>> =>
      this.track(channel.id, answersOnReceipt ? receive([rawContent], sourceMap ?? {}, hooks) : processOne(rawContent, sourceMap, undefined, hooks));
    const processMessage = (rawContent: string, sourceMap?: Record<string, unknown>, originalMessageId?: number): Promise<Result<SourceDispatchOutcome>> =>
      take(rawContent, sourceMap, { origin: { originalMessageId } });

    const processHl7Batch = async (raw: { readonly content: string; readonly sourceMap: Record<string, unknown>; readonly variablesWanted?: readonly string[] | undefined }): Promise<Result<SourceDispatchOutcome>> => {
      // Read once: a halt issues a new signal, which the messages after it must not take.
      const { haltSignal } = runtime;
      const rules = { ...batchRulesFor(channel), split: splitHl7Batch };
      const parts = answersOnReceipt && !rules.offeredOnce ? tryCatch(() => splitBatch(raw.content, rules)) : null;
      const result = parts === null
        ? await processBatch(raw.content, { ...rules, haltSignal, processOne: (part) => take(part, raw.sourceMap, { haltSignal, variablesWanted: raw.variablesWanted }) })
        : parts.ok ? await this.track(channel.id, receive(parts.value, raw.sourceMap)) : fail<SourceDispatchOutcome>(parts.error);
      if (result.ok) return result;
      // Someone halted the channel; nothing failed, and the source offers the batch again.
      if (result.error.message.startsWith(BATCH_HALTED)) {
        logger.warn({ channelId: channel.id, ...errorInfo(result.error) }, 'HL7 batch ended by a halt; it is not taken');
        return result;
      }
      logger.error({ channelId: channel.id, ...errorInfo(result.error) }, 'HL7 batch not recorded whole');
      await raiseAlert({ channelId: channel.id, errorTypes: ['SOURCE_CONNECTOR'], errorMessage: `HL7 batch not recorded whole: ${result.error.message}`, timestamp: Date.now() });
      return result;
    };

    // Not for a batch, whose parts share one send: one recorded part would read as the whole batch. Not
    // without the raw content either: recovery cannot run the message again, so the sender has to.
    const recordsHandOffs = channel.sourceConnectorType === 'CHANNEL' && shouldStoreContent(storageMode, CONTENT_TYPE.RAW);
    const runtimeConfig: ChannelRuntimeConfig = {
      channelId: channel.id,
      source,
      destinations,
      queues: receiptQueue === null ? queueConsumers : [...queueConsumers, receiptQueue],
      onMessage: async (raw) => (batched
        ? processHl7Batch(raw)
        : take(raw.content, raw.sourceMap, {
          onStored: () => raw.onStored?.({ recoverable: shouldStoreContent(storageMode, CONTENT_TYPE.RAW) }),
          origin: recordsHandOffs ? { handOff: handOffIn(raw.sourceMap) ?? undefined } : undefined,
          variablesWanted: raw.variablesWanted,
        })),
    };

    // Taken before the channel can receive anything: every unprocessed message
    // up to this id was left by an earlier run.
    const recoveryHorizon = await MessageService.getLatestMessageId(channel.id);
    const earlierWork = [...(this.working.get(channel.id) ?? [])];

    const result = await runtime.deploy(runtimeConfig);
    if (!result.ok) {
      throw runtimeNotDeployed(result.error);
    }

    let claimsReset: Promise<void> | null = null;
    const resetClaimsOnce = async (): Promise<void> => {
      claimsReset ??= this.resetClaims(channel).then((complete) => { if (!complete) claimsReset = null; });
      await this.endsUnlessStopped(channel.id, claimsReset, {
        runSignal: runtime.runSignal, raiseAlert, everyMs: CLAIM_RESET_REPORT_MS,
        waiting: 'The queues of the channel do not send yet: the release of what a server stop left claimed has not ended',
      });
    };

    // Recover messages left unprocessed by a prior crash/restart on the first
    // start. Best-effort: failures are logged, never allowed to abort a start.
    let heldReported = false;
    let recovered = false;
    let recovering = Promise.resolve();
    const recoverOnce = (): Promise<void> => {
      const { runSignal } = runtime;
      const thisRun = recovery(runSignal);
      const run = async (): Promise<void> => {
        if ((recovered && heldReported) || !(await this.earlierWorkEnds(channel.id, earlierWork, { runSignal, raiseAlert }))) return;
        // The receipt queue also ends what a crash left, in its turn.
        recovered ||= answersOnReceipt || await this.recoverChannel(thisRun, recoveryHorizon);
        // Only then: recovery, and what an earlier deployment was sending, may have put some on a queue.
        heldReported ||= recovered && await this.reportHeldQueues(channel, raiseAlert);
      };
      // An interrupted one may still be ending its sends.
      recovering = this.track(channel.id, recovering.then(run, run));
      runtime.runInBackground(recovering);
      return recovering;
    };

    this.runtimes.set(channel.id, { channelId: channel.id, runtime, config: channel, globalChannelMap: gcm, globalMapProxy: globalMapProxyInstance, configMap: maps.configMap, alertManager, queueConsumers, receiptQueue, scripts, processMessage, variablesUsed, missingInput, recoverOnce, resetClaimsOnce, activity });
    if (alertChanges !== this.alertChanges) void this.refreshAlerts();
    this.alertTimer ??= setInterval(() => { this.checkSilentChannels(); this.checkErrorRates(); }, ALERT_CHECK_INTERVAL_MS).unref();
    this.queueTimer ??= this.queueCheckIn(QUEUE_CHECK_SECONDS.default * 1_000);
  }

  /**
   * Their messages are kept, and the data pruner leaves them alone; nobody would otherwise hear that
   * they wait. False when that could not be read.
   */
  private async reportHeldQueues(channel: ChannelDetail, raiseAlert: AlertEventHandler): Promise<boolean> {
    const queues = await MessageService.waitingByDestination(channel.id);
    if (!queues.ok) {
      logger.error({ channelId: channel.id, ...errorInfo(queues.error) }, 'Could not read whether messages wait on a queue that nothing is sent from');
      return false;
    }
    const held: string[] = [];
    for (const { metaDataId, waiting, notKnown } of queues.value) {
      const destination = channel.destinations.find((d) => d.metaDataId === metaDataId);
      const queueHeld = whyQueueHeld(destination);
      const count = queueHeld === null ? notKnown : waiting;
      if (count === 0) continue;
      const why = queueHeld ?? 'put there before destinations kept their numbers, so it is not known that they are for it';
      held.push(`${String(count)} for ${destination ? `"${destination.name}"` : `destination ${String(metaDataId)}`}, ${why}`);
      logger.error({ channelId: channel.id, metaDataId, waiting: count, why }, 'Messages wait on a queue and are kept, not sent');
      emitEvent({
        level: 'WARN', name: EVENT_NAME.QUEUE_HELD, outcome: 'SUCCESS', userId: null, channelId: channel.id,
        serverId: null, ipAddress: null, attributes: { metaDataId, waiting: count, destination: destination?.name ?? null, why },
      });
    }
    // One alert: an alert is sent at most once a minute.
    if (held.length > 0) {
      await raiseAlert({ channelId: channel.id, errorTypes: ['DESTINATION_CONNECTOR'], errorMessage: `Messages wait on a queue and are kept, not sent: ${held.join('; ')}`, timestamp: Date.now() });
    }
    return true;
  }

  /**
   * Claims a queue consumer held when the server stopped go back to QUEUED. No consumer of the channel
   * may run meanwhile: a message it had just claimed would read QUEUED while it is being sent, and could
   * be deleted then (#468). So a reset that an earlier deployment left under way ends first.
   * False when some could not be released.
   */
  private resetClaims(channel: ChannelDetail): Promise<boolean> {
    const run = async (): Promise<boolean> => {
      const queues = await MessageService.waitingByDestination(channel.id);
      if (!queues.ok) {
        logger.error({ channelId: channel.id, ...errorInfo(queues.error) }, 'Could not read which destinations messages wait for; the next start of the channel tries again');
      }
      let complete = queues.ok;
      for (const { metaDataId } of queues.ok ? queues.value : channel.destinations) {
        const reset = await MessageService.resetPending(channel.id, metaDataId);
        if (!reset.ok) {
          complete = false;
          logger.error({ channelId: channel.id, metaDataId, ...errorInfo(reset.error) }, 'Failed to reset PENDING messages; the next start of the channel tries again');
        }
      }
      return complete;
    };
    const reset = (this.claimResets.get(channel.id) ?? Promise.resolve()).then(run, run);
    this.claimResets.set(channel.id, reset);
    return reset;
  }

  private track<T>(channelId: string, work: Promise<T>): Promise<T> {
    const working = this.working.get(channelId) ?? new Set<Promise<void>>();
    this.working.set(channelId, working);
    const ended = (): void => { working.delete(tracked); };
    const tracked: Promise<void> = work.then(ended, ended);
    working.add(tracked);
    return work;
  }

  /**
   * A message that an earlier deployment is still working on is unprocessed too, and recovering it
   * would send it twice. False when the channel began to stop first: recovery is then for the next start.
   */
  private async earlierWorkEnds(
    channelId: string,
    earlierWork: readonly Promise<void>[],
    { runSignal, raiseAlert }: Pick<ChannelRecovery, 'runSignal' | 'raiseAlert'>,
  ): Promise<boolean> {
    if (earlierWork.length === 0) return true;
    return this.endsUnlessStopped(channelId, Promise.all(earlierWork), {
      runSignal, raiseAlert, everyMs: SEND_BACKSTOP_MS,
      waiting: 'Crash recovery is waiting: an earlier deployment of the channel is still sending a message',
    });
  }

  /** Waits as long as it takes, and says so each time `everyMs` has passed. False when the channel began to stop first. */
  private async endsUnlessStopped(
    channelId: string,
    work: Promise<unknown>,
    { runSignal, raiseAlert, everyMs, waiting }: Pick<ChannelRecovery, 'runSignal' | 'raiseAlert'> & { readonly everyMs: number; readonly waiting: string },
  ): Promise<boolean> {
    while (!(await settleWithin(work, everyMs, runSignal))) {
      if (runSignal.aborted) return false;
      const errorMessage = `${waiting}. If that never ends, restart the server`;
      logger.error({ channelId }, errorMessage);
      await raiseAlert({ channelId, errorTypes: ['DESTINATION_CONNECTOR'], errorMessage, timestamp: Date.now() });
    }
    return true;
  }

  /**
   * Stops the channel so the dashboard shows it stopped. The failed message
   * stays on its queue or topic until an operator fixes the cause and starts
   * the channel again.
   */
  private async stopAfterSourceFailure(report: SourceFailureReport): Promise<void> {
    const { channelId, runtime, error, raiseAlert } = report;
    const deployed = this.runtimes.get(channelId);
    const state = runtime.getState();
    // Only the running deployment that registered the handler may stop the
    // channel; a late report from a stopped or replaced one is logged and dropped.
    if (!deployed || deployed.runtime !== runtime || (state !== 'STARTED' && state !== 'PAUSED')) {
      logger.warn({ channelId, state, ...errorInfo(error) }, 'Ignoring a fatal source report from a source that is no longer running');
      return;
    }
    logger.error({ channelId, ...errorInfo(error) }, 'Source connector stopped after a fatal error; stopping the channel');
    emitEvent({
      level: 'ERROR', name: 'CHANNEL_STOPPED', outcome: 'FAILURE', userId: null, channelId,
      serverId: null, ipAddress: null, attributes: { reason: 'SOURCE_FAILED', error: error.message },
    });
    await raiseAlert({ channelId, errorTypes: ['SOURCE_CONNECTOR'], errorMessage: error.message, timestamp: Date.now() });

    const stopped = await deployed.runtime.stop();
    if (!stopped.ok) {
      logger.error({ channelId, ...errorInfo(stopped.error) }, 'Could not stop the channel after its source failed');
    }
    emitToChannelAudience(channelId, SOCKET_EVENT.CHANNEL_STATE, { channelId, state: deployed.runtime.getState() });
  }

  /** Gives every deployed channel the alerts as they are saved now. Changes that come at once share one read. Never rejects. */
  private refreshAlerts(): Promise<void> {
    if (!this.alertsRefreshQueued) {
      this.alertsRefreshQueued = true;
      this.alertsRefreshed = this.alertsRefreshed.then(() => {
        this.alertsRefreshQueued = false;
        return this.readAlerts();
      });
    }
    return this.alertsRefreshed;
  }

  private async readAlerts(): Promise<void> {
    const read = await tryCatch(async () => {
      const reading = AlertService.listEnabled();
      if (!(await settleWithin(reading, ALERTS_READ_MS))) throw new Error(`No answer within ${String(ALERTS_READ_MS / 1_000)} s`);
      const enabled = await reading;
      if (!enabled.ok) throw enabled.error;
      for (const { channelId, alertManager } of this.runtimes.values()) alertManager.loadAlerts(alertsFor(channelId, enabled.value));
      // Also of a channel that is not deployed now: an alert switched off and on again by its next deploy looks unchanged there.
      for (const [channelId, open] of this.openAlerts) open.keep(alertsFor(channelId, enabled.value));
    });
    this.alertsStale = !read.ok;
    if (!read.ok) logger.error(errorInfo(read.error), 'Changed alerts could not be read: the running channels keep those they have, and it is tried again');
  }

  /**
   * A channel that is not STARTED restarts its silence clock, so stopping it
   * never alerts and a restart gets a full window before the first alert.
   */
  checkSilentChannels(now: number = Date.now()): void {
    if (this.alertsStale) void this.refreshAlerts();
    for (const deployed of this.runtimes.values()) {
      if (deployed.runtime.getState() !== 'STARTED') {
        deployed.activity.lastAt = now;
        continue;
      }
      const { channelId, alertManager, activity } = deployed;
      alertCheck(channelId, 'NO_MESSAGES alert check failed', () => {
        if (activity.received) alertManager.endSilence(channelId, now);
        activity.received = false;
        alertManager.checkSilence(channelId, activity.lastAt, now);
      });
    }
  }

  checkErrorRates(now: number = Date.now()): void {
    for (const { channelId, alertManager, runtime } of this.runtimes.values()) {
      alertCheck(channelId, 'ERROR_RATE alert check failed', () => {
        if (!SENDS_FROM_QUEUES.has(runtime.getState())) alertManager.forgetRates();
        alertManager.checkErrorRate(channelId, now);
      });
    }
  }

  /** One after the other, so that a slow read is never joined by the next. */
  private queueCheckIn(ms: number): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      void this.checkQueueDepths().then(queueCheckMs).then((next) => {
        if (this.queueTimer === timer) this.queueTimer = this.queueCheckIn(next);
      });
    }, ms).unref();
    return timer;
  }

  async checkQueueDepths(now: number = Date.now()): Promise<void> {
    const watched = [...this.runtimes.values()].filter((deployed) => this.watchesQueuesNow(deployed));
    if (watched.length === 0) return;
    const queues = watched.flatMap(({ channelId, config: { destinations }, receiptQueue }) =>
      [...(receiptQueue === null ? [] : [0]), ...destinations.map((d) => d.metaDataId)].map((metaDataId) => ({ channelId, metaDataId })));
    const reading = QueueManagerService.readQueues(queues);
    const read = await settleWithin(reading, QUEUE_READ_MS) ? await reading : fail<never>(new Error(`No answer within ${String(QUEUE_READ_MS / 1_000)} s`));
    if (!read.ok) {
      logger.error(errorInfo(read.error), 'The message queues could not be read for the alerts on them: it is tried again at the next check');
      return;
    }
    for (const { channelId, alertManager, config: { destinations } } of watched) {
      const readings = read.value.filter((q) => q.channelId === channelId).map(({ metaDataId, waiting, oldestAgeMs }) => ({
        metaDataId, waiting, oldestAgeMs, name: destinations.find((d) => d.metaDataId === metaDataId)?.name ?? 'Source',
      }));
      alertCheck(channelId, 'QUEUE_DEPTH alert check failed', () => { alertManager.checkQueues(channelId, readings, now); });
    }
  }

  /** A channel that was stopped since the last check begins again, also when it runs by now. */
  private watchesQueuesNow(deployed: DeployedChannel): boolean {
    const { runtime, alertManager, channelId } = deployed;
    const { runSignal } = runtime;
    const runs = SENDS_FROM_QUEUES.has(runtime.getState());
    if (!runs || this.queuesCheckedIn.get(deployed) !== runSignal) alertManager.forgetQueues();
    this.queuesCheckedIn.set(deployed, runSignal);
    return runs && alertManager.watchesQueues(channelId);
  }

  /** Nothing works on the channel's messages. It reads STOPPED once its queues have ended, and what outlives a halt is in `working`. */
  isAtRest(channelId: string): boolean {
    const state = this.runtimes.get(channelId)?.runtime.getState() ?? 'STOPPED';
    return state === 'STOPPED' && (this.working.get(channelId)?.size ?? 0) === 0;
  }

  getRuntime(channelId: string): DeployedChannel | undefined {
    return this.runtimes.get(channelId);
  }

  getAll(): ReadonlyMap<string, DeployedChannel> {
    return this.runtimes;
  }

  /** NOT_FOUND when not deployed, CONFLICT when not STARTED; the send-message API maps them to HTTP statuses. */
  takingMessages(channelId: string): Result<DeployedChannel> {
    return tryCatch(() => {
      const deployed = this.runtimes.get(channelId);
      if (!deployed) {
        throw new ServiceError('NOT_FOUND', `Channel ${channelId} is not deployed`);
      }
      const why = whyNotTaking(deployed.runtime);
      if (why !== null) {
        throw new ServiceError('CONFLICT', `Channel is ${why}, must be STARTED to receive messages`);
      }
      return deployed;
    });
  }

  /** Refused as `takingMessages` refuses, with nothing stored. INTERNAL when it failed after that: the message may be stored (D-459). */
  async sendMessage(channelId: string, content: string, sourceMap: Record<string, unknown> = {}): Promise<Result<SourceDispatchOutcome>> {
    return tryCatch(async () => {
      const deployed = this.takingMessages(channelId);
      if (!deployed.ok) throw deployed.error;
      const result = await deployed.value.processMessage(content, sourceMap);
      if (!result.ok) {
        throw new ServiceError('INTERNAL', result.error.message, undefined, { cause: result.error });
      }
      return result.value;
    });
  }

  async undeploy(channelId: string): Promise<void> {
    const deployed = this.runtimes.get(channelId);
    if (!deployed) {
      throw new Error(`Channel ${channelId} is not deployed`);
    }

    // Stop first: runtime.undeploy() requires STOPPED, and undeploy must never
    // throw on a STARTED channel (that would sever in-flight messages and skip
    // the rest of the teardown).
    const state = deployed.runtime.getState();
    if (state === 'STARTED' || state === 'PAUSED') {
      const stopResult = await deployed.runtime.stop();
      if (!stopResult.ok) {
        // Fall back to a force-halt so teardown can still proceed.
        const halted = await deployed.runtime.halt();
        if (!halted.ok) logger.error({ channelId, ...errorInfo(halted.error) }, 'A connector did not halt while its channel was being undeployed');
      }
    }

    // A halt does not wait for recovery, and its sends are to end before their destinations are undeployed.
    if (!(await deployed.runtime.backgroundEnds(RECOVERY_ENDS_MS))) {
      logger.error({ channelId }, 'Undeploying a channel whose crash recovery is still sending a message');
    }
    // Nothing has been torn down yet.
    if (deployed.runtime.getState() !== 'STOPPED') {
      throw new ServiceError('CONFLICT', `Cannot undeploy: channel is ${deployed.runtime.getState()}`);
    }

    // A failing undeploy script is logged and the teardown carries on: refusing
    // to undeploy would leave a channel nobody can stop.
    const maps: ChannelMaps = { gcm: deployed.globalChannelMap, globalMap: deployed.globalMapProxy, configMap: deployed.configMap };
    for (const [script, name] of [[deployed.scripts.undeploy, 'Undeploy'], [deployed.scripts.globalUndeploy, 'Global undeploy']] as const) {
      if (!script) continue;
      try {
        await this.runDeployScript(script, deployed.config, maps, { name, errorType: 'UNDEPLOY_SCRIPT', raiseAlert: this.alertRaiser(deployed.alertManager) });
      } catch (error) {
        logger.error({ ...errorInfo(error), channelId }, 'Undeploy script failed; continuing with undeploy');
      }
    }

    deployed.globalChannelMap.clear();
    deployed.alertManager.clearThrottleState();
    // The global map belongs to every channel, so save it but keep it running.
    await deployed.globalMapProxy.flush();

    const result = await deployed.runtime.undeploy();
    if (!result.ok) {
      throw new Error('Failed to undeploy channel runtime');
    }

    this.runtimes.delete(channelId);
  }

  /**
   * Recover unprocessed messages for a freshly deployed channel.
   *
   * - A message not routed yet is run again from its stored raw content, as the same message. Without
   *   that it ends in ERROR.
   * - RECEIVED destination messages are redispatched from their stored SENT content and variables.
   * QUEUED messages are left for the queue consumers.
   * Resolves false when it is to go on at the next start.
   */
  private async recoverChannel(recovery: ChannelRecovery, horizon: Result<number>): Promise<boolean> {
    const { channel, runSignal } = recovery;
    // Without the horizon there is no telling a leftover message from one the
    // running channel is working on right now, and recovering the latter would
    // process it twice. Skip, and say so.
    if (!horizon.ok) {
      logger.error({ channelId: channel.id, ...errorInfo(horizon.error) }, 'Channel recovery skipped: could not read the newest message id at deploy');
      return true;
    }
    const recovered = await this.recoveryManager(recovery, horizon.value).recover(channel.id, runSignal);
    if (!recovered.ok) {
      logger.error({ channelId: channel.id, ...errorInfo(recovered.error) }, 'Channel recovery failed; it goes on at the next start');
      return false;
    }
    const { interrupted, ...summary } = recovered.value;
    if (interrupted) {
      logger.info({ channelId: channel.id, ...summary }, 'Channel recovery interrupted by a stop; it goes on at the next start');
    } else if (summary.recovered > 0 || summary.errors > 0) {
      logger.info({ channelId: channel.id, ...summary }, 'Channel recovery complete');
    }
    return !interrupted;
  }

  /** `maxId` is for a recovery of the whole channel: the newest message it may take. */
  private recoveryManager(recovery: ChannelRecovery, maxId = 0): RecoveryManager {
    const { store, runAgain, runSignal } = recovery;
    const recoveryStore: RecoveryStore = {
      getUnprocessedMessages: async (channelId, afterId, limit) => {
        const r = await MessageService.getUnprocessedMessages(channelId, { afterId, maxId }, limit);
        if (!r.ok) return r;
        return { ok: true, value: r.value.map((m) => ({ messageId: m.id, channelId: m.channelId, interruptedRuns: m.interruptedRuns })), error: null };
      },
      getConnectorMessages: async (channelId, messageId) => {
        const connectors = await MessageService.getConnectorMessages(channelId, messageId);
        if (!connectors.ok) logger.error({ channelId, messageId, ...errorInfo(connectors.error) }, 'The connectors of an unfinished message could not be read, and it was left as it was');
        return connectors;
      },
      markProcessed: (channelId, messageId) => MessageService.markProcessed(channelId, messageId),
      finishSource: async (channelId, messageId, status) => {
        const updated = await store.updateConnectorMessageStatus(channelId, messageId, 0, status);
        if (!updated.ok) return updated;
        messagesProcessedTotal.inc();
        return store.incrementStats(channelId, 0, this.serverId, status === 'SENT' ? 'sent' : 'errored');
      },
      runsOf: (channelId) => this.recoveryRuns(channelId),
    };

    let toldOfUnstored = false;
    const reprocessSource: ReprocessSourceFn = async (channelId, messageId, refusal) => {
      const leave = (error: Error): Result<'RAN' | 'FAILED'> => {
        logger.error({ channelId, messageId, ...errorInfo(error) }, 'An unfinished message could not be run and was left as it was');
        return fail(error);
      };
      const failed = { ok: true as const, value: 'FAILED' as const, error: null };
      if (refusal !== undefined) {
        const given = await this.refuseRerun(recovery, messageId, refusal);
        return given.ok ? failed : leave(given.error);
      }
      const raw = await store.loadContent(channelId, messageId, 0, CONTENT_TYPE.RAW);
      if (!raw.ok) return leave(raw.error);
      if (raw.value === null) {
        if (runSignal.aborted) return INTERRUPTED;
        const given = await this.giveUp(recovery, messageId, RAW_NOT_STORED);
        if (!given.ok) return leave(given.error);
        // One for all of them: an alert is sent at most once a minute.
        if (!toldOfUnstored) {
          toldOfUnstored = true;
          await recovery.raiseAlert({
            channelId, errorTypes: ['SOURCE_CONNECTOR'], timestamp: Date.now(),
            errorMessage: `Crash recovery marked message ${String(messageId)} ERROR; the server log names each one it does that to. ${RAW_NOT_STORED}`,
          });
        }
        return failed;
      }
      // One that cannot be read is not taken as empty: scripts that read it would route or fill the message differently.
      const sourceMap = await storedSourceMap(store, channelId, messageId);
      if (!sourceMap.ok) return leave(sourceMap.error);
      if (runSignal.aborted) return INTERRUPTED;
      const received = await MessageService.resetToReceived(channelId, messageId);
      if (!received.ok) return leave(received.error);
      if (runSignal.aborted) return INTERRUPTED;
      const processed = await runAgain(received.value, raw.value, sourceMap.value);
      if (processed.ok) return { ok: true, value: 'RAN', error: null };
      logger.error({ channelId, messageId, ...errorInfo(processed.error) }, 'How the run of a message ended could not be recorded');
      return failed;
    };

    const redispatcher = this.redispatcherFor(recovery);
    const redispatchDestination: RedispatchDestinationFn = async (channelId, destination, refusal) => {
      const result = await redispatcher.redispatch(destination, refusal);
      if (!result.ok && !runSignal.aborted) {
        const { messageId, metaDataId } = destination;
        logger.error({ channelId, messageId, metaDataId, ...errorInfo(result.error) }, 'A destination of an unfinished message was left as it was; the next deployment recovers it, or the channel in a moment if it answers on receipt');
      }
      return result;
    };

    return new RecoveryManager(recoveryStore, reprocessSource, redispatchDestination);
  }

  private receiptQueueFor({ channel, raiseAlert, recovery, earlierWork }: ReceiptQueueParts): ReceiptQueue {
    const channelId = channel.id;
    const alert = (errorMessage: string): Promise<void> => raiseAlert({ channelId, errorTypes: ['SOURCE_CONNECTOR'], errorMessage, timestamp: Date.now() });
    /** Of messages whose end is not in the store yet. */
    const answersOf = new Map<number, NonNullable<ChannelRecovery['answers']>>();
    const run = async (messageId: number, stop: AbortSignal): Promise<boolean> => {
      const answers = answersOf.get(messageId) ?? new Map();
      answersOf.set(messageId, answers);
      const ended = await this.recoveryManager({ ...recovery(stop), answers }).finishMessage(channelId, messageId, stop);
      if (ended || answers.size === 0) answersOf.delete(messageId);
      return ended;
    };
    return new ReceiptQueue({
      mayBegin: async (stop) => await settleUnlessAborted(this.startup, stop) && this.earlierWorkEnds(channelId, earlierWork(), { runSignal: stop, raiseAlert }),
      unfinished: (except, limit) => MessageService.unfinishedIds(channelId, except, limit),
      run: (messageId, stop) => this.track(channelId, run(messageId, stop)),
      onHeld: async (error) => {
        logger.error({ channelId, ...errorInfo(error) }, 'The messages that the source has taken are not processed');
        await alert(`The messages that the source has taken are not processed: ${error.message}. It is tried again until it works. To give a message up, stop the channel and delete it`);
      },
    });
  }

  private runCounter(channelId: string, metaDataId: number): RunCounter {
    return {
      count: (messageId) => this.runs.count({ channelId, messageId, metaDataId }),
      end: (messageId, finished) => this.runs.end({ channelId, messageId, metaDataId }, finished),
    };
  }

  private recoveryRuns(channelId: string): RunCounter {
    const runs = this.runCounter(channelId, 0);
    return {
      end: runs.end,
      count: async (messageId) => {
        const counted = await runs.count(messageId);
        if (!counted.ok) logger.error({ channelId, messageId, ...errorInfo(counted.error) }, 'A run of an unfinished message could not be counted, and it was left as it was');
        // The first run of a message that waited on receipt makes it 0.
        else if (counted.value > 0) logger.info({ channelId, messageId }, 'Going on with a message that a server stop interrupted');
        return counted;
      },
    };
  }

  private async refuseRerun(recovery: ChannelRecovery, messageId: number, refusal: string): Promise<Result<void>> {
    const given = await this.giveUp(recovery, messageId, refusal);
    if (!given.ok) return given;
    await recovery.raiseAlert({
      channelId: recovery.channel.id, errorTypes: ['SOURCE_CONNECTOR'], timestamp: Date.now(),
      errorMessage: `Crash recovery marked message ${String(messageId)} ERROR: ${refusal}`,
    });
    return OK_VOID;
  }

  /** `asked`: someone stops it, as opposed to a crash. */
  serverStops(asked: boolean): Promise<void> {
    return this.runs.serverStops(asked);
  }

  private async giveUp({ channel, store, countLaterFailure }: ChannelRecovery, messageId: number, reason: string): Promise<Result<void>> {
    const channelId = channel.id;
    const failed = await MessageService.failUnrouted(channelId, messageId);
    if (!failed.ok) return failed;
    countLaterFailure();
    messagesProcessedTotal.inc();
    logger.error({ channelId, messageId, reason }, 'Crash recovery did not run a message again and marked it ERROR');
    const saved = (what: string, write: Promise<Result<unknown>>): Promise<void> =>
      reportUnsaved([write], { channelId, messageId, metaDataId: 0, what }, logStoreFailure);
    await Promise.all([
      saved('why a message failed', store.storeContent(channelId, messageId, 0, CONTENT_TYPE.PROCESSING_ERROR, reason, 'TEXT')),
      saved('the count of a failed message', store.incrementStats(channelId, 0, this.serverId, 'errored')),
    ]);
    return OK_VOID;
  }

  private redispatcherFor(recovery: ChannelRecovery): DestinationRedispatcher {
    const { channel, store, sendFn, destinations, variablesUsed, transformResponse, raiseAlert, countLaterFailure, runSignal, haltSignal, answers } = recovery;
    return new DestinationRedispatcher({
      answers,
      channelId: channel.id,
      serverId: this.serverId,
      store,
      send: sendFn,
      destinations,
      isForItsNumber: (messageId, metaDataId) => MessageService.isForItsNumber(channel.id, messageId, metaDataId),
      variablesUsed,
      transformResponse,
      runSignal,
      haltSignal,
      onError: raiseAlert,
      onFailed: (messageId, metaDataId, reason) => {
        countLaterFailure();
        logger.error({ channelId: channel.id, messageId, metaDataId, ...(reason === null ? {} : { reason }) }, 'Crash recovery could not deliver a message and marked the destination ERROR');
      },
      onStoreFailure: logStoreFailure,
    });
  }

  private async compileWithTemplates(
    source: string,
    context: string,
    templates: ReadonlyArray<CodeTemplateData>,
    sourcefile: string,
  ): Promise<CompiledScript> {
    const withTemplates = prependTemplates(source, templates, context);
    const result = await compileScript(withTemplates, { sourcefile });
    // Fail loud, never silent: returning nothing here would deploy the channel
    // without this filter, transformer or script, and let PHI through untouched.
    if (!result.ok) {
      throw new ServiceError('INVALID_INPUT', `Script ${sourcefile} failed to compile (it includes the code templates for ${context}): ${result.error.message}`);
    }
    return result.value;
  }

  private async compileChannelScripts(
    channel: ChannelDetail,
    templates: ReadonlyArray<CodeTemplateData>,
    gs: GlobalScripts,
    ftData: FilterTransformerData,
  ): Promise<ChannelScripts> {
    const scripts: Record<string, CompiledScript | undefined> = {};

    for (const script of channel.scripts) {
      if (!script.script) continue;
      const key = script.scriptType.toLowerCase();
      if (key === 'preprocessor' || key === 'postprocessor' || key === 'deploy' || key === 'undeploy') {
        scripts[key] = await this.compileWithTemplates(
          script.script, key, templates, `${channel.name}/${key}.ts`,
        );
      }
    }

    const sourceFilterScript = unwrapGenerated(compileFilterRulesToScript(ftData.sourceFilterRules), `${channel.name} source filter`);
    if (sourceFilterScript) {
      scripts['sourceFilter'] = await this.compileWithTemplates(
        sourceFilterScript, 'sourceFilter', templates, `${channel.name}/sourceFilter.ts`,
      );
    }

    const sourceTransformerScript = unwrapGenerated(compileTransformerStepsToScript(ftData.sourceTransformerSteps, channel.inboundDataType, ftData.outboundTemplates.get(null)), `${channel.name} source transformer`);
    if (sourceTransformerScript) {
      scripts['sourceTransformer'] = await this.compileWithTemplates(
        sourceTransformerScript, 'sourceTransformer', templates, `${channel.name}/sourceTransformer.ts`,
      );
    }

    if (gs.preprocessor) {
      scripts['globalPreprocessor'] = await this.compileWithTemplates(
        gs.preprocessor, 'globalPreprocessor', templates, 'global/preprocessor.ts',
      );
    }
    if (gs.postprocessor) {
      scripts['globalPostprocessor'] = await this.compileWithTemplates(
        gs.postprocessor, 'globalPostprocessor', templates, 'global/postprocessor.ts',
      );
    }
    if (gs.deploy) {
      scripts['globalDeploy'] = await this.compileWithTemplates(
        gs.deploy, 'globalDeploy', templates, 'global/deploy.ts',
      );
    }
    if (gs.undeploy) {
      scripts['globalUndeploy'] = await this.compileWithTemplates(
        gs.undeploy, 'globalUndeploy', templates, 'global/undeploy.ts',
      );
    }

    const result: Record<string, CompiledScript> = {};
    for (const [key, value] of Object.entries(scripts)) {
      if (value) result[key] = value;
    }
    return result as ChannelScripts;
  }

  private async buildDestinationConfigs(
    channel: ChannelDetail,
    templates: ReadonlyArray<CodeTemplateData>,
    ftData: FilterTransformerData,
  ): Promise<DestinationConfig[]> {
    const configs: DestinationConfig[] = [];
    const routed = routedDataType(channel);

    for (const d of channel.destinations) {
      const destScripts: Record<string, CompiledScript | undefined> = {};

      const destFilterRules = ftData.destinationFilterRules.get(d.id);
      if (destFilterRules) {
        const filterScript = unwrapGenerated(compileFilterRulesToScript(destFilterRules), `${channel.name}/${d.name} filter`);
        if (filterScript) {
          destScripts['filter'] = await this.compileWithTemplates(
            filterScript, 'destinationFilter', templates, `${channel.name}/${d.name}/filter.ts`,
          );
        }
      }

      const outboundTemplate = ftData.outboundTemplates.get(d.id);
      const destTransformerSteps = ftData.destinationTransformerSteps.get(d.id);
      if (destTransformerSteps) {
        const txScript = unwrapGenerated(compileTransformerStepsToScript(destTransformerSteps, routed, outboundTemplate), `${channel.name}/${d.name} transformer`);
        if (txScript) {
          destScripts['transformer'] = await this.compileWithTemplates(
            txScript, 'destinationTransformer', templates, `${channel.name}/${d.name}/transformer.ts`,
          );
        }
      }

      let responseTransformerReads: readonly string[] = [];
      if (d.responseTransformer && d.responseTransformer.trim().length > 0) {
        const compiled = await this.compileWithTemplates(
          d.responseTransformer, 'destinationResponseTransformer', templates, `${channel.name}/${d.name}/response-transformer.ts`,
        );
        destScripts['responseTransformer'] = compiled;
        const reads = await globalsNamed(compiled, MAP_GLOBALS);
        if (!reads.ok) throw reads.error;
        responseTransformerReads = reads.value;
      }

      const cleanScripts: Record<string, CompiledScript> = {};
      for (const [key, value] of Object.entries(destScripts)) {
        if (value) cleanScripts[key] = value;
      }

      // Mirth's default ${DICOMMESSAGE} means the message itself, so it is no template.
      const template = destinationTemplate(d.connectorType, d.properties);
      configs.push({
        metaDataId: d.metaDataId,
        name: d.name,
        enabled: d.enabled,
        scripts: { ...cleanScripts as DestinationScripts, responseTransformerReads },
        queueMode: (d.queueMode ?? 'NEVER') as 'NEVER' | 'ON_FAILURE' | 'ALWAYS',
        rotateQueue: d.rotateQueue === true,
        waitForPrevious: d.waitForPrevious,
        ...(template === undefined ? {} : { template }),
        ...(outboundTemplate ? { outboundTemplate } : {}),
        runsScript: d.connectorType === 'JAVASCRIPT',
      });
    }

    return configs;
  }

  private async wireJavaScriptSource(
    channel: ChannelDetail,
    source: SourceConnectorRuntime,
    templates: ReadonlyArray<CodeTemplateData>,
    maps: ChannelMaps,
  ): Promise<void> {
    if (channel.sourceConnectorType !== 'JAVASCRIPT') return;
    const jsReceiver = source as JavaScriptReceiver;
    const sourceScript = (channel.sourceConnectorProperties as { script: string }).script;
    const cachedScript = await this.compileWithTemplates(sourceScript, 'sourceReceiver', templates, `${channel.name}/js-source.js`);
    jsReceiver.setScriptRunner(async (_script, halted) => {
      const execResult = await this.runChannelScript(cachedScript, channel, maps, { content: '', halted }, {}, serverScriptLog({ channelId: channel.id, script: 'JavaScript source' }));
      if (!execResult.ok) return execResult;
      return { ok: true as const, value: execResult.value.returnValue, error: null };
    });
  }

  private async wireJavaScriptDestinations(
    channel: ChannelDetail,
    destinations: Map<number, DestinationConnectorRuntime>,
    templates: ReadonlyArray<CodeTemplateData>,
    maps: ChannelMaps,
    store: MessageStore,
    sentAs: SentAs,
  ): Promise<void> {
    for (const dest of channel.destinations) {
      if (dest.connectorType !== 'JAVASCRIPT') continue;
      const connector = destinations.get(dest.metaDataId);
      if (!connector) continue;
      const jsDispatcher = connector as JavaScriptDispatcher;
      const destScript = (dest.properties as { script: string }).script;
      const cachedScript = await this.compileWithTemplates(
        destScript, 'destinationDispatcher', templates, `${channel.name}/js-dest-${String(dest.metaDataId)}.js`,
      );
      const reads = await globalsNamed(cachedScript, VARIABLE_GLOBALS);
      if (!reads.ok) throw reads.error;
      jsDispatcher.setScriptRunner(async (_script, content, connectorMessage, halted) => {
        // The script sees the message as every other stage does: parsed for its
        // data type, with what earlier stages put in the maps.
        const { maps: kept, ...shown } = connectorMessage;
        const { messageId, metaDataId } = connectorMessage;
        if (kept === undefined && reads.value.length > 0) {
          return tryCatch(() => { throw new UnsendableError(`the script uses the message's maps (${reads.value.join(', ')}), and they were not kept when the message was routed`); });
        }
        const own = kept ?? NO_MAPS;
        const script = 'JavaScript destination';
        const log = new ScriptRunLog(script, serverScriptLog({ channelId: channel.id, messageId, metaDataId, script }));
        const execResult = await this.runChannelScript(cachedScript, channel, maps, {
          content,
          msg: parsedOrRaw(content, connectorMessage.dataType, sentAs.get(metaDataId)?.options),
          maps: own,
          halted,
        }, { connectorMessage: shown }, log);
        const run = log.run();
        if (run !== null && store.storeScriptLog) {
          await reportUnsaved([store.storeScriptLog(channel.id, messageId, metaDataId, run)], { channelId: channel.id, messageId, metaDataId, what: 'what a script logged' }, logStoreFailure);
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
      }, reads.value);
    }
  }

  /** A failed load is not cached, so the next deploy tries again. */
  private async sharedGlobalMap(channelId: string): Promise<GlobalMapProxy> {
    this.globalMap ??= loadGlobalMap();
    const pending = this.globalMap;
    try {
      return await pending;
    } catch (error) {
      if (this.globalMap === pending) this.globalMap = undefined;
      throw deployLoadError(channelId, 'the global map', error instanceof Error ? error : new Error(String(error)));
    }
  }

  /**
   * Changes the script makes to the global and global channel maps are kept,
   * key by key, as they are for pipeline scripts.
   */
  private async runChannelScript(
    script: CompiledScript,
    channel: ChannelDetail,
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
      this.sandbox, script, context, { timeout: channel.scriptTimeoutSeconds * 1_000, channelId: channel.id, log },
      { globalChannelMap: maps.gcm, globalMap: maps.globalMap, halted: input.halted },
    );
  }

  private async runDeployScript(script: CompiledScript, channel: ChannelDetail, maps: ChannelMaps, { name, errorType, raiseAlert }: DeployScriptRun): Promise<void> {
    const result = await this.runChannelScript(script, channel, maps, { content: '' }, {}, serverScriptLog({ channelId: channel.id, script: name }));
    if (!result.ok) {
      const errorMessage = `Channel ${channel.name}: the ${name.toLowerCase()} script failed: ${result.error.message}`;
      await raiseAlert({ channelId: channel.id, errorTypes: [errorType], errorMessage, timestamp: Date.now() });
      throw new ServiceError('INVALID_INPUT', errorMessage);
    }
  }

  /**
   * Throws the error deploy would for what it refuses before it opens anything: the channel's own
   * settings, the certificates from the store, the scripts and each connector's deploy check, in deploy's order. A
   * redeploy runs it before it stops the running channel (#480). The deploy and undeploy scripts do
   * not run, so one that fails is still found only by the deploy.
   */
  async checkDeploy(bundle: DeploymentBundle): Promise<void> {
    refuseUndeployable(bundle.channel);
    const { source, destinations } = await buildConnectors(bundle.channel);
    await this.checkScripts(bundle);
    const { refusal } = await readyConnectors({ source, destinations });
    if (refusal !== null) throw runtimeNotDeployed(refusal);
  }

  private async checkScripts(bundle: DeploymentBundle): Promise<void> {
    const { channel } = bundle;
    const templates = templateData(bundle);
    const ftData = filterTransformerDataOf(channel);
    await this.compileChannelScripts(channel, templates, bundle.globalScripts, ftData);
    await this.buildDestinationConfigs(channel, templates, ftData);
    if (channel.sourceConnectorType === 'JAVASCRIPT') {
      const script = (channel.sourceConnectorProperties as { script: string }).script;
      await this.compileWithTemplates(script, 'sourceReceiver', templates, `${channel.name}/js-source.js`);
    }
    for (const dest of channel.destinations) {
      if (dest.connectorType !== 'JAVASCRIPT') continue;
      const script = (dest.properties as { script: string }).script;
      await this.compileWithTemplates(script, 'destinationDispatcher', templates, `${channel.name}/js-dest-${String(dest.metaDataId)}.js`);
    }
  }

  private openAlertsOf(channelId: string): OpenAlerts {
    const open = this.openAlerts.get(channelId) ?? new OpenAlerts();
    this.openAlerts.set(channelId, open);
    return open;
  }

  private alertRaiser(alertManager: AlertManager): AlertEventHandler {
    return (event) => {
      alertCheck(event.channelId, 'Alert handling failed', () => { alertManager.handleEvent(event); });
      return Promise.resolve();
    };
  }

  private async sendAlert(delivery: AlertDelivery, signal: AbortSignal): Promise<void> {
    const { action, channelId, subject, body } = delivery;
    if (action.actionType === 'WEBHOOK') return sendWebhook(delivery, signal);
    if (action.actionType === 'CHANNEL') return this.sendAlertIntoChannel(channelId, String(action.properties?.['channelId']), body);
    const sent = await EmailService.sendMail(action.recipients, subject, body, signal);
    if (!sent.ok) throw isRefused(sent.error) ? new UndeliverableError(sent.error.message, { cause: sent.error }) : sent.error;
  }

  private async sendAlertIntoChannel(channelId: string, targetChannelId: string, content: string): Promise<void> {
    if (targetChannelId === channelId) throw new UndeliverableError('An alert cannot be sent into the channel it is about');
    const target = this.runtimes.get(targetChannelId);
    if (!target || whyNotTaking(target.runtime) !== null) {
      throw new Error(`Alert target channel ${targetChannelId} is not deployed and started`);
    }
    const unstorable = content.includes('\u0000') && storesPlainText(target.config);
    if (unstorable) logger.warn({ channelId, targetChannelId }, 'An alert holds U+0000, which its target channel cannot store as text: it is sent with U+2400 for each');
    // Of no message's hops: the alert about a routing loop would be refused by the limit that ended the loop.
    const sent = await withHopsOf({}, () => target.processMessage(unstorable ? shownNul(content) : content, { alertSourceChannelId: channelId }));
    if (!sent.ok) throw sent.error;
  }

  async dispose(): Promise<void> {
    await this.alertDeliveries.stop(ALERTS_SENT_MS);
    if (this.alertTimer) clearInterval(this.alertTimer);
    this.alertTimer = undefined;
    if (this.queueTimer) clearTimeout(this.queueTimer);
    this.queueTimer = undefined;
    if (this.globalMap) {
      const proxy = await this.globalMap.catch(() => null);
      this.globalMap = undefined;
      if (proxy) await proxy.dispose();
    }
    this.sandbox.dispose();
  }
}

function alertOnOutages(source: SourceConnectorRuntime, { channelId, runtime, raiseAlert }: Omit<SourceFailureReport, 'error'>): void {
  let run: { readonly signal: AbortSignal; readonly health: SourceHealth } | null = null;
  source.setHealthHandler?.((failure) => {
    const { runSignal } = runtime;
    // A source that is being stopped may lose its connection under a poll.
    if (runSignal.aborted) return;
    if (run?.signal !== runSignal) run = { signal: runSignal, health: new SourceHealth() };
    const timestamp = Date.now();
    if (!run.health.report(failure, timestamp) || failure === null) return;
    void raiseAlert({ channelId, errorTypes: ['SOURCE_CONNECTOR'], errorMessage: `The source reports a failure, and goes on trying: ${failure.message}`, timestamp });
  });
}

/** The checks of the other channels go on after one that fails. */
function alertCheck(channelId: string, failed: string, check: () => void): void {
  try {
    check();
  } catch (error: unknown) {
    logger.error({ channelId, ...errorInfo(error) }, failed);
  }
}

/** Read at each check, so a change is in force from the next. Never rejects. */
async function queueCheckMs(): Promise<number> {
  const reading = SettingsService.getStoredValues([QUEUE_CHECK_SETTING]);
  const stored = await settleWithin(reading, QUEUE_READ_MS) ? await reading : fail<never>(new Error(`No answer within ${String(QUEUE_READ_MS / 1_000)} s`));
  if (!stored.ok) logger.error({ key: QUEUE_CHECK_SETTING, ...errorInfo(stored.error) }, `How often to check the queues could not be read: the next check is in ${String(QUEUE_CHECK_SECONDS.default)} s`);
  const seconds = (stored.ok && stored.value.get(QUEUE_CHECK_SETTING)) || '';
  return (isQueueCheckSeconds(seconds) ? Number(seconds) : QUEUE_CHECK_SECONDS.default) * 1_000;
}

/** An alert that names no channel is about every channel. */
function alertsFor(channelId: string, alerts: readonly EnabledAlert[]): readonly LoadedAlert[] {
  return alerts
    .filter((alert) => alert.channelIds.length === 0 || alert.channelIds.includes(channelId))
    .map((alert) => ({
      id: alert.id,
      name: alert.name,
      enabled: alert.enabled,
      trigger: alert.trigger,
      channelIds: alert.channelIds,
      actions: alert.actions.map((a) => ({
        id: a.id,
        actionType: a.actionType as 'EMAIL' | 'CHANNEL' | 'WEBHOOK',
        sealed: a.sealed,
        recipients: a.recipients,
        properties: a.properties,
      })),
      subjectTemplate: alert.subjectTemplate,
      bodyTemplate: alert.bodyTemplate,
      reAlertIntervalMs: alert.reAlertIntervalMs,
      maxAlerts: alert.maxAlerts,
    }));
}

function logStoreFailure(failure: StoreFailure): void {
  logger.error(
    { channelId: failure.channelId, messageId: failure.messageId, metaDataId: failure.metaDataId, what: failure.what, ...errorInfo(failure.error) },
    'Message store write failed: part of a message could not be saved',
  );
}

function logReadFailure({ channelId, messageId, metaDataId, errorMessage, error }: StoreReadFailure): void {
  logger.error({ channelId, messageId, metaDataId, ...errorInfo(error), errMsg: errorMessage }, 'Message store read failed: part of a message or a queue could not be read');
}

interface FilterRuleRow {
  readonly enabled: boolean;
  readonly operator: string;
  readonly type: string;
  readonly script: string | null;
  readonly field: string | null;
  readonly condition: string | null;
  readonly values: ReadonlyArray<string> | null;
}

/** The four global scripts a deployment bundle carries (#225). */
interface GlobalScripts {
  readonly preprocessor: string;
  readonly postprocessor: string;
  readonly deploy: string;
  readonly undeploy: string;
}

function templateData(bundle: DeploymentBundle): ReadonlyArray<CodeTemplateData> {
  return bundle.templates.map((t) => ({ code: t.code, type: t.type, contexts: t.contexts }));
}

function deployLoadError(channelId: string, what: string, cause: Error): Error {
  return new Error(`Channel ${channelId} cannot deploy: failed to load ${what}: ${cause.message}`, { cause });
}

function unwrapGenerated(result: Result<string | null>, where: string): string | null {
  if (!result.ok) throw new ServiceError('INVALID_INPUT', `${where}: ${result.error.message}`);
  return result.value;
}

// Every field is required, so that one the engine gains cannot be left out here unseen.
type TransformerStepRow = Required<TransformerStepInput>;

/** By `metaDataId`: the data type of what each destination sends. */
type SentAs = ReadonlyMap<number, Pick<TypedText, 'dataType' | 'options'>>;

interface FilterTransformerData {
  /** By connector id, null for the source. */
  readonly outboundTemplates: ReadonlyMap<string | null, TypedText>;
  readonly sourceFilterRules: ReadonlyArray<FilterRuleRow>;
  readonly destinationFilterRules: ReadonlyMap<string, ReadonlyArray<FilterRuleRow>>;
  readonly sourceTransformerSteps: ReadonlyArray<TransformerStepRow>;
  readonly destinationTransformerSteps: ReadonlyMap<string, ReadonlyArray<TransformerStepRow>>;
}

/**
 * Read from the channel being deployed, not the database, so a recorded
 * deployment compiles the filters and transformers it was deployed with (#225).
 * A null connector is the source.
 */
export function filterTransformerDataOf(channel: ChannelDetail): FilterTransformerData {
  const sourceFilterRules: FilterRuleRow[] = [];
  const destinationFilterRules = new Map<string, FilterRuleRow[]>();
  const sourceTransformerSteps: TransformerStepRow[] = [];
  const destinationTransformerSteps = new Map<string, TransformerStepRow[]>();
  const bySequence = (a: { readonly sequenceNumber: number }, b: { readonly sequenceNumber: number }): number => a.sequenceNumber - b.sequenceNumber;

  for (const filter of channel.filters) {
    const rules = filter.connectorId === null ? sourceFilterRules : getOrAdd(destinationFilterRules, filter.connectorId);
    for (const r of [...filter.rules].sort(bySequence)) {
      rules.push({ enabled: r.enabled, operator: r.operator, type: r.type, script: r.script, field: r.field, condition: r.condition, values: r.values });
    }
  }
  for (const transformer of channel.transformers) {
    const steps = transformer.connectorId === null ? sourceTransformerSteps : getOrAdd(destinationTransformerSteps, transformer.connectorId);
    for (const s of [...transformer.steps].sort(bySequence)) {
      steps.push({
        enabled: s.enabled, type: s.type, script: s.script,
        sourceField: s.sourceField, targetField: s.targetField, targetMap: s.targetMap, defaultValue: s.defaultValue, replacements: s.replacements,
      });
    }
  }
  return { outboundTemplates: outboundTemplatesOf(channel), sourceFilterRules, destinationFilterRules, sourceTransformerSteps, destinationTransformerSteps };
}

function getOrAdd<T>(map: Map<string, T[]>, key: string): T[] {
  const existing = map.get(key);
  if (existing) return existing;
  const created: T[] = [];
  map.set(key, created);
  return created;
}

async function loadGlobalMap(): Promise<GlobalMapProxy> {
  const rows = await GlobalMapService.list();
  if (!rows.ok) throw rows.error;
  const proxy = new GlobalMapProxy({
    save: async (key, value, isJson) => {
      const result = await GlobalMapService.persist(key, value, isJson);
      if (!result.ok) throw result.error;
    },
    remove: async (key) => {
      const result = await GlobalMapService.persistRemoval(key);
      if (!result.ok) throw result.error;
    },
    onFlushError: (key, error) => {
      logger.error({ key, ...errorInfo(error) }, 'Failed to save a global map entry; it will be retried');
    },
  });
  proxy.load(rows.value);
  GlobalMapService.onChange((change) => {
    if (change.type === 'set') proxy.set(change.row);
    else if (change.type === 'delete') proxy.delete(change.key);
    else proxy.clear();
  });
  proxy.start();
  return proxy;
}

let engineInstance: EngineManager | null = null;

export function getEngine(): EngineManager {
  if (!engineInstance) {
    engineInstance = new EngineManager();
  }
  return engineInstance;
}

