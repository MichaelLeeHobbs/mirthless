import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AlertTriggerInput } from '@galvanigraph/core-models';
import { AlertManager } from '../alert-manager.js';
import type { QueueReading } from '../alert-conditions.js';
import type { LoadedAlert } from '../alert-evaluator.js';

const MIN = 60_000;
const CH = 'ch-001';

const sent = vi.fn();
const warn = vi.fn();
let manager: AlertManager;

beforeEach(() => {
  sent.mockReset().mockResolvedValue(undefined);
  warn.mockReset();
  manager = new AlertManager({ logger: { warn }, emailSender: sent });
});

function alertOn(trigger: AlertTriggerInput, over: Partial<LoadedAlert> = {}): LoadedAlert {
  return {
    id: 'a1', name: 'On call', enabled: true, trigger, channelIds: [], subjectTemplate: null, bodyTemplate: '${errorType}: ${errorMessage}',
    reAlertIntervalMs: null, maxAlerts: null, actions: [{ id: 'x', actionType: 'EMAIL', recipients: ['oncall@example.com'], properties: null }], ...over,
  };
}

const texts = (): string[] => sent.mock.calls.map((call) => call[2] as string);

describe('a queue alert (MON-ALT-06)', () => {
  const deep = (over: Partial<Extract<AlertTriggerInput, { type: 'QUEUE_DEPTH' }>> = {}): AlertTriggerInput =>
    ({ type: 'QUEUE_DEPTH', depth: { moreThan: 5, forMinutes: 10 }, oldestMinutes: null, destination: null, ...over });
  const lis = (waiting: number, oldestMinutes = 0): QueueReading =>
    ({ metaDataId: 1, name: 'LIS', waiting, oldestAgeMs: waiting === 0 ? null : oldestMinutes * MIN });
  const check = (now: number, ...readings: QueueReading[]): Promise<void> => manager.checkQueues(CH, readings, now * MIN);

  it('fires when more than so many have been queued for the whole time, and says where they wait', async () => {
    manager.loadAlerts([alertOn(deep())]);
    await check(0, lis(600), { metaDataId: 2, name: 'Archive', waiting: 11, oldestAgeMs: 14 * MIN });
    await check(9, lis(600), { metaDataId: 2, name: 'Archive', waiting: 11, oldestAgeMs: 23 * MIN });
    expect(sent).not.toHaveBeenCalled();
    await check(10, lis(600), { metaDataId: 2, name: 'Archive', waiting: 11, oldestAgeMs: 24 * MIN });
    expect(texts()).toEqual(['QUEUE_DEPTH: 611 messages are queued: 600 for LIS, 11 for Archive. The oldest was received 24 minutes ago']);
  });

  it('does not fire at its number of messages', async () => {
    manager.loadAlerts([alertOn(deep())]);
    for (const at of [0, 10, 20]) await check(at, lis(5));
    expect(sent).not.toHaveBeenCalled();
  });

  it('begins the minutes again when the queue was shorter in between', async () => {
    manager.loadAlerts([alertOn(deep())]);
    await check(0, lis(6));
    await check(9, lis(5));
    await check(10, lis(6));
    await check(19, lis(6));
    expect(sent).not.toHaveBeenCalled();
    await check(20, lis(6));
    expect(sent).toHaveBeenCalledTimes(1);
  });

  it('fires once until the queue has recovered, and then for the next time', async () => {
    manager.loadAlerts([alertOn(deep())]);
    for (let at = 0; at <= 60; at++) await check(at, lis(50));
    expect(sent).toHaveBeenCalledTimes(1);
    await check(61, lis(0));
    for (let at = 62; at <= 72; at++) await check(at, lis(50));
    expect(sent).toHaveBeenCalledTimes(2);
  });

  it('repeats at the interval of the alert while it lasts, and stops at its maximum', async () => {
    manager.loadAlerts([alertOn(deep(), { reAlertIntervalMs: 30 * MIN, maxAlerts: 3 })]);
    for (let at = 0; at <= 240; at++) await check(at, lis(50));
    expect(sent).toHaveBeenCalledTimes(3);
  });

  it('keeps an alert that comes within the interval of the last one until it is over', async () => {
    manager.loadAlerts([alertOn(deep({ depth: { moreThan: 0, forMinutes: 1 } }), { reAlertIntervalMs: 30 * MIN })]);
    await check(0, lis(1));
    await check(1, lis(1));
    await check(2, lis(0));
    for (let at = 3; at <= 30; at++) await check(at, lis(1));
    expect(sent).toHaveBeenCalledTimes(1);
    await check(31, lis(1));
    expect(sent).toHaveBeenCalledTimes(2);
  });

  describe('for how long the oldest has waited', () => {
    const old = deep({ depth: null, oldestMinutes: 15 });

    it('fires at the time and not before, and ends when a younger one is the oldest', async () => {
      manager.loadAlerts([alertOn(old)]);
      await check(0, lis(1, 0));
      await check(14, lis(1, 14));
      expect(sent).not.toHaveBeenCalled();
      await check(15, lis(1, 15));
      await check(16, lis(3, 16));
      expect(texts()).toEqual(['QUEUE_DEPTH: 1 message is queued: 1 for LIS. The oldest was received 15 minutes ago']);
      await check(17, lis(2, 3));
      await check(29, lis(2, 15));
      expect(sent).toHaveBeenCalledTimes(2);
    });

    it('gives the full time after a start, whatever waited before it', async () => {
      manager.loadAlerts([alertOn(old)]);
      await check(0, lis(1, 600));
      await check(14, lis(1, 614));
      expect(sent).not.toHaveBeenCalled();
      await check(15, lis(1, 615));
      expect(sent).toHaveBeenCalledTimes(1);
    });
  });

  it('is only for its destination when it has one', async () => {
    manager.loadAlerts([alertOn(deep({ destination: 2 }))]);
    await check(0, lis(100), { metaDataId: 2, name: 'Archive', waiting: 1, oldestAgeMs: 0 });
    await check(10, lis(100), { metaDataId: 2, name: 'Archive', waiting: 1, oldestAgeMs: 0 });
    expect(sent).not.toHaveBeenCalled();
  });

  it('counts what waits on receipt with the queues of the channel', async () => {
    manager.loadAlerts([alertOn(deep())]);
    const source: QueueReading = { metaDataId: 0, name: 'Source', waiting: 4, oldestAgeMs: 0 };
    await check(0, source, lis(2));
    await check(10, source, lis(2));
    expect(texts()[0]).toContain('6 messages are queued: 4 not processed yet, 2 for LIS.');
  });

  it('begins again for a channel that was stopped', async () => {
    manager.loadAlerts([alertOn(deep())]);
    await check(0, lis(50));
    await check(10, lis(50));
    manager.forgetQueues();
    await check(20, lis(50));
    await check(29, lis(50));
    expect(sent).toHaveBeenCalledTimes(1);
    await check(30, lis(50));
    expect(sent).toHaveBeenCalledTimes(2);
  });

  it('says whether the queues of a channel have to be read', () => {
    manager.loadAlerts([alertOn(deep(), { channelIds: ['other'] }), alertOn(deep(), { id: 'a2', enabled: false })]);
    expect(manager.watchesQueues(CH)).toBe(false);
    expect(manager.watchesQueues('other')).toBe(true);
  });

  it('skips one that is disabled, for another channel or for something else', async () => {
    manager.loadAlerts([
      alertOn(deep(), { id: 'off', enabled: false }), alertOn(deep(), { id: 'other', channelIds: ['other'] }),
      alertOn({ type: 'CHANNEL_ERROR', errorTypes: ['ANY'], regex: null }, { id: 'errors' }),
    ]);
    await check(0, lis(50));
    await check(10, lis(50));
    expect(sent).not.toHaveBeenCalled();
  });

  it('sends the next while one is still being sent', async () => {
    manager.loadAlerts([alertOn(deep()), alertOn(deep(), { id: 'a2' })]);
    await check(0, lis(50));
    sent.mockReturnValue(new Promise(() => undefined));
    void check(10, lis(50));
    expect(sent).toHaveBeenCalledTimes(2);
  });

  it('says once that it can never fire when the channel does not have its destination, and again after that destination was there', async () => {
    manager.loadAlerts([alertOn(deep({ destination: 2 }))]);
    const archive: QueueReading = { metaDataId: 2, name: 'Archive', waiting: 0, oldestAgeMs: null };
    await check(0, lis(50));
    await check(1, lis(50));
    expect(warn.mock.calls).toEqual([[expect.objectContaining({ alertId: 'a1', destination: 2 }), expect.stringContaining('never fires')]]);
    await check(2, lis(50), archive);
    await check(3, lis(50));
    expect(warn).toHaveBeenCalledTimes(2);
  });
});

