import { tryCatch, type Result } from '@galvanigraph/core-util';
import type { RaisedErrorType } from '../alerts/alert-evaluator.js';
import type { RedispatchOutcome } from './destination-redispatcher.js';
import { INTERRUPTED_TOO_OFTEN, MAX_INTERRUPTIONS, type RunCounter } from './run-limit.js';

export interface UnprocessedMessage {
  readonly messageId: number;
  readonly channelId: string;
  /** Recoveries of it that a server stop interrupted. Below 0 for one that was answered on receipt and has not run. */
  readonly interruptedRuns: number;
}

export interface ConnectorMessageRecord {
  readonly messageId: number;
  readonly metaDataId: number;
  readonly status: string;
}

export interface RecoveryStore {
  /**
   * Unprocessed messages with an id above `afterMessageId`, in id order. Only
   * messages that were already there when the channel was deployed, never ones
   * the running channel is still working on.
   */
  getUnprocessedMessages(channelId: string, afterMessageId: number, limit: number): Promise<Result<readonly UnprocessedMessage[]>>;
  getConnectorMessages(channelId: string, messageId: number): Promise<Result<readonly ConnectorMessageRecord[]>>;
  /** For a message whose source has its final status. */
  markProcessed(channelId: string, messageId: number): Promise<Result<void>>;
  /** Why the message failed is stored with its source, as the pipeline does before it gives the source its ERROR. */
  hasSourceError(channelId: string, messageId: number): Promise<Result<boolean>>;
  /** The source's final status, its count and the processed mark: all of them or none. */
  finalizeMessage(channelId: string, messageId: number, status: 'SENT' | 'ERROR'): Promise<Result<void>>;
  /**
   * The same, as ERROR, for a message that had failed before the stop: nobody may have been alerted to it yet.
   * Where it failed is not stored, so `errorTypes` has every type that the alert may be set for.
   */
  endFailed(channelId: string, messageId: number, errorTypes: readonly RaisedErrorType[]): Promise<Result<void>>;
  runsOf(channelId: string): RunCounter;
}

/**
 * Not ok when the message was left as it was. FAILED: it was not run and ended in ERROR, with a `refusal` for that
 * reason, or how its run ended could not be recorded.
 */
export type ReprocessSourceFn = (channelId: string, messageId: number, refusal?: string) => Promise<Result<'RAN' | 'FAILED'>>;

/** Not ok when the destination was left as it was, for a later recovery. With a `refusal` it ends in ERROR, for that reason. */
export type RedispatchDestinationFn = (channelId: string, destination: ConnectorMessageRecord, refusal?: string) => Promise<Result<RedispatchOutcome>>;

export interface RecoveryResult {
  readonly recovered: number;
  readonly errors: number;
  readonly skipped: number;
  /** The channel began to stop first, so messages may be left for the next start. */
  readonly interrupted: boolean;
}

interface MessageOutcome {
  /** Something of it is still to be done. */
  readonly left: boolean;
  readonly recovered: number;
  readonly errors: number;
  readonly skipped: number;
}

interface RoutedMessage {
  readonly channelId: string;
  readonly messageId: number;
  readonly connectors: readonly ConnectorMessageRecord[];
}

interface RunOutcome extends MessageOutcome {
  /** Its run is no longer counted. */
  readonly finished: boolean;
}

const SOURCE_FAILURE: readonly RaisedErrorType[] = ['SOURCE_CONNECTOR', 'PREPROCESSOR_SCRIPT', 'SOURCE_FILTER', 'SOURCE_TRANSFORMER'];
const FAILURE_ONCE_ROUTED: readonly RaisedErrorType[] = ['POSTPROCESSOR_SCRIPT', 'SOURCE_CONNECTOR'];
const DESTINATION_FAILURE: readonly RaisedErrorType[] = ['DESTINATION_CONNECTOR', 'DESTINATION_FILTER', 'DESTINATION_TRANSFORMER'];

const PAGE_SIZE = 200;
const CONCURRENCY = 5;

