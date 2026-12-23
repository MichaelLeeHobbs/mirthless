import { errorInfo, settleWithin } from '@galvanigraph/core-util';
import type { AlertTemplateVariable } from '@galvanigraph/core-models';
import type { AlertAction, LoadedAlert } from './alert-evaluator.js';
import { asksWhenCleared, type AlertLogger } from './action-dispatcher.js';

export const RETRY_WAITS_MS: readonly number[] = [10_000, 60_000, 300_000];
export const ATTEMPT_MS = 30_000;
/** A database that hangs holds a try up no longer. */
const DATABASE_MS = 2_000;

/** The receiver, or the action itself, will refuse every other try too. */
export class UndeliverableError extends Error {}

/** A delivery without what the alert says, which can hold PHI. */
export interface DeliveryRecord {
  readonly id: string;
  readonly alert: Pick<LoadedAlert, 'id' | 'name'>;
  readonly action: AlertAction;
  /** The channel the alert is about. Null: it is about a certificate, which several can use. */
  readonly channelId: string | null;
  readonly certificateId?: string;
  /** It says that the alert is over. Null: a crash cut it short, and which it was is not kept. */
  readonly cleared: boolean | null;
}

export type AlertValues = Readonly<Record<AlertTemplateVariable, string | undefined>>;

export interface AlertDelivery extends DeliveryRecord {
  readonly subject: string;
  readonly body: string;
  /** What a paging tool is to put together, when it is not all that the alert says of its channel. */
  readonly occasion?: string;
  /** For an action with a template of its own. */
  readonly values: AlertValues;
}

export interface FailedDelivery extends DeliveryRecord {
  readonly attempts: number;
  readonly error: unknown;
}

/** Where a delivery is written down, so that one a crash ends is still found. */
export interface DeliveryJournal {
  /** Before the first try. */
  readonly opened: (delivery: DeliveryRecord) => Promise<void>;
  /** A try failed and there is another to come. */
  readonly tried: (failed: FailedDelivery) => Promise<void>;
  readonly delivered: (delivery: DeliveryRecord) => Promise<void>;
  readonly failed: (failed: FailedDelivery) => Promise<void>;
  /** Its action is gone, its alert is off, or it says that an alert is over which is not, or not to be told any more. */
  readonly dropped: (delivery: DeliveryRecord) => Promise<void>;
}

export interface AlertDeliveriesDeps {
  readonly logger: Pick<AlertLogger, 'warn'>;
  /** Of each failure as it happens, which the journal of a database that hangs never gets to. `last`: there is no other try. */
  readonly report: (failed: FailedDelivery, last: boolean) => void;
  /** Rejects when the action was not carried out. */
  readonly send: (delivery: AlertDelivery, signal: AbortSignal) => Promise<void>;
  readonly journal: DeliveryJournal;
  /** The action as it is now, asked before another try. Null: it is gone or its alert is off, so there is none. */
  readonly currentAction: (delivery: DeliveryRecord) => Promise<AlertAction | null>;
}

interface FailedAttempt {
  readonly error: unknown;
  readonly final: boolean;
  /** Of a send that took too long. It goes on until the next try, because what it sent may still be taken. */
  readonly slow?: { readonly sending: Promise<FailedAttempt | null>; readonly end: () => void };
}

interface UnderWay {
  readonly delivery: DeliveryRecord;
  readonly outdated: AbortController;
}

function sameLine(a: DeliveryRecord, b: DeliveryRecord): boolean {
  return a.action.id === b.action.id && a.channelId === b.channelId;
}

/** Each action on its own, so that a mail server that is away holds up no other. */
export class AlertDeliveries {
  private readonly underWay = new Map<Promise<void>, UnderWay>();
  private readonly stopping = new AbortController();
  private readonly cutShort = new AbortController();

  constructor(private readonly deps: AlertDeliveriesDeps) {}

  /** That an alert is over is said after it: else a paging tool opens again what it has closed. */
  start(delivery: AlertDelivery): void {
    const earlier = delivery.cleared ? [...this.underWay].filter(([, { delivery: other }]) => sameLine(delivery, other)).map(([work]) => work) : [];
    const outdated = new AbortController();
    const work = (earlier.length === 0 ? this.deliver(delivery, outdated.signal) : this.deliverAfter(earlier, delivery, outdated.signal))
      .finally(() => { this.underWay.delete(work); });
    this.underWay.set(work, { delivery, outdated });
  }

  /** The alert is not over after all. Whether that it is was still under way: then it may not have been told. */
  takeBack(alertId: string, channelId: string): boolean {
    const untold = [...this.underWay.values()].filter(({ delivery }) => delivery.cleared && delivery.alert.id === alertId && delivery.channelId === channelId);
    for (const { outdated } of untold) outdated.abort();
    return untold.length > 0;
  }

