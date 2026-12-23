import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AlertAction } from '../alert-evaluator.js';
import { AlertDeliveries, UndeliverableError, type AlertDeliveriesDeps, type AlertDelivery, type DeliveryRecord, type FailedDelivery } from '../alert-deliveries.js';

const EMAIL: AlertAction = { id: 'act-1', actionType: 'EMAIL', recipients: ['oncall@example.org'], properties: null };
const CHANNEL: AlertAction = { id: 'act-2', actionType: 'CHANNEL', recipients: [], properties: { channelId: 'ch-target' } };
const SECOND = 1_000;
const MINUTE = 60 * SECOND;

const VALUES = { alertName: 'Lab feed', channelName: 'ADT', channelId: 'ch-1', errorType: 'SOURCE_CONNECTOR', summary: 'Error in the source connector', errorMessage: 'It failed', timestamp: undefined };

function deliveryOf(action: AlertAction = EMAIL): AlertDelivery {
  return { id: 'delivery-1', alert: { id: 'alert-1', name: 'Lab feed' }, action, channelId: 'ch-1', subject: 'Alert: Lab feed', body: 'It failed', values: VALUES };
}

type Send = AlertDeliveriesDeps['send'];

function setUp(send: Send, overrides: Partial<AlertDeliveriesDeps> = {}) {
  const startedAt = Date.now();
  const sentAfter: number[] = [];
  const sent: AlertDelivery[] = [];
  const failed: FailedDelivery[] = [];
  const delivered: DeliveryRecord[] = [];
  const noted: string[] = [];
  const warn = vi.fn();
  const reported: string[] = [];
  const deliveries = new AlertDeliveries({
    logger: { warn },
    report: ({ attempts, error }, last) => { reported.push(`${last ? 'last' : 'try'} ${String(attempts)}: ${(error as Error).message}`); },
    send: (delivery, signal) => {
      sentAfter.push(Date.now() - startedAt);
      sent.push(delivery);
      return send(delivery, signal);
    },
    journal: {
      opened: () => { noted.push('opened'); return Promise.resolve(); },
      tried: ({ attempts }) => { noted.push(`tried ${String(attempts)}`); return Promise.resolve(); },
      delivered: (delivery) => { noted.push('delivered'); delivered.push(delivery); return Promise.resolve(); },
      failed: (failure) => { noted.push('failed'); failed.push(failure); return Promise.resolve(); },
      dropped: () => { noted.push('dropped'); return Promise.resolve(); },
    },
    currentAction: ({ action }) => Promise.resolve(action),
    ...overrides,
  });
  return { deliveries, sentAfter, sent, failed, delivered, noted, warn, reported };
}