describe('an error rate alert (MON-ALT-07)', () => {
  type Rate = Extract<AlertTriggerInput, { type: 'ERROR_RATE' }>;
  const rate = (over: Partial<Rate> = {}): Rate => ({ type: 'ERROR_RATE', windowMinutes: 10, moreThan: 3, percent: null, ...over });
  const run = (at: number, messages: number, failed: number): void => { manager.countOutcome({ messages, failed }, at * MIN); };
  const check = (at: number): Promise<void> => manager.checkErrorRate(CH, at * MIN);

  it('fires above its number of failures and not at it', async () => {
    manager.loadAlerts([alertOn(rate())]);
    run(1, 100, 3);
    await check(2);
    expect(sent).not.toHaveBeenCalled();
    run(2, 1, 1);
    await check(3);
    expect(texts()).toEqual(['ERROR_RATE: 4 of 101 messages failed in the last 10 minutes']);
  });

  it('fires above its percentage and not at it', async () => {
    manager.loadAlerts([alertOn(rate({ moreThan: null, percent: { moreThan: 10, ofAtLeast: 20 } }))]);
    run(1, 20, 2);
    await check(2);
    expect(sent).not.toHaveBeenCalled();
    run(2, 1, 1);
    await check(3);
    expect(sent).toHaveBeenCalledTimes(1);
  });

  it('waits for enough messages before it takes a percentage of them', async () => {
    manager.loadAlerts([alertOn(rate({ moreThan: null, percent: { moreThan: 10, ofAtLeast: 20 } }))]);
    run(1, 19, 19);
    await check(2);
    expect(sent).not.toHaveBeenCalled();
    run(2, 1, 0);
    await check(3);
    expect(sent).toHaveBeenCalledTimes(1);
  });

  it('counts only what ended in the window', async () => {
    manager.loadAlerts([alertOn(rate())]);
    run(0, 3, 3);
    run(9, 1, 1);
    await check(10);
    expect(sent).not.toHaveBeenCalled();
  });

  it('fires once while it lasts, and again after it has cleared', async () => {
    manager.loadAlerts([alertOn(rate())]);
    run(1, 4, 4);
    for (const at of [2, 5, 10]) await check(at);
    expect(sent).toHaveBeenCalledTimes(1);
    await check(11);
    run(12, 4, 4);
    await check(13);
    expect(sent).toHaveBeenCalledTimes(2);
  });

  it('counts a message that a queue gives up on, although it ran before', async () => {
    manager.loadAlerts([alertOn(rate({ moreThan: 0 }))]);
    run(1, 0, 1);
    await check(2);
    expect(texts()).toEqual(['ERROR_RATE: 1 message failed in the last 10 minutes']);
  });

  it('counts for as long as the longest of its alerts asks, and nothing without one', async () => {
    run(1, 9, 9);
    manager.loadAlerts([alertOn(rate()), alertOn(rate({ windowMinutes: 60 }), { id: 'long' })]);
    await check(2);
    expect(sent).not.toHaveBeenCalled();
    run(3, 9, 9);
    for (let at = 4; at < 50; at++) run(at, 1, 0);
    await check(50);
    expect(texts()).toEqual(['ERROR_RATE: 9 of 55 messages failed in the last 60 minutes']);
  });

  it('skips one that is disabled or for another channel', async () => {
    manager.loadAlerts([alertOn(rate({ moreThan: 0 }), { id: 'off', enabled: false }), alertOn(rate({ moreThan: 0 }), { id: 'other', channelIds: ['other'] })]);
    run(1, 5, 5);
    await check(2);
    expect(sent).not.toHaveBeenCalled();
  });
});

