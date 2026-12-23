// One case through a whole channel (#345, D-603): the pipeline of a deployed channel, with a store in memory,
// partners that answer from the case and no connector. Runs in a process of its own (case-worker.ts).

import {
  GlobalChannelMap, GlobalMapProxy, MessageProcessor, QueueConsumer, receivedContent, uuidFrom,
  DEFAULT_EXECUTION_OPTIONS,
  type DestinationResponse, type ProcessedMessage, type ReceivedMessage, type ScriptLogSink, type ScriptRunAt, type SendToDestination,
} from '@galvanigraph/engine';
import { isHandedOn, JavaScriptDispatcher } from '@galvanigraph/connectors';
import { halfCharacter, loneSurrogate, serverTimeZone } from '@galvanigraph/core-util';
import {
  CONTENT_TYPE, RESPONSE_MODE, TEST_CALL_AT_DEPLOY,
  type ChannelTestCase, type ChannelTestResult, type MessageStorageMode, type TestedDestination, type TestLogLine,
} from '@galvanigraph/core-models';
import type { Result } from 'stderr-lib';
import type { ChannelProgram } from '../lib/channel-program.js';
import { destinationScriptRunner, runChannelScript, sentTypes, type ChannelMaps } from '../lib/channel-scripts.js';
import { toHandOffOutcome, toSourceOutcome, type SourceDispatchOutcome } from '../lib/message-outcome.js';
import { CaseCalls } from './case-calls.js';
import { CaseSandbox } from './case-sandbox.js';
import { CaseStore, ok, TEST_MESSAGE_ID } from './case-store.js';

export interface TestedChannel {
  readonly id: string;
  readonly name: string;
  readonly scriptTimeoutSeconds: number;
  readonly responseMode: string;
  readonly messageStorageMode: MessageStorageMode;
  readonly encryptData: boolean;
  /** The names in its source's settings: the source asks for their values once the message has run. */
  readonly sourceVariables: readonly string[];
  readonly destinations: ReadonlyArray<{
    readonly metaDataId: number;
    readonly retryCount: number;
    /** The names of the variables that its settings are filled with, or null when those cannot be read. */
    readonly variables: readonly string[] | null;
  }>;
}

/** A stored message that goes through the channel again. */
export interface ReplayOf {
  readonly messageId: number;
  readonly correlationId: string;
}

/** Plain data: it goes to another process. */
export interface CaseJob {
  readonly channel: TestedChannel;
  readonly program: ChannelProgram;
  readonly case: ChannelTestCase;
  readonly httpAllowedHosts: readonly string[];
  /** The case is then made from it, with the server's own global map. */
  readonly replayOf?: ReplayOf;
}

const SERVER_ID = 'test';

const NOT_KEPT = { save: () => Promise.resolve(), remove: () => Promise.resolve(), onFlushError: () => undefined };

interface Handed {
  readonly content: string;
  readonly variables: TestedDestination['variables'];
}

/** By connector, and in their order within one: connectors run beside each other. */
function inPlace<T extends { readonly at: number | typeof TEST_CALL_AT_DEPLOY }>(entries: readonly T[]): readonly T[] {
  const rank = ({ at }: T): number => (at === TEST_CALL_AT_DEPLOY ? -1 : at);
  return [...entries].sort((a, b) => rank(a) - rank(b));
}

export function notRun(error: string, durationMs = 0): ChannelTestResult {
  return {
    outcome: 'NOT_RUN', error, reply: null, destinations: [], metadata: {}, calls: [], logs: [],
    missing: { calls: [], answers: [], configuration: [] }, timeZone: serverTimeZone() ?? 'unknown', durationMs,
  };
}

/** Any other is of a destination that an unexpected error of the message ended. */
function isFinal(status: string): status is TestedDestination['status'] {
  return status === 'SENT' || status === 'FILTERED' || status === 'QUEUED' || status === 'ERROR';
}

