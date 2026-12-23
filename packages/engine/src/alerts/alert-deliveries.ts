import { errorInfo, settleWithin } from '@galvanigraph/core-util';
import type { AlertAction, LoadedAlert } from './alert-evaluator.js';
import type { AlertLogger } from './action-dispatcher.js';

export const RETRY_WAITS_MS: readonly number[] = [10_000, 60_000, 300_000];
export const ATTEMPT_MS = 30_000;
/** A database that hangs holds an alert up no longer. */
const OPENED_MS = 2_000;

/** The receiver, or the action itself, will refuse every other try too. */
export class UndeliverableError extends Error {}

export interface AlertDelivery {
  readonly id: string;
  readonly alert: Pick<LoadedAlert, 'id' | 'name'>;
  readonly action: AlertAction;
  /** The channel the alert is about. */
  readonly channelId: string;
  readonly subject: string;
  readonly body: string;
}

export interface FailedDelivery extends AlertDelivery {
  readonly attempts: number;
  readonly error: unknown;
}

/** Where a delivery is written down, so that one a crash ends is still found. */
export interface DeliveryJournal {
  /** Before the first try. */
  readonly opened: (delivery: AlertDelivery) => Promise<void>;
  /** A try failed and there is another to come. */
  readonly tried: (failed: FailedDelivery) => Promise<void>;
  readonly delivered: (delivery: AlertDelivery) => Promise<void>;
  readonly failed: (failed: FailedDelivery) => Promise<void>;
  /** Its action is gone or its alert is off. */
  readonly dropped: (delivery: AlertDelivery) => Promise<void>;
}

export interface AlertDeliveriesDeps {
  readonly logger: Pick<AlertLogger, 'warn'>;
  /** Rejects when the action was not carried out. */
  readonly send: (delivery: AlertDelivery, signal: AbortSignal) => Promise<void>;
  readonly journal: DeliveryJournal;
  /** The action as it is now, asked before another try. Null: it is gone or its alert is off, so there is none. */
  readonly currentAction: (delivery: AlertDelivery) => Promise<AlertAction | null>;
}

interface FailedAttempt {
  readonly error: unknown;
  readonly final: boolean;
}

/** Each action on its own, so that a mail server that is away holds up no other. */
export class AlertDeliveries {
  private readonly underWay = new Set<Promise<void>>();
  private readonly stopping = new AbortController();
  private readonly cutShort = new AbortController();

  constructor(private readonly deps: AlertDeliveriesDeps) {}

  start(delivery: AlertDelivery): void {
    const work = this.deliver(delivery).finally(() => { this.underWay.delete(work); });
    this.underWay.add(work);
  }

  /** No more tries. An attempt under way gets the time to end; what does not arrive is recorded as failed. */
  async stop(ms: number): Promise<void> {
    this.stopping.abort();
    if (await settleWithin(Promise.all(this.underWay), ms)) return;
    this.cutShort.abort();
    await settleWithin(Promise.all(this.underWay), ms);
  }

  private async deliver(first: AlertDelivery): Promise<void> {
    let delivery = first;
    const opened = this.note(delivery, (journal) => journal.opened(first));
    await settleWithin(opened, OPENED_MS, this.stopping.signal);
    for (let attempts = 1; ; attempts += 1) {
      const failed = await this.attempt(delivery);
      // A row written after the one that ends it would count as a delivery that a crash cut short.
      await opened;
      if (failed === null) return this.note(delivery, (journal) => journal.delivered(delivery));
      const failure = { ...delivery, attempts, error: failed.error };
      const wait = RETRY_WAITS_MS[attempts - 1];
      if (failed.final || wait === undefined) return this.note(delivery, (journal) => journal.failed(failure));
      await this.note(delivery, (journal) => journal.tried(failure));
      if (!(await this.waited(wait))) {
        const error = new Error(`The server stopped before another try. The last one: ${errorInfo(failed.error).errMsg}`, { cause: failed.error });
        return this.note(delivery, (journal) => journal.failed({ ...failure, error }));
      }
      const action = await this.actionNow(delivery);
      if (action === null) return this.note(delivery, (journal) => journal.dropped(delivery));
      delivery = { ...delivery, action };
    }
  }

  /** An alert goes out also when the database is away: that may be what it is about. */
  private async note(delivery: AlertDelivery, write: (journal: DeliveryJournal) => Promise<void>): Promise<void> {
    try {
      await write(this.deps.journal);
    } catch (error: unknown) {
      this.deps.logger.warn({ ...errorInfo(error), alertId: delivery.alert.id, channelId: delivery.channelId }, 'The state of an alert delivery was not recorded');
    }
  }

  private async attempt(delivery: AlertDelivery): Promise<FailedAttempt | null> {
    const end = new AbortController();
    const sending = this.deps.send(delivery, end.signal).then(
      () => null,
      (error: unknown) => ({ error, final: error instanceof UndeliverableError }),
    );
    if (await settleWithin(sending, ATTEMPT_MS, this.cutShort.signal)) return sending;
    end.abort();
    const stopped = this.cutShort.signal.aborted;
    const why = stopped ? 'The server stopped before the send ended' : `The send did not end within ${String(ATTEMPT_MS / 1_000)} seconds`;
    // The channel may still be working on the message: another try would store it twice.
    return { error: new Error(`${why}, so the alert may still have arrived`), final: stopped || delivery.action.actionType === 'CHANNEL' };
  }

  /** False when the server stops first. */
  private async waited(ms: number): Promise<boolean> {
    await settleWithin(new Promise<never>(() => undefined), ms, this.stopping.signal);
    return !this.stopping.signal.aborted;
  }

  private async actionNow(delivery: AlertDelivery): Promise<AlertAction | null> {
    try {
      return await this.deps.currentAction(delivery);
    } catch (error: unknown) {
      this.deps.logger.warn({ ...errorInfo(error), alertId: delivery.alert.id }, 'An alert is sent again as it was: its action could not be read');
      return delivery.action;
    }
  }
}
