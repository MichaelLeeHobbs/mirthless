import type { QueueReading } from './alert-conditions.js';
import type { LoadedAlert } from './alert-evaluator.js';

interface OpenAlert {
  /** As it was when it was sent. */
  readonly alert: LoadedAlert;
  /** The queues that held messages, also those that the channel has no more. */
  readonly queues: ReadonlySet<number>;
  /** The channel is within the limits again, but not because the messages were sent. */
  readonly lost: boolean;
}

export function sameAlert(a: LoadedAlert, b: LoadedAlert): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** The alerts sent for one channel that are not over. It outlives a deploy. */
export class OpenAlerts {
  private readonly open = new Map<string, OpenAlert>();

  /** An alert that was changed or switched off since it was sent is never over: what it would say is about another one. */
  keep(alerts: readonly LoadedAlert[]): void {
    for (const [id, { alert }] of this.open) {
      if (!alerts.some((now) => sameAlert(now, alert))) this.open.delete(id);
    }
  }

  add(alert: LoadedAlert): void {
    const known = this.open.get(alert.id);
    if (known === undefined || known.lost) this.open.set(alert.id, { alert, queues: new Set(), lost: false });
  }

  /** At each reading while the alert is open. */
  seen({ id }: LoadedAlert, readings: readonly QueueReading[]): void {
    const known = this.open.get(id);
    if (known === undefined || known.lost) return;
    const removed = [...known.queues].filter((queue) => !readings.some(({ metaDataId }) => metaDataId === queue));
    const waiting = readings.filter((reading) => reading.waiting > 0).map(({ metaDataId }) => metaDataId);
    this.open.set(id, { ...known, queues: new Set([...removed, ...waiting]) });
  }

  /** Whether to say that it is over. Not when a queue is gone that held messages: nobody sent them. */
  end({ id }: LoadedAlert, readings: readonly QueueReading[] = []): boolean {
    const known = this.open.get(id);
    if (known === undefined) return false;
    if ([...known.queues].some((queue) => !readings.some(({ metaDataId }) => metaDataId === queue))) {
      this.open.set(id, { ...known, lost: true });
      return false;
    }
    return this.open.delete(id);
  }
}