class CaseRun {
  private readonly calls: CaseCalls;
  private readonly sandbox: CaseSandbox;
  private readonly store: CaseStore;
  private readonly program: ChannelProgram;
  private readonly maps: ChannelMaps;
  private readonly globalMap = new GlobalMapProxy(NOT_KEPT);
  private readonly javaScript = new Map<number, JavaScriptDispatcher>();
  private readonly handed = new Map<number, Handed>();
  private readonly unanswered = new Set<number>();
  private readonly logs: TestLogLine[] = [];
  private readonly correlationId: string;
  private readonly messageId: number;
  private readonly signal = new AbortController().signal;

  constructor(private readonly job: CaseJob) {
    const { channel, case: given } = job;
    const { sourceMap, maps, calls, time } = given;
    this.messageId = job.replayOf?.messageId ?? TEST_MESSAGE_ID;
    this.correlationId = job.replayOf?.correlationId ?? (typeof sourceMap['correlationId'] === 'string' ? sourceMap['correlationId'] : uuidFrom('correlation id'));
    this.calls = new CaseCalls(calls);
    this.sandbox = new CaseSandbox({
      calls: this.calls, now: Date.parse(time), httpAllowedHosts: job.httpAllowedHosts, scriptTimeoutMs: channel.scriptTimeoutSeconds * 1_000,
    });
    this.program = this.sandbox.place(job.program);
    this.store = new CaseStore({ ...channel, messageId: this.messageId, correlationId: this.correlationId });
    this.maps = { gcm: new GlobalChannelMap(), globalMap: this.globalMap, configMap: Object.freeze({ ...maps.configuration }) };
  }

  async run(): Promise<ChannelTestResult> {
    const undeployed = await this.deploy();
    if (undeployed !== null) return { ...this.result(null, null), outcome: 'NOT_RUN', error: undeployed };
    const processor = new MessageProcessor(this.sandbox, this.store, this.send, {
      ...this.program.pipeline,
      serverId: SERVER_ID,
      globalChannelMap: this.maps.gcm,
      globalMapProxy: this.globalMap,
      configMap: this.maps.configMap,
      variablesUsed: (metaDataId) => this.variablesOf(metaDataId),
      scriptLog: this.scriptLog,
    }, DEFAULT_EXECUTION_OPTIONS);
    const { reply, processed, error } = await this.processOne(processor);
    await this.sendQueued(processor);
    return { ...this.result(reply, processed), ...(error === null ? {} : { error }) };
  }

  /** Why the channel could not be deployed, or null. */
  private async deploy(): Promise<string | null> {
    const { channel, case: { maps } } = this.job;
    this.setGlobalMap();
    const { globalDeploy, deploy } = this.program.pipeline.scripts;
    for (const [name, script] of [['Global deploy', globalDeploy], ['Deploy', deploy]] as const) {
      if (script === undefined) continue;
      const ran = await runChannelScript(this.sandbox, script, this.scriptChannel, this.maps, { content: '' }, {}, this.scriptLog({ channelId: channel.id, script: name }));
      if (!ran.ok) return `The ${name.toLowerCase()} script failed: ${ran.error.message}`;
    }
    // What a case gives wins over what the scripts put there. Of the server's own map, that would hide what a change of them changes.
    if (this.job.replayOf === undefined) this.setGlobalMap();
    this.maps.gcm.applyChanges({}, maps.globalChannel);
    const { sentAs } = sentTypes(this.program);
    for (const [metaDataId, script] of this.program.destinationScripts) {
      const dispatcher = new JavaScriptDispatcher({ script: script.script.code });
      dispatcher.setScriptRunner(destinationScriptRunner(script, {
        sandbox: this.sandbox, channel: this.scriptChannel, maps: this.maps, store: this.store, sentAs, scriptLog: this.scriptLog, onStoreFailure: undefined,
      }), script.reads);
      await dispatcher.onStart();
      this.javaScript.set(metaDataId, dispatcher);
    }
    return null;
  }