  /** No more tries. An attempt under way gets the time to end; what does not arrive is recorded as failed. */
  async stop(ms: number): Promise<void> {
    this.stopping.abort();
    if (await settleWithin(Promise.all(this.underWay.keys()), ms)) return;
    this.cutShort.abort();
    await settleWithin(Promise.all(this.underWay.keys()), ms);
  }

  /** The wait can take minutes, in which the action may have changed. */
  private async deliverAfter(earlier: readonly Promise<void>[], delivery: AlertDelivery, outdated: AbortSignal): Promise<void> {
    await Promise.all(earlier);
    if (outdated.aborted) return;
    const action = await this.actionNow(delivery);
    if (action === null) return this.note(delivery, (journal) => journal.dropped(delivery));
    return this.deliver({ ...delivery, action }, outdated);
  }

  private async deliver(first: AlertDelivery, outdated: AbortSignal): Promise<void> {
    if (outdated.aborted) return;
    let delivery = first;
    let written = this.note(first, (journal) => journal.opened(first));
    // One after the other: a first record that came after the last would count as a delivery that a crash cut short.
    const note = (write: (journal: DeliveryJournal) => Promise<void>): Promise<void> => {
      written = written.then(() => this.note(first, write));
      return written;
    };
    await settleWithin(written, DATABASE_MS, this.stopping.signal);
    for (let attempts = 1; ; attempts += 1) {
      const sent = delivery;
      let failed = await this.attempt(sent, outdated);
      if (failed !== null && outdated.aborted) return note((journal) => journal.dropped(sent));
      const wait = RETRY_WAITS_MS[attempts - 1];
      if (failed !== null && !failed.final && wait !== undefined) {
        const failure = { ...sent, attempts, error: failed.error };
        this.deps.report(failure, false);
        void note((journal) => journal.tried(failure));
        failed = await this.untilNextTry(failed, wait, outdated);
      }
      if (failed === null) return note((journal) => journal.delivered(sent));
      failed.slow?.end();
      if (failed.final || wait === undefined) {
        const failure = { ...sent, attempts, error: failed.error };
        this.deps.report(failure, true);
        return note((journal) => journal.failed(failure));
      }
      const action = await this.actionNow(sent);
      if (action === null || outdated.aborted) return note((journal) => journal.dropped(sent));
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

  private async attempt(delivery: AlertDelivery, outdated: AbortSignal): Promise<FailedAttempt | null> {
    const end = new AbortController();
    const sending = this.deps.send(delivery, AbortSignal.any([end.signal, outdated])).then(
      () => null,
      (error: unknown) => ({ error, final: error instanceof UndeliverableError }),
    );
    if (await settleWithin(sending, ATTEMPT_MS, this.cutShort.signal)) return sending;
    const stopped = this.cutShort.signal.aborted;
    const why = stopped ? 'The server stopped before the send ended' : `The send did not end within ${String(ATTEMPT_MS / 1_000)} seconds`;
    // The channel may still be working on the message: another try would store it twice.
    return {
      error: new Error(`${why}, so the alert may still have arrived`),
      final: stopped || delivery.action.actionType === 'CHANNEL',
      slow: { sending, end: () => { end.abort(); } },
    };
  }

  /** What a slow send came to after all, if that settles it: null when the alert arrived. Else the failure, final when the server stops. */
  private async untilNextTry(failed: FailedAttempt, ms: number, outdated: AbortSignal): Promise<FailedAttempt | null> {
    const undecided = new Promise<never>(() => undefined);
    const decided = failed.slow?.sending.then((end) => (end === null || end.final ? end : undecided)) ?? undecided;
    if (await settleWithin(decided, ms, AbortSignal.any([this.stopping.signal, outdated]))) return decided;
    if (outdated.aborted || !this.stopping.signal.aborted) return failed;
    return { ...failed, final: true, error: new Error(`The server stopped before another try. The last one: ${errorInfo(failed.error).errMsg}`, { cause: failed.error }) };
  }

  private async actionNow(delivery: AlertDelivery): Promise<AlertAction | null> {
    try {
      const reading = this.deps.currentAction(delivery);
      if (await settleWithin(reading, DATABASE_MS)) {
        const action = await reading;
        return action !== null && delivery.cleared && !asksWhenCleared(action) ? null : action;
      }
      throw new Error(`The database did not answer within ${String(DATABASE_MS / 1_000)} seconds`);
    } catch (error: unknown) {
      this.deps.logger.warn({ ...errorInfo(error), alertId: delivery.alert.id }, 'An alert is sent again as it was: its action could not be read');
      return delivery.action;
    }
  }
}