/**
 * One that a stop interrupted before goes alone: if it is what stops the server, no other
 * message of the channel is counted with it again. So does one that waits since the channel answered
 * on receipt, whose messages are run in order.
 */
function nextToRun(messages: readonly UnprocessedMessage[], from: number): readonly UnprocessedMessage[] {
  const next = messages.slice(from, from + CONCURRENCY);
  const alone = next.findIndex((m) => m.interruptedRuns !== 0);
  if (alone === -1) return next;
  return next.slice(0, Math.max(alone, 1));
}

/** Nothing has been sent: destinations are sent to only after the source is TRANSFORMED and their rows exist. */
function stoppedBeforeRouting(connectors: readonly ConnectorMessageRecord[]): boolean {
  const source = connectors.find((c) => c.metaDataId === 0);
  return source?.status === 'RECEIVED' || (source?.status === 'TRANSFORMED' && !connectors.some((c) => c.metaDataId > 0));
}

function hasFailedDestination(connectors: readonly ConnectorMessageRecord[]): boolean {
  return connectors.some((c) => c.metaDataId > 0 && c.status === 'ERROR');
}

export class RecoveryManager {
  private readonly store: RecoveryStore;
  private readonly reprocessSource: ReprocessSourceFn;
  private readonly redispatchDestination: RedispatchDestinationFn;

  constructor(
    store: RecoveryStore,
    reprocessSource: ReprocessSourceFn,
    redispatchDestination: RedispatchDestinationFn,
  ) {
    this.store = store;
    this.reprocessSource = reprocessSource;
    this.redispatchDestination = redispatchDestination;
  }

  /**
   * A page at a time and a few messages at once, so a large backlog cannot exhaust memory or the database pool.
   * Takes no message once `stop` is aborted: a stopped destination fails every send.
   */
  async recover(channelId: string, stop: AbortSignal): Promise<Result<RecoveryResult>> {
    return tryCatch(async () => {
      const total = { recovered: 0, errors: 0, skipped: 0 };
      let afterMessageId = 0;
      let more = true;
      while (more && !stop.aborted) {
        const page = await this.store.getUnprocessedMessages(channelId, afterMessageId, PAGE_SIZE);
        if (!page.ok) {
          throw new Error(`Failed to get unprocessed messages: ${page.error.message}`, { cause: page.error });
        }
        for (let i = 0; i < page.value.length && !stop.aborted;) {
          const next = nextToRun(page.value, i);
          i += next.length;
          const results = await Promise.all(next.map(async (msg) => this.recoverMessage(channelId, msg.messageId, stop)));
          for (const r of results) {
            total.recovered += r.recovered;
            total.errors += r.errors;
            total.skipped += r.skipped;
          }
        }
        // Page by id, not by offset: a message that fails stays unprocessed
        // and must not be read again in this run.
        afterMessageId = page.value.at(-1)?.messageId ?? afterMessageId;
        more = page.value.length === PAGE_SIZE;
      }
      return { ...total, interrupted: stop.aborted };
    });
  }

  /** The same for one message. False when something of it is left to do, which another call then does. */
  async finishMessage(channelId: string, messageId: number, stop: AbortSignal): Promise<boolean> {
    return !(await this.recoverMessage(channelId, messageId, stop)).left;
  }