  private setGlobalMap(): void {
    for (const [key, value] of Object.entries(this.job.case.maps.global)) this.globalMap.set({ key, value: JSON.stringify(value), isJson: true });
  }

  private get scriptChannel(): { readonly id: string; readonly name: string; readonly scriptTimeoutSeconds: number } {
    const { id, name } = this.job.channel;
    return { id, name, scriptTimeoutSeconds: this.sandbox.limitMs / 1_000 };
  }

  private readonly scriptLog = ({ metaDataId, script }: ScriptRunAt): ScriptLogSink => {
    const at = metaDataId ?? TEST_CALL_AT_DEPLOY;
    return {
      line: ({ level, text }) => { this.logs.push({ at, script, level, text }); },
      leftOut: (count) => { this.logs.push({ at, script, level: 'WARN', text: `${String(count)} more lines of this script are left out` }); },
    };
  };

  private variablesOf(metaDataId: number): readonly string[] {
    return this.javaScript.get(metaDataId)?.variablesUsed() ?? this.job.channel.destinations.find((d) => d.metaDataId === metaDataId)?.variables ?? [];
  }

  private readonly send: SendToDestination = async (metaDataId, messageId, content, signal, correlationId, variables, maps) => {
    const names = this.job.channel.destinations.find((d) => d.metaDataId === metaDataId)?.variables ?? null;
    this.handed.set(metaDataId, { content, variables: names && Object.fromEntries(names.map((name) => [name, variables !== undefined && Object.hasOwn(variables, name) ? variables[name] : null])) });
    const script = this.javaScript.get(metaDataId);
    if (script) {
      const { routedAs, sentAs } = sentTypes(this.program);
      const sent = variables && Object.keys(variables).length > 0 ? variables : undefined;
      return script.send({
        channelId: this.job.channel.id, messageId, metaDataId, content, dataType: sentAs.get(metaDataId)?.dataType ?? routedAs.dataType, correlationId, variables: sent, maps,
      }, signal);
    }
    return ok(this.answerOf(metaDataId));
  };

  private answerOf(metaDataId: number): DestinationResponse {
    const given = this.job.case.answers.find((a) => a.metaDataId === metaDataId);
    if (given === undefined) {
      this.unanswered.add(metaDataId);
      return { status: 'SENT', content: '' };
    }
    const { status, content, error, final, statusCode, headers } = given;
    if (status === 'SENT') return { status, content, ...(statusCode === undefined ? {} : { statusCode }), ...(headers === undefined ? {} : { headers }) };
    return { status, content, ...(error === undefined ? {} : { errorMessage: error }), ...(final ? { final } : {}) };
  }

  private async processOne(processor: MessageProcessor): Promise<{ readonly reply: SourceDispatchOutcome | null; readonly processed: ProcessedMessage | null; readonly error: string | null }> {
    const { channel, case: { input, sourceMap } } = this.job;
    const onReceipt = channel.responseMode === RESPONSE_MODE.AUTO_BEFORE;
    let received: ReceivedMessage | undefined;
    if (onReceipt) {
      const taken = await this.takeOnReceipt();
      if (!taken.ok) return { reply: null, processed: null, error: `The message was not taken: ${taken.error.message}` };
      received = taken.value;
    }
    const variablesWanted = onReceipt || channel.sourceVariables.length === 0 ? undefined : channel.sourceVariables;
    const result = await processor.processMessage({ rawContent: input, sourceMap, correlationId: this.correlationId, received, variablesWanted }, this.signal);
    if (!result.ok) return { reply: null, processed: null, error: result.error.message };
    const outcome = isHandedOn(sourceMap) ? toHandOffOutcome : toSourceOutcome;
    // Its sender was answered before any of this.
    const reply: SourceDispatchOutcome = onReceipt
      ? { messageId: this.messageId, status: 'PROCESSED', queued: true }
      : outcome(result.value, channel.responseMode);
    return { reply, processed: result.value, error: null };
  }