describe('a silence alert with active hours (MON-ALT-05)', () => {
  const at = (time: string): number => Date.parse(`${time}-05:00`);
  const silence = (over: Partial<LoadedAlert> = {}): LoadedAlert => alertOn({
    type: 'NO_MESSAGES', windowMinutes: 60,
    activeHours: { days: ['MON', 'TUE', 'WED', 'THU', 'FRI'], start: '08:00', end: '17:00', timeZone: 'America/Chicago' },
  }, over);

  it('is quiet all night and tells of the silence once enough of the day has passed', async () => {
    manager.loadAlerts([silence()]);
    const last = at('2026-07-15T17:30');
    for (const time of ['2026-07-15T20:00', '2026-07-16T03:00', '2026-07-16T08:59']) await manager.checkSilence(CH, last, at(time));
    expect(sent).not.toHaveBeenCalled();
    await manager.checkSilence(CH, last, at('2026-07-16T09:00'));
    expect(texts()).toEqual(['NO_MESSAGES: No messages received in the last 60 minutes of its active hours']);
  });

  it('sends no repeat outside the hours', async () => {
    manager.loadAlerts([silence({ reAlertIntervalMs: 60 * MIN })]);
    const last = at('2026-07-15T15:00');
    await manager.checkSilence(CH, last, at('2026-07-15T16:00'));
    for (const time of ['2026-07-15T17:00', '2026-07-15T22:00', '2026-07-16T07:59']) await manager.checkSilence(CH, last, at(time));
    expect(sent).toHaveBeenCalledTimes(1);
    await manager.checkSilence(CH, last, at('2026-07-16T08:00'));
    expect(sent).toHaveBeenCalledTimes(2);
  });
});