  /**
   * A message the crash hit before routing is run again from its raw content, and the
   * pipeline finishes it, but for one that had failed: its sender may know, and have sent it again.
   * Otherwise each destination still RECEIVED is redispatched, and
   * the message is closed once every destination has an outcome. One that server stops interrupted
   * too often is not run: what is left of it ends in ERROR.
   */
  private async recoverMessage(channelId: string, messageId: number, stop: AbortSignal): Promise<MessageOutcome> {
    const connResult = await this.store.getConnectorMessages(channelId, messageId);
    if (!connResult.ok) return { recovered: 0, errors: 1, skipped: 0, left: true };

    const connectors = connResult.value;
    if (stop.aborted) return { recovered: 0, errors: 0, skipped: 0, left: true };
    // Deleted meanwhile.
    if (connectors.length === 0) return { recovered: 0, errors: 0, skipped: 0, left: false };
    const unrouted = stoppedBeforeRouting(connectors);
    if (!unrouted && !connectors.some((c) => c.status === 'RECEIVED')) return this.finishRouted({ channelId, messageId, connectors }, stop);
    if (unrouted) {
      const failed = await this.store.hasSourceError(channelId, messageId);
      if (!failed.ok) return { recovered: 0, errors: 1, skipped: 0, left: true };
      if (failed.value) {
        const received = connectors.some((c) => c.metaDataId === 0 && c.status === 'RECEIVED');
        const closed = await this.store.endFailed(channelId, messageId, received ? SOURCE_FAILURE : FAILURE_ONCE_ROUTED);
        return { recovered: 0, errors: 1, skipped: 0, left: !closed.ok };
      }
    }

    const runs = this.store.runsOf(channelId);
    const begun = await runs.count(messageId);
    if (!begun.ok) return { recovered: 0, errors: 1, skipped: 0, left: true };
    // The first run is not in the count, so it is as many as were interrupted.
    const refusal = begun.value >= MAX_INTERRUPTIONS ? INTERRUPTED_TOO_OFTEN : undefined;
    const outcome = unrouted
      ? await this.runUnrouted(channelId, messageId, refusal)
      : await this.finishRouted({ channelId, messageId, connectors }, stop, refusal);
    await runs.end(messageId, outcome.finished);
    return outcome;
  }

  private async runUnrouted(channelId: string, messageId: number, refusal: string | undefined): Promise<RunOutcome> {
    const again = await this.reprocessSource(channelId, messageId, refusal);
    const ran = again.ok && again.value === 'RAN';
    return { recovered: ran ? 1 : 0, errors: ran ? 0 : 1, skipped: 0, finished: ran, left: !again.ok };
  }

  private async finishRouted(
    { channelId, messageId, connectors }: RoutedMessage,
    stop: AbortSignal,
    refusal?: string,
  ): Promise<RunOutcome> {
    let recovered = 0;
    let errors = 0;
    let skipped = 0;
    let complete = true;
    for (const conn of connectors) {
      if (stop.aborted) return { recovered, errors, skipped, finished: false, left: true };
      if (conn.status !== 'RECEIVED') {
        skipped++;
        continue;
      }
      const result = await this.redispatchDestination(channelId, conn, refusal);
      if (!result.ok) complete = false;
      if (!result.ok || result.value === 'ERROR') errors++;
      else recovered = 1;
    }

    const closed = complete && await this.closeMessage(channelId, messageId, connectors);
    if (complete && !closed) errors++;
    return { recovered, errors, skipped, finished: complete, left: !closed };
  }

  /**
   * A source that had routed the message (TRANSFORMED) never reached its final
   * status because the server stopped first; give it one now, from the
   * destinations as they stand after recovery and from what had failed before
   * the stop, so the message does not sit in the browser looking unfinished.
   * A queued destination is the queue's from here on, as it is when the pipeline ends.
   */
  private async closeMessage(
    channelId: string,
    messageId: number,
    before: readonly ConnectorMessageRecord[],
  ): Promise<boolean> {
    const source = before.find((c) => c.metaDataId === 0);
    if (source?.status !== 'TRANSFORMED') return (await this.store.markProcessed(channelId, messageId)).ok;
    const now = await this.store.getConnectorMessages(channelId, messageId);
    if (!now.ok) return false;
    const sourceError = await this.store.hasSourceError(channelId, messageId);
    if (!sourceError.ok) return false;
    const failedBefore = [
      ...(sourceError.value ? FAILURE_ONCE_ROUTED : []),
      ...(hasFailedDestination(before) ? DESTINATION_FAILURE : []),
    ];
    if (failedBefore.length > 0) return (await this.store.endFailed(channelId, messageId, failedBefore)).ok;
    // The redispatch of a destination that failed just now has raised its alert.
    return (await this.store.finalizeMessage(channelId, messageId, hasFailedDestination(now.value) ? 'ERROR' : 'SENT')).ok;
  }
}
