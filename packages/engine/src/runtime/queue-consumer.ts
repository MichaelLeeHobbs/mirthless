import type { Result } from '@galvanigraph/core-util';
import { CONTENT_TYPE, type ContentType } from '@galvanigraph/core-models';
import type { MessageStore, DestinationResponse, SendToDestination, AlertEventHandler, StoreFailure, StoreReadFailure, TransformResponse } from '../pipeline/message-processor.js';
import { clearEarlierAnswer, EARLIER_ANSWER, replaceEarlierAnswer } from '../pipeline/answer-fault.js';
import { reportUnsaved } from '../pipeline/report-unsaved.js';
import { sendFailureReason } from '../pipeline/send-failure.js';
import { parseStoredMaps, parseStoredVariables, STORED_MAPS_INVALID } from '../pipeline/stored-variables.js';
import { INTERRUPTED_TOO_OFTEN, MAX_INTERRUPTIONS, type RunCounter } from './run-limit.js';

export interface QueueConsumerConfig {
  readonly channelId: string;
  readonly metaDataId: number;
  readonly serverId: string;
  /**
   * Retries after the first failed attempt before the message is given up on
   * (ERROR). 0 means never give up: a queued message is retried until it is
   * delivered, so an outage of any length loses nothing.
   */
  readonly retryCount: number;
  readonly retryIntervalMs: number;
  /**
   * When true a failed message does not hold the queue: the messages behind it
   * are still attempted and the failed one goes to the back. Delivery order is
   * no longer guaranteed. When false (default) the queue waits behind a failure.
   */
  readonly rotate?: boolean | undefined;
  readonly batchSize: number;
  /** After a poll that took messages and left none to retry, the next comes at once. */
  readonly pollIntervalMs: number;
  /** Raised when a queued message is given up on (final ERROR), same as pipeline destination errors. */
  readonly onError?: AlertEventHandler | undefined;
  /** For the log: a store write for one message that failed, whether or not it raises an alert too. */
  readonly onStoreFailure?: ((failure: StoreFailure) => void) | undefined;
  /** For the log: the queue, or what is stored with a message on it, could not be read. */
  readonly onReadFailure?: ((failure: StoreReadFailure) => void) | undefined;
  readonly transformResponse?: TransformResponse | undefined;
  /** As in its `DestinationConfig`. */
  readonly runsScript?: boolean | undefined;
  /** For a destination whose sends run scripts, which may be what stops the server. */
  readonly runs?: RunCounter | undefined;
  /**
   * Called once a delivery leaves the whole message delivered (every connector
   * SENT or FILTERED, per `MessageStore.isFullyDelivered`), with the raw
   * content the source dispatched. A source that keeps what it read until then
   * (a DICOM file it deletes or moves) acts on it here.
   */
  readonly onMessageDelivered?: ((messageId: number, rawContent: string) => Promise<void>) | undefined;
}

interface QueuedMessage {
  readonly channelId: string;
  readonly messageId: number;
  readonly metaDataId: number;
  readonly sendAttempts: number;
}

/** RETRY_LATER: it failed and is back on the queue. HALTED: a halt ended its send, and it is back on the queue. */
type Outcome = 'DONE' | 'RETRY_LATER' | 'HALTED';

interface UnrecordedStatus {
  readonly write: () => Promise<Result<void>>;
  readonly after: () => Promise<void>;
}

const STATUS_OF = {
  SENT: 'the SENT status of a delivered destination',
  ERROR: 'the ERROR status of a failed destination',
  QUEUED: 'the QUEUED status of a destination',
} as const;

/** What is tried again is reported at most this often: the queue is polled every second. */
const READ_FAILURE_REPEAT_MS = 60_000;