const refuse: Send = () => Promise.reject(new Error('Connection refused'));
const hang: Send = () => new Promise(() => undefined);
const slow = (ms: number, fails?: Error): Send => () => new Promise((resolve, reject) => { setTimeout(() => { if (fails) reject(fails); else resolve(); }, ms); });

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('AlertDeliveries', () => {
  it('sends once and records that it arrived', async () => {
    const { deliveries, sentAfter, failed, delivered } = setUp(() => Promise.resolve());
    deliveries.start(deliveryOf());
    await vi.advanceTimersByTimeAsync(10 * MINUTE);

    expect(sentAfter).toEqual([0]);
    expect(delivered).toHaveLength(1);
    expect(failed).toEqual([]);
  });

  it('tries again after 10 seconds, 1 minute and 5 minutes, and then records the last cause', async () => {
    const { deliveries, sentAfter, failed, delivered } = setUp(refuse);
    deliveries.start(deliveryOf());
    await vi.advanceTimersByTimeAsync(60 * MINUTE);

    expect(sentAfter).toEqual([0, 10 * SECOND, 70 * SECOND, 370 * SECOND]);
    expect(failed).toMatchObject([{ attempts: 4, alert: { id: 'alert-1' }, action: EMAIL, error: { message: 'Connection refused' } }]);
    expect(delivered).toEqual([]);
  });

  it('records no failure when a later try arrives', async () => {
    let tries = 0;
    const { deliveries, failed, delivered, noted } = setUp(() => (++tries < 3 ? Promise.reject(new Error('Away')) : Promise.resolve()));
    deliveries.start(deliveryOf());
    await vi.advanceTimersByTimeAsync(60 * MINUTE);

    expect(tries).toBe(3);
    expect(noted).toEqual(['opened', 'tried 1', 'tried 2', 'delivered']);
    expect(delivered).toHaveLength(1);
    expect(failed).toEqual([]);
  });

  it('does not try again what every other try would be refused too', async () => {
    const { deliveries, sentAfter, failed } = setUp(() => Promise.reject(new UndeliverableError('No such mailbox')));
    deliveries.start(deliveryOf());
    await vi.advanceTimersByTimeAsync(60 * MINUTE);

    expect(sentAfter).toEqual([0]);
    expect(failed).toMatchObject([{ attempts: 1, error: { message: 'No such mailbox' } }]);
  });

  it('tries again when a send takes more than 30 seconds, and ends it before that try', async () => {
    const signals: AbortSignal[] = [];
    const { deliveries, sentAfter, noted } = setUp((_, signal) => { signals.push(signal); return hang(_, signal); });
    deliveries.start(deliveryOf());
    await vi.advanceTimersByTimeAsync(30 * SECOND);
    expect(noted).toEqual(['opened', 'tried 1']);
    expect(signals.map((signal) => signal.aborted)).toEqual([false]);

    await vi.advanceTimersByTimeAsync(10 * SECOND);
    expect(sentAfter).toEqual([0, 40 * SECOND]);
    expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);
  });

  it('ends the last send after 30 seconds', async () => {
    const signals: AbortSignal[] = [];
    const { deliveries, failed } = setUp((_, signal) => { signals.push(signal); return hang(_, signal); });
    deliveries.start(deliveryOf());
    await vi.advanceTimersByTimeAsync(60 * MINUTE);

    expect(signals.map((signal) => signal.aborted)).toEqual([true, true, true, true]);
    expect(failed).toMatchObject([{ attempts: 4, error: { message: 'The send did not end within 30 seconds, so the alert may still have arrived' } }]);
  });

  it('sends once by a mail server that takes 35 seconds, and records that it arrived', async () => {
    const { deliveries, sentAfter, failed, noted } = setUp(slow(35 * SECOND));
    deliveries.start(deliveryOf());
    await vi.advanceTimersByTimeAsync(60 * MINUTE);

    expect(sentAfter).toEqual([0]);
    expect(noted).toEqual(['opened', 'tried 1', 'delivered']);
    expect(failed).toEqual([]);
  });

  it('does not try again when a slow send ends in a refusal of every other try too', async () => {
    const { deliveries, sentAfter, failed } = setUp(slow(35 * SECOND, new UndeliverableError('No such mailbox')));
    deliveries.start(deliveryOf());
    await vi.advanceTimersByTimeAsync(60 * MINUTE);

    expect(sentAfter).toEqual([0]);
    expect(failed).toMatchObject([{ attempts: 1, error: { message: 'No such mailbox' } }]);
  });

  it('waits as long for the next try when a slow send fails', async () => {
    const { deliveries, sentAfter } = setUp(slow(35 * SECOND, new Error('Connection lost')));
    deliveries.start(deliveryOf());
    await vi.advanceTimersByTimeAsync(40 * SECOND);

    expect(sentAfter).toEqual([0, 40 * SECOND]);
  });

  it('does not send into a channel again when the first message may still be under way', async () => {
    const { deliveries, sentAfter, failed } = setUp(hang);
    deliveries.start(deliveryOf(CHANNEL));
    await vi.advanceTimersByTimeAsync(60 * MINUTE);

    expect(sentAfter).toEqual([0]);
    expect((failed[0]?.error as Error).message).toBe('The send did not end within 30 seconds, so the alert may still have arrived');
  });

  it('tries a channel again that did not take the message', async () => {
    const { deliveries, sentAfter } = setUp(refuse);
    deliveries.start(deliveryOf(CHANNEL));
    await vi.advanceTimersByTimeAsync(10 * SECOND);

    expect(sentAfter).toEqual([0, 10 * SECOND]);
  });

  it('sends while another delivery waits for its next try', async () => {
    const { deliveries, delivered } = setUp((delivery) => (delivery.action === EMAIL ? hang(delivery, new AbortController().signal) : Promise.resolve()));
    deliveries.start(deliveryOf());
    deliveries.start(deliveryOf(CHANNEL));
    await vi.advanceTimersByTimeAsync(0);

    expect(delivered.map(({ action }) => action)).toEqual([CHANNEL]);
  });

  describe('when the action changes between two tries', () => {
    it('sends to who it names now', async () => {
      const now = { ...EMAIL, recipients: ['night@example.org'] };
      const { deliveries, sent } = setUp(refuse, { currentAction: () => Promise.resolve(now) });
      deliveries.start(deliveryOf());
      await vi.advanceTimersByTimeAsync(10 * SECOND);

      expect(sent.map(({ action }) => action.recipients)).toEqual([['oncall@example.org'], ['night@example.org']]);
    });

    it('sends no more when it is gone', async () => {
      const { deliveries, sentAfter, noted } = setUp(refuse, { currentAction: () => Promise.resolve(null) });
      deliveries.start(deliveryOf());
      await vi.advanceTimersByTimeAsync(60 * MINUTE);

      expect(sentAfter).toEqual([0]);
      expect(noted).toEqual(['opened', 'tried 1', 'dropped']);
    });

    it('sends as before when the action cannot be read', async () => {
      const { deliveries, sent, warn } = setUp(refuse, { currentAction: () => Promise.reject(new Error('No database')) });
      deliveries.start(deliveryOf());
      await vi.advanceTimersByTimeAsync(10 * SECOND);

      expect(sent.map(({ action }) => action)).toEqual([EMAIL, EMAIL]);
      expect(warn).toHaveBeenCalledWith(expect.objectContaining({ errMsg: 'No database', alertId: 'alert-1' }), expect.any(String));
    });
  });

  describe('when the server stops', () => {
    it('records at once what waits for its next try', async () => {
      const { deliveries, sentAfter, failed } = setUp(refuse);
      deliveries.start(deliveryOf());
      await vi.advanceTimersByTimeAsync(SECOND);
      await deliveries.stop(5 * SECOND);

      expect(failed).toMatchObject([{ attempts: 1, error: { message: 'The server stopped before another try. The last one: Connection refused' } }]);
      await vi.advanceTimersByTimeAsync(60 * MINUTE);
      expect(sentAfter).toEqual([0]);
    });

    it('lets a send under way end', async () => {
      const { deliveries, delivered, failed } = setUp(() => new Promise((resolve) => { setTimeout(resolve, 3 * SECOND); }));
      deliveries.start(deliveryOf());
      const stopped = deliveries.stop(5 * SECOND);
      await vi.advanceTimersByTimeAsync(3 * SECOND);
      await stopped;

      expect(delivered).toHaveLength(1);
      expect(failed).toEqual([]);
    });

    it('ends a slow send that it no longer waits for', async () => {
      const signals: AbortSignal[] = [];
      const { deliveries, failed } = setUp((_, signal) => { signals.push(signal); return hang(_, signal); });
      deliveries.start(deliveryOf());
      await vi.advanceTimersByTimeAsync(32 * SECOND);
      await deliveries.stop(5 * SECOND);

      expect(signals.map((signal) => signal.aborted)).toEqual([true]);
      expect(failed).toMatchObject([{ attempts: 1, error: { message: expect.stringContaining('The last one: The send did not end within 30 seconds') as string } }]);
    });

    it('ends a send that takes too long and records it', async () => {
      const { deliveries, failed } = setUp(hang);
      deliveries.start(deliveryOf());
      const stopped = deliveries.stop(5 * SECOND);
      await vi.advanceTimersByTimeAsync(5 * SECOND);
      await stopped;

      expect(failed).toMatchObject([{ attempts: 1, error: { message: 'The server stopped before the send ended, so the alert may still have arrived' } }]);
    });
  });

  it('reports each failure while the database hangs, also when the server stops', async () => {
    const never = (): Promise<never> => new Promise(() => undefined);
    const { deliveries, reported } = setUp(refuse, { journal: { opened: never, tried: never, delivered: never, failed: never, dropped: never }, currentAction: never });
    deliveries.start(deliveryOf());
    await vi.advanceTimersByTimeAsync(20 * SECOND);
    const stopped = deliveries.stop(5 * SECOND);
    await vi.advanceTimersByTimeAsync(10 * SECOND);
    await stopped;

    expect(reported).toEqual([
      'try 1: Connection refused', 'try 2: Connection refused',
      'last 2: The server stopped before another try. The last one: Connection refused',
    ]);
  });

  it('goes on trying while the database hangs', async () => {
    const never = (): Promise<never> => new Promise(() => undefined);
    const { deliveries, sentAfter, warn } = setUp(refuse, { journal: { opened: never, tried: never, delivered: never, failed: never, dropped: never }, currentAction: never });
    deliveries.start(deliveryOf());
    await vi.advanceTimersByTimeAsync(60 * MINUTE);

    // 2 seconds for the first record, and 2 for each look at the action.
    expect(sentAfter).toEqual([2 * SECOND, 14 * SECOND, 76 * SECOND, 378 * SECOND]);
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ alertId: 'alert-1' }), 'An alert is sent again as it was: its action could not be read');
  });

  it('writes down what became of a delivery in the order it happened, also when the first record is late', async () => {
    let written = (): void => undefined;
    const noted: string[] = [];
    const note = (name: string) => (): Promise<void> => { noted.push(name); return Promise.resolve(); };
    const { deliveries } = setUp(() => Promise.resolve(), { journal: {
      opened: () => new Promise((resolve) => { written = () => { noted.push('opened'); resolve(); }; }),
      tried: note('tried'), delivered: note('delivered'), failed: note('failed'), dropped: note('dropped'),
    } });
    deliveries.start(deliveryOf());
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    expect(noted).toEqual([]);
    written();
    await vi.advanceTimersByTimeAsync(0);

    expect(noted).toEqual(['opened', 'delivered']);
  });

  it('sends and says so when nothing can be written down', async () => {
    const away = (): Promise<void> => Promise.reject(new Error('No database'));
    const { deliveries, sentAfter, warn } = setUp(refuse, { journal: { opened: away, tried: away, delivered: away, failed: away, dropped: away } });
    deliveries.start(deliveryOf());
    await vi.advanceTimersByTimeAsync(60 * MINUTE);

    expect(sentAfter).toHaveLength(4);
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ errMsg: 'No database', alertId: 'alert-1', channelId: 'ch-1' }), expect.any(String));
  });
});