  private async takeOnReceipt(): Promise<Result<ReceivedMessage>> {
    const { channel, program, case: { input, sourceMap } } = this.job;
    const half = loneSurrogate(input);
    if (half !== null) return { ok: false, value: null, error: new Error(`it holds ${halfCharacter(half)}`) } as Result<never>;
    for (const { metaDataId, contentType, content } of receivedContent(input, sourceMap, program.pipeline.dataType)) {
      const stored = await this.store.storeContent(channel.id, this.messageId, metaDataId, contentType, content);
      if (!stored.ok) return stored;
    }
    return ok({ messageId: this.messageId, correlationId: this.correlationId });
  }

  /** Once, and not again for one that was tried and failed: when that is sent depends on the partner. */
  private async sendQueued(processor: MessageProcessor): Promise<void> {
    const { channel, program } = this.job;
    for (const { metaDataId, retryCount } of channel.destinations) {
      if (this.store.statusOf(metaDataId) !== 'QUEUED' || this.handed.has(metaDataId)) continue;
      const queue = new QueueConsumer({
        channelId: channel.id, metaDataId, serverId: SERVER_ID, retryCount, retryIntervalMs: 0, batchSize: 1, pollIntervalMs: 0,
        transformResponse: processor.transformLaterResponse,
        runsScript: program.destinationScripts.has(metaDataId),
      }, this.store, this.send);
      await queue.poll();
    }
  }

  private result(reply: SourceDispatchOutcome | null, processed: ProcessedMessage | null): ChannelTestResult {
    const stoppedAtTestLimit = this.sandbox.stoppedAtTestLimit ?? this.calls.stoppedAtTestLimit;
    const outcome = processed === null || processed.status === 'ERROR' ? 'ERROR' : processed.status === 'FILTERED' ? 'FILTERED' : 'PROCESSED';
    return {
      outcome: stoppedAtTestLimit === null ? outcome : 'NOT_RUN',
      error: stoppedAtTestLimit ?? this.store.contentOf(0, CONTENT_TYPE.PROCESSING_ERROR),
      reply: reply && { status: reply.status, response: reply.response ?? null, queued: reply.queued === true, ...(reply.variables === undefined ? {} : { variables: reply.variables }) },
      destinations: this.program.pipeline.destinations.map(({ metaDataId, name }) => this.destination(metaDataId, name)),
      metadata: this.store.metadata,
      calls: inPlace(this.calls.calls),
      logs: inPlace(this.logs),
      missing: {
        calls: inPlace(this.calls.missing),
        answers: [...this.unanswered].sort((a, b) => a - b),
        configuration: [],
      },
      timeZone: serverTimeZone() ?? 'unknown',
      durationMs: 0,
    };
  }

  private destination(metaDataId: number, name: string): TestedDestination {
    const handed = this.handed.get(metaDataId);
    const status = this.store.statusOf(metaDataId);
    return {
      metaDataId,
      name,
      status: status === undefined ? 'NOT_ROUTED' : isFinal(status) ? status : 'ERROR',
      content: handed?.content ?? this.store.contentOf(metaDataId, CONTENT_TYPE.SENT),
      variables: handed === undefined ? {} : handed.variables,
      response: this.store.contentOf(metaDataId, CONTENT_TYPE.RESPONSE_TRANSFORMED, CONTENT_TYPE.RESPONSE),
      error: this.store.contentOf(metaDataId, CONTENT_TYPE.PROCESSING_ERROR, CONTENT_TYPE.ERROR),
    };
  }
}

/** Never rejects for what a script or the case does: that is in the result. */
export async function runCase(job: CaseJob): Promise<ChannelTestResult> {
  const began = performance.now();
  const result = await new CaseRun(job).run();
  return { ...result, durationMs: Math.round(performance.now() - began) };
}