export class QueueConsumer {
  private readonly config: QueueConsumerConfig;
  private readonly store: MessageStore;
  private readonly sendFn: SendToDestination;
  private running = false;
  private stopRequested = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inFlight: Promise<void> | null = null;
  private haltController = new AbortController();
  private retryNotBefore = 0;
  private queueReadFailing = false;
  private failureAlerted = false;
  /**
   * What the store refused. Such a message stays PENDING, and a destination that queues on failure sends
   * nothing directly while one is (D-469), so it is written before the queue goes on.
   */
  private readonly unrecorded: UnrecordedStatus[] = [];
  /** When each failure that is tried again was last reported. */
  private readonly readFailuresReported = new Map<string | number, number>();

  constructor(
    config: QueueConsumerConfig,
    store: MessageStore,
    sendFn: SendToDestination,
  ) {
    this.config = config;
    this.store = store;
    this.sendFn = sendFn;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.stopRequested = false;
    this.haltController = new AbortController();
    this.schedulePoll();
  }

  /**
   * Stop polling and wait for the send in flight to finish. Messages already
   * claimed but not yet sent go back on the queue without counting an attempt.
   */
  async stop(): Promise<void> {
    this.running = false;
    this.stopRequested = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.inFlight) await this.inFlight;
  }

  /** A stop that ends the send in flight instead of waiting for it. Its message goes back on the queue too. */
  async halt(): Promise<void> {
    const stopped = this.stop();
    this.haltController.abort();
    await stopped;
  }

  /**
   * Exposed for testing. After a failed send the messages behind it are held and
   * nothing is attempted until retryIntervalMs has passed, so an outage neither
   * reorders the queue nor burns through every message's retries in seconds.
   * With `rotate`, the wait applies only when every message in the batch failed.
   * True when it took messages and none is to be retried, so more may wait.
   */
  async poll(): Promise<boolean> {
    if (!await this.recordUnrecorded()) return false;
    if (Date.now() < this.retryNotBefore) return false;

    const rotate = this.config.rotate === true;
    const dequeueResult = await this.store.dequeue(
      this.config.channelId,
      this.config.metaDataId,
      this.config.batchSize,
      rotate,
    );

    if (!dequeueResult.ok) {
      const errorMessage = `Queued destination ${String(this.config.metaDataId)} could not read its queue: ${dequeueResult.error.message}`;
      this.reportRetriedRead('queue', errorMessage, dequeueResult.error);
      // Alert on the first failure of a streak, not on every poll.
      if (!this.queueReadFailing) {
        this.queueReadFailing = true;
        await this.alert(errorMessage);
      }
      return false;
    }
    this.queueReadFailing = false;

    const messages = [...(dequeueResult.value as readonly QueuedMessage[])]
      .sort((a, b) => a.messageId - b.messageId);
    let failed = 0;
    for (let i = 0; i < messages.length; i++) {
      if (this.stopRequested) {
        await this.putBack(messages.slice(i));
        return false;
      }
      const message = messages[i]!;
      const outcome = await this.processQueuedMessage(message);
      await this.config.runs?.end(message.messageId, outcome === 'DONE');
      if (outcome !== 'RETRY_LATER') continue;
      failed += 1;
      if (rotate) continue;
      this.retryNotBefore = Date.now() + this.config.retryIntervalMs;
      await this.putBack(messages.slice(i + 1));
      return false;
    }
    if (failed > 0 && failed === messages.length) {
      this.retryNotBefore = Date.now() + this.config.retryIntervalMs;
    }
    return messages.length > 0 && failed === 0;
  }

  /** Without counting an attempt: none was made, or a halt ended it. */
  private async putBack(messages: readonly QueuedMessage[]): Promise<void> {
    for (const msg of messages) {
      await this.record(msg, 'QUEUED', () => this.store.release(this.config.channelId, msg.messageId, msg.metaDataId, 'QUEUED'));
    }
  }

  /**
   * What comes in while messages wait goes on the queue too (D-469), so one that took a batch per
   * interval would never empty again on a channel that gets more than that.
   */
  private schedulePoll(delayMs = this.config.pollIntervalMs): void {
    if (!this.running) return;
    this.timer = setTimeout(() => {
      this.inFlight = this.pollSafely().then((mayHaveMore) => {
        this.inFlight = null;
        this.schedulePoll(mayHaveMore ? 0 : undefined);
      });
    }, delayMs);
  }

  /** A poll that throws must not end the polling loop or go unreported. */
  private async pollSafely(): Promise<boolean> {
    try {
      return await this.poll();
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      const errorMessage = `Queued destination ${String(this.config.metaDataId)} poll failed: ${message}`;
      this.reportRetriedRead('poll', errorMessage, e);
      await this.alert(errorMessage).catch(() => undefined);
      return false;
    }
  }

  private async processQueuedMessage(msg: QueuedMessage): Promise<Outcome> {
    const halted = this.haltController.signal;

    const id = String(msg.messageId);

    const content = await this.load(msg, CONTENT_TYPE.SENT, `message ${id} to deliver it`);
    if (!content.ok) return 'RETRY_LATER';
    if (content.value === null) {
      await this.giveUp(msg, 'Queued message has no stored SENT content to deliver');
      return 'DONE';
    }

    // The variables the destination saw when the message was routed (a
    // database writer binds its parameters from them). Absent when there were none.
    const storedVariables = await this.load(msg, CONTENT_TYPE.CHANNEL_MAP, `the variables of message ${id}`);
    if (!storedVariables.ok) return 'RETRY_LATER';
    const variables = parseStoredVariables(storedVariables.value);
    if (variables === 'INVALID') {
      await this.giveUp(msg, 'Queued message has stored variables that are not a JSON object');
      return 'DONE';
    }
    const storedMaps = this.config.runsScript ? await this.load(msg, CONTENT_TYPE.DESTINATION_MAPS, `the maps of message ${id}`) : null;
    if (storedMaps && !storedMaps.ok) return 'RETRY_LATER';
    const maps = parseStoredMaps(storedMaps?.value ?? null);
    if (maps === 'INVALID') {
      await this.giveUp(msg, `Queued message cannot be sent: ${STORED_MAPS_INVALID}`);
      return 'DONE';
    }

    const notRun = await this.countRun(msg);
    if (notRun !== null) return notRun;

    const sendResult: Result<DestinationResponse> = await this.sendFn(
      msg.metaDataId, msg.messageId, content.value, halted, undefined, variables, ...(maps ? [maps] : []),
    );

    if (sendResult.ok && sendResult.value.status === 'SENT') {
      this.failureAlerted = false;
      await this.finishSent(msg, sendResult.value);
      return 'DONE';
    }
    // An answer, even a refusal, came by itself.
    if (!sendResult.ok && halted.aborted) {
      await this.putBack([msg]);
      return 'HALTED';
    }

    const attempts = (msg.sendAttempts ?? 0) + 1;
    const reason = sendFailureReason(sendResult);
    if (sendResult.ok) await this.storeRefusal(msg, sendResult.value);
    if (sendResult.ok && sendResult.value.final === true) {
      await this.giveUp(msg, reason);
      return 'DONE';
    }
    const retriesUsed = attempts - 1;
    if (this.config.retryCount > 0 && retriesUsed >= this.config.retryCount) {
      await this.giveUp(msg, `Delivery failed after ${String(attempts)} attempt(s): ${reason}`);
      return 'DONE';
    }

    // Nobody would otherwise hear about a destination that is down until the
    // retries run out, which with retryCount 0 is never.
    await this.alertOnce(
      `Queued destination ${String(msg.metaDataId)} could not deliver message ${String(msg.messageId)}: ` +
      `${reason}. It stays queued and is retried every ${String(Math.round(this.config.retryIntervalMs / 1000))} s.`,
    );

    // Keep the latest reason with the message, so the message browser says why
    // it is still queued.
    await this.storeReason(msg, reason);

    // Re-queue for retry. Transitioning back to QUEUED persists an incremented
    // send_attempts (see MessageService.updateConnectorMessageStatus), which the
    // retry cap above counts.
    await this.record(msg, 'QUEUED', () => this.store.updateConnectorMessageStatus(
      this.config.channelId, msg.messageId, msg.metaDataId, 'QUEUED',
    ));
    return 'RETRY_LATER';
  }

  /** Null when it may be sent. */
  private async countRun(msg: QueuedMessage): Promise<Outcome | null> {
    const begun = await this.config.runs?.count(msg.messageId);
    if (begun === undefined) return null;
    if (!begun.ok) {
      await this.putBack([msg]);
      await this.reportUnread(msg,
        `Queued destination ${String(msg.metaDataId)} could not count a run of its script for message ${String(msg.messageId)}: ` +
        `${begun.error.message}. It stays queued and is retried.`,
        begun.error,
      );
      return 'RETRY_LATER';
    }
    // This one has not been interrupted.
    if (begun.value - 1 < MAX_INTERRUPTIONS) return null;
    await this.giveUp(msg, INTERRUPTED_TOO_OFTEN);
    return 'DONE';
  }

  private async finishSent(msg: QueuedMessage, delivered: DestinationResponse): Promise<void> {
    const { channelId, serverId } = this.config;
    // Keep the destination's response, as the direct-send path does, so the
    // message browser shows it for queued deliveries too.
    const [stored, replaced] = await Promise.all([
      this.saved(msg, 'the response of a delivered destination',
        this.store.storeContent(channelId, msg.messageId, msg.metaDataId, CONTENT_TYPE.RESPONSE, delivered.content, 'TEXT')),
      this.replaceAnswer(msg, delivered),
    ]);
    // An earlier attempt left why it failed; a delivered message must not show it.
    const cleared = this.store.removeContent
      ? await this.saved(msg, 'the removal of why an earlier attempt failed',
        this.store.removeContent(channelId, msg.messageId, msg.metaDataId, CONTENT_TYPE.ERROR))
      : undefined;
    // Before the status: a message that is delivered can be deleted, and what is stored after that outlives it.
    await this.config.transformResponse?.(msg.messageId, msg.metaDataId, delivered, this.haltController.signal);
    await this.record(msg, 'SENT', () => this.store.release(channelId, msg.messageId, msg.metaDataId, 'SENT'), async () => {
      // Not before: they would use up the alert that says the message may be sent again.
      if (!stored.ok) {
        await this.alert(
          `Queued destination ${String(msg.metaDataId)} delivered message ${String(msg.messageId)}, but its response could not be saved: ` +
          `${stored.error.message}. A response the message shows is from an earlier attempt.`,
        );
      }
      if (!replaced.ok) {
        await this.alert(
          `Queued destination ${String(msg.metaDataId)} delivered message ${String(msg.messageId)}, but what is kept beside its response ` +
          `could not be updated: ${replaced.error.message}. A Transformed Response, Response Error or Processing Error it shows may be from an earlier attempt, and a new Response Error may be missing.`,
        );
      }
      if (cleared && !cleared.ok) {
        await this.alert(
          `Queued destination ${String(msg.metaDataId)} delivered message ${String(msg.messageId)}, but the reason an ` +
          `earlier attempt failed could not be removed: ${cleared.error.message}. The message still shows it.`,
        );
      }
      await this.saved(msg, 'the count of a delivered destination', this.store.incrementStats(channelId, msg.metaDataId, serverId, 'sent'));
      // Before the content goes: the source needs the raw content it dispatched.
      await this.notifyDelivered(msg);
      await this.removeDeliveredContent(msg);
    });
  }

  /** The only record of what the partner did with the message, such as who got an email. */
  private async storeRefusal(msg: QueuedMessage, refused: DestinationResponse): Promise<void> {
    if (refused.content === '') {
      const at = { channelId: this.config.channelId, messageId: msg.messageId, metaDataId: msg.metaDataId };
      if (refused.answered === true) await this.saved(msg, EARLIER_ANSWER, clearEarlierAnswer(this.store, at));
      return;
    }
    await Promise.all([
      this.saved(msg, 'the response of a failed destination', this.store.storeContent(
        this.config.channelId, msg.messageId, msg.metaDataId, CONTENT_TYPE.RESPONSE, refused.content, 'TEXT',
      )),
      this.replaceAnswer(msg, refused),
    ]);
  }

  private replaceAnswer(msg: QueuedMessage, { charsetError }: DestinationResponse): Promise<Result<void>> {
    const at = { channelId: this.config.channelId, messageId: msg.messageId, metaDataId: msg.metaDataId };
    return this.saved(msg, EARLIER_ANSWER, replaceEarlierAnswer(this.store, at, charsetError));
  }

  /** Tell the source when this delivery was the last one the message waited for. */
  private async notifyDelivered(msg: QueuedMessage): Promise<void> {
    const { onMessageDelivered } = this.config;
    if (!onMessageDelivered || !this.store.isFullyDelivered) return;
    const what = `delivered message ${String(msg.messageId)}, but the source's after-processing action`;
    const delivered = await this.store.isFullyDelivered(this.config.channelId, msg.messageId);
    if (!delivered.ok) {
      await this.reportActionNotRun(msg, `Queued destination ${String(msg.metaDataId)} ${what} did not run: the message's state could not be read: ${delivered.error.message}`, delivered.error);
      return;
    }
    if (!delivered.value) return;
    const raw = await this.store.loadContent(this.config.channelId, msg.messageId, 0, CONTENT_TYPE.RAW);
    if (!raw.ok) {
      await this.reportActionNotRun(msg, `Queued destination ${String(msg.metaDataId)} ${what} did not run: ${raw.error.message}`, raw.error);
      return;
    }
    // Gone: the pipeline saw the message finished too, ran the action itself
    // and removed the content on completion. Queues need RAW stored (deploy
    // refuses a storage mode without it), so nothing else empties it.
    if (raw.value === null) return;
    try {
      await onMessageDelivered(msg.messageId, raw.value);
    } catch (e) {
      const cause = e instanceof Error ? e.message : String(e);
      await this.alert(`Queued destination ${String(msg.metaDataId)} ${what} failed: ${cause}`);
    }
  }

  /** Apply the channel's remove-content-on-completion setting now that this delivery is done. */
  private async removeDeliveredContent(msg: QueuedMessage): Promise<void> {
    if (!this.store.removeContentIfDelivered) return;
    const removed = await this.saved(msg, 'the removal of the content of a completed message',
      this.store.removeContentIfDelivered(this.config.channelId, msg.messageId));
    if (removed.ok) return;
    await this.alert(
      `Queued destination ${String(msg.metaDataId)} delivered message ${String(msg.messageId)} but its stored ` +
      `content could not be removed: ${removed.error.message}. The content stays until the pruner removes it.`,
    );
  }

  /** `after` runs once the status is written: now, or at a later poll. A deploy before that puts the message back on the queue. */
  private async record(
    msg: QueuedMessage,
    status: keyof typeof STATUS_OF,
    write: () => Promise<Result<void>>,
    after: () => Promise<void> = async () => undefined,
    reason?: string,
  ): Promise<void> {
    const written = await this.saved(msg, STATUS_OF[status], write());
    if (written.ok) return after();
    this.unrecorded.push({ write, after });
    await this.alert(
      `Queued destination ${String(msg.metaDataId)} could not save ${status}${reason === undefined ? '' : ` (${reason})`} for message ` +
      `${String(msg.messageId)}: ${written.error.message}. It stays PENDING and holds the queue until that is saved, which is tried again at each poll. ` +
      'If the channel is deployed again before that, the message is sent again.',
    );
  }

  /** False while the store still refuses one, which was reported when it first did. */
  private async recordUnrecorded(): Promise<boolean> {
    for (let next = this.unrecorded[0]; next !== undefined; next = this.unrecorded[0]) {
      const written = await next.write();
      if (!written.ok) return false;
      this.unrecorded.shift();
      await next.after();
    }
    return true;
  }

  private async saved(msg: QueuedMessage, what: string, write: Promise<Result<void>>): Promise<Result<void>> {
    await reportUnsaved([write], { channelId: this.config.channelId, messageId: msg.messageId, metaDataId: msg.metaDataId, what }, this.config.onStoreFailure);
    return write;
  }

  private storeReason(msg: QueuedMessage, reason: string): Promise<Result<void>> {
    return this.saved(msg, 'why a destination failed', this.store.storeContent(this.config.channelId, msg.messageId, msg.metaDataId, CONTENT_TYPE.ERROR, reason, 'TEXT'));
  }

  /** A failed read says nothing about the message, which is then back on the queue as it was. */
  private async load(msg: QueuedMessage, contentType: ContentType, what: string): Promise<Result<string | null>> {
    const loaded = await this.store.loadContent(msg.channelId, msg.messageId, msg.metaDataId, contentType);
    if (!loaded.ok) {
      await this.putBack([msg]);
      await this.reportUnread(msg,
        `Queued destination ${String(msg.metaDataId)} could not load ${what}: ${loaded.error.message}. It stays queued and is retried.`, loaded.error);
    }
    return loaded;
  }

  private async reportUnread(msg: QueuedMessage, errorMessage: string, error: Error): Promise<void> {
    this.reportRetriedRead(msg.messageId, errorMessage, error, msg.messageId);
    await this.alertOnce(errorMessage);
  }

  /** Not tried again, so each one is reported. */
  private async reportActionNotRun(msg: QueuedMessage, errorMessage: string, error: Error): Promise<void> {
    this.reportRead(errorMessage, error, msg.messageId);
    await this.alert(errorMessage);
  }

  private reportRetriedRead(of: string | number, errorMessage: string, error: unknown, messageId?: number): void {
    const now = Date.now();
    for (const [key, at] of this.readFailuresReported) {
      if (now - at >= READ_FAILURE_REPEAT_MS) this.readFailuresReported.delete(key);
    }
    if (this.readFailuresReported.has(of)) return;
    this.readFailuresReported.set(of, now);
    this.reportRead(errorMessage, error, messageId);
  }

  private reportRead(errorMessage: string, error: unknown, messageId?: number): void {
    const { channelId, metaDataId, onReadFailure } = this.config;
    onReadFailure?.({ channelId, metaDataId, messageId, errorMessage, error });
  }

  private async alertOnce(errorMessage: string): Promise<void> {
    if (this.failureAlerted) return;
    this.failureAlerted = true;
    await this.alert(errorMessage);
  }

  private async alert(errorMessage: string): Promise<void> {
    if (!this.config.onError) return;
    await this.config.onError({
      channelId: this.config.channelId,
      errorTypes: ['DESTINATION_CONNECTOR'],
      errorMessage,
      timestamp: Date.now(),
    });
  }

  /** Keeps the reason and alerts, so a message the queue gives up on is never silently dropped. */
  private async giveUp(msg: QueuedMessage, reason: string): Promise<void> {
    const { channelId, serverId } = this.config;
    await this.storeReason(msg, reason);
    await this.record(msg, 'ERROR', () => this.store.release(channelId, msg.messageId, msg.metaDataId, 'ERROR'), async () => {
      await this.saved(msg, 'the count of a failed destination', this.store.incrementStats(channelId, msg.metaDataId, serverId, 'errored'));
      await this.alert(`Queued destination ${String(msg.metaDataId)} gave up on message ${String(msg.messageId)}: ${reason}`);
    }, reason);
  }
}
