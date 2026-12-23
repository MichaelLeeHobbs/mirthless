import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AlertTriggerInput } from '@galvanigraph/core-models';
import { AlertManager } from '../alert-manager.js';
import type { QueueReading } from '../alert-conditions.js';
import type { AlertDelivery } from '../alert-deliveries.js';
import type { LoadedAlert } from '../alert-evaluator.js';
import { OpenAlerts } from '../open-alerts.js';

const MIN = 60_000;
const CH = 'ch-1';
const QUEUE: AlertTriggerInput = { type: 'QUEUE_DEPTH', depth: { moreThan: 5, forMinutes: 10 }, oldestMinutes: 30, destination: null };
const RATE: AlertTriggerInput = { type: 'ERROR_RATE', windowMinutes: 10, moreThan: 3, percent: null };
const SILENCE: AlertTriggerInput = { type: 'NO_MESSAGES', windowMinutes: 10, activeHours: null };

let sent: AlertDelivery[];
let open: OpenAlerts;
let manager: AlertManager;
/** Whether what was sent last is still under way. */
let underWay: boolean;
let takenBack: number;

/** What a deploy of the channel makes. */
function deploy(...alerts: LoadedAlert[]): void {
  manager = new AlertManager({
    logger: { warn: vi.fn() }, channelName: 'Labs', deliver: (delivery) => { sent.push(delivery); },
    takeBack: () => {
      const taken = underWay && sent.at(-1)?.cleared === true;
      if (taken) { takenBack += 1; underWay = false; }
      return taken;
    },
  }, open);
  manager.loadAlerts(alerts);
}

beforeEach(() => {
  sent = [];
  open = new OpenAlerts();
  underWay = false;
  takenBack = 0;
});

function alertOn(trigger: AlertTriggerInput, over: Partial<LoadedAlert> = {}): LoadedAlert {
  return {
    id: 'a1', name: 'On call', enabled: true, trigger, channelIds: [], subjectTemplate: null, bodyTemplate: null, reAlertIntervalMs: null, maxAlerts: null,
    actions: [
      { id: 'mail', actionType: 'EMAIL', recipients: ['oncall@example.com'], properties: null },
      { id: 'told', actionType: 'WEBHOOK', recipients: [], properties: { whenCleared: true } },
      { id: 'untold', actionType: 'WEBHOOK', recipients: [], properties: { whenCleared: false } },
    ],
    ...over,
  };
}

const over = (): string[] => sent.filter(({ cleared }) => cleared).map(({ action, values }) => `${action.id}: ${values.summary ?? ''}`);
const lis = (waiting: number, oldestMinutes = 0): QueueReading => ({ metaDataId: 1, name: 'LIS', waiting, oldestAgeMs: waiting === 0 ? null : oldestMinutes * MIN });
const queues = (at: number, ...readings: QueueReading[]): void => { manager.checkQueues(CH, readings, at * MIN); };

describe('an alert that is over (D-529)', () => {
  it('is told once, and only to a webhook that asks for it', () => {
    deploy(alertOn(QUEUE));
    queues(0, lis(6));
    queues(10, lis(6));
    expect(over()).toEqual([]);
    queues(11, lis(5));
    queues(12, lis(0));

    expect(over()).toEqual(['told: It is over: the queues are within the limits of the alert again']);
    expect(sent.at(-1)).toMatchObject({ channelId: CH, alert: { id: 'a1' }, values: { alertName: 'On call', channelName: 'Labs', errorType: 'QUEUE_DEPTH' } });
  });

  it('is not told when no alert was sent', () => {
    deploy(alertOn(QUEUE), alertOn(RATE, { id: 'a2' }), alertOn(SILENCE, { id: 'a3' }));
    queues(0, lis(6));
    queues(1, lis(0));
    for (const at of [0, 10, 20]) manager.checkErrorRate(CH, at * MIN);
    manager.endSilence(CH, MIN);

    expect(sent).toEqual([]);
  });

  it('is told for each time that it was sent, and not for a repeat', () => {
    deploy(alertOn(QUEUE, { reAlertIntervalMs: MIN }));
    for (let at = 0; at <= 15; at++) queues(at, lis(6));
    queues(16, lis(0));
    for (let at = 17; at <= 27; at++) queues(at, lis(6));
    queues(28, lis(0));

    expect(over()).toHaveLength(2);
  });

  it('is told also after the most alerts were sent', () => {
    deploy(alertOn(QUEUE, { maxAlerts: 1 }));
    queues(0, lis(6));
    queues(10, lis(6));
    queues(11, lis(0));

    expect(over()).toHaveLength(1);
  });

  const alertsSent = (): number => sent.filter(({ action, cleared }) => action.id === 'told' && !cleared).length;

  it('has its most alerts counted from the start again once that was told, but keeps its interval', () => {
    deploy(alertOn(QUEUE, { maxAlerts: 2, reAlertIntervalMs: 20 * MIN }));
    for (let at = 0; at <= 60; at += 10) queues(at, lis(6));
    expect(alertsSent()).toBe(2);
    queues(61, lis(0));
    for (let at = 62; at <= 120; at++) queues(at, lis(6));

    expect(alertsSent()).toBe(4);
  });

  it('sends the next alert no sooner than its interval allows', () => {
    deploy(alertOn(QUEUE, { maxAlerts: 1, reAlertIntervalMs: 60 * MIN }));
    queues(0, lis(6));
    queues(10, lis(6));
    queues(11, lis(0));
    queues(12, lis(6));
    queues(69, lis(6));
    expect(alertsSent()).toBe(1);
    queues(70, lis(6));

    expect(alertsSent()).toBe(2);
  });

  it('is counted from the start again for a failure rate and a silence too', () => {
    deploy(alertOn(RATE, { maxAlerts: 1 }), alertOn(SILENCE, { id: 'a2', maxAlerts: 1 }));
    manager.checkErrorRate(CH, 0);
    for (const at of [0, 20]) {
      manager.countOutcome({ messages: 4, failed: 4 }, (at + 1) * MIN);
      manager.checkErrorRate(CH, (at + 2) * MIN);
      manager.countOutcome({ messages: 1, failed: 0 }, (at + 9) * MIN);
      manager.checkErrorRate(CH, (at + 12) * MIN);
    }
    expect(alertsSent()).toBe(2);

    for (const at of [40, 60]) {
      manager.checkSilence(CH, at * MIN, (at + 10) * MIN);
      manager.endSilence(CH, (at + 11) * MIN);
    }
    expect(alertsSent()).toBe(4);
  });

  it('keeps its count when no webhook asks to be told that it is over', () => {
    const alert = alertOn(QUEUE, { maxAlerts: 1 });
    deploy({ ...alert, actions: [{ ...alert.actions[1]!, properties: { whenCleared: false } }] });
    queues(0, lis(6));
    queues(10, lis(6));
    queues(11, lis(0));
    for (let at = 12; at <= 60; at++) queues(at, lis(6));

    expect(alertsSent()).toBe(1);
  });

  it('is not told for a queue that is still too long or too old after a restart of the channel', () => {
    deploy(alertOn(QUEUE));
    queues(0, lis(6, 40));
    queues(10, lis(6, 50));
    manager.forgetQueues();
    queues(11, lis(6, 51));
    queues(12, lis(2, 52));
    expect(over()).toEqual([]);
    queues(13, lis(2, 29));

    expect(over()).toHaveLength(1);
  });

  it('is not told for a destination that was removed', () => {
    deploy(alertOn({ ...QUEUE, destination: 1 }));
    queues(0, lis(6));
    queues(10, lis(6));
    queues(11, { ...lis(0), metaDataId: 2 });
    expect(over()).toEqual([]);
    queues(12, lis(0));

    expect(over()).toHaveLength(1);
  });

  it('is not told for every queue when a destination with waiting messages was removed', () => {
    const archive = (waiting: number): QueueReading => ({ ...lis(waiting), metaDataId: 2, name: 'Archive' });
    deploy(alertOn(QUEUE));
    queues(0, lis(6), archive(9));
    queues(10, lis(6), archive(9));
    deploy(alertOn(QUEUE));
    queues(11, archive(9));
    queues(12, archive(0));
    expect(over()).toEqual([]);
    queues(13, archive(9));
    queues(23, archive(9));
    queues(24, archive(0));

    expect(over()).toHaveLength(1);
  });

  it('is told for every queue when an empty destination was removed', () => {
    deploy(alertOn(QUEUE));
    queues(0, lis(6), { ...lis(1), metaDataId: 2 });
    queues(10, lis(6), { ...lis(0), metaDataId: 2 });
    queues(11, lis(0));

    expect(over()).toHaveLength(1);
  });

  it.each<[string, Partial<LoadedAlert>]>([['its interval', { reAlertIntervalMs: 60 * MIN }], ['the most alerts', { maxAlerts: 1 }]])(
    'is taken back when the queue is too long again and %s lets no alert out, and told later', (_what, limits) => {
      deploy(alertOn(QUEUE, limits));
      queues(0, lis(6));
      queues(10, lis(6));
      queues(11, lis(0));
      underWay = true;
      queues(12, lis(9));
      expect(takenBack).toBe(1);
      queues(13, lis(0));

      expect(sent.map(({ action, cleared }) => `${action.id} ${String(cleared)}`)).toEqual(['mail false', 'told false', 'untold false', 'told true', 'told true']);
    });

  it('is taken back when too many fail again or the channel is silent again, also with no alert to send', () => {
    deploy(alertOn(RATE, { maxAlerts: 1 }));
    manager.checkErrorRate(CH, 0);
    manager.countOutcome({ messages: 4, failed: 4 }, MIN);
    manager.checkErrorRate(CH, 2 * MIN);
    manager.countOutcome({ messages: 9, failed: 0 }, 9 * MIN);
    manager.checkErrorRate(CH, 12 * MIN);
    underWay = true;
    manager.countOutcome({ messages: 4, failed: 4 }, 13 * MIN);
    manager.checkErrorRate(CH, 13 * MIN);
    expect(takenBack).toBe(1);

    open = new OpenAlerts();
    deploy(alertOn(SILENCE, { maxAlerts: 1 }));
    manager.checkSilence(CH, 0, 10 * MIN);
    manager.endSilence(CH, 11 * MIN);
    underWay = true;
    manager.checkSilence(CH, 11 * MIN, 12 * MIN);
    expect(takenBack).toBe(1);
    manager.checkSilence(CH, 11 * MIN, 21 * MIN);
    expect(takenBack).toBe(2);
  });

  it('is told when no more messages fail than may', () => {
    deploy(alertOn(RATE));
    manager.checkErrorRate(CH, 0);
    manager.countOutcome({ messages: 4, failed: 4 }, MIN);
    manager.checkErrorRate(CH, 2 * MIN);
    manager.countOutcome({ messages: 1, failed: 0 }, 9 * MIN);
    manager.checkErrorRate(CH, 10 * MIN);
    expect(over()).toEqual([]);
    manager.checkErrorRate(CH, 11 * MIN);

    expect(over()).toEqual(['told: It is over: no more messages fail than the alert allows']);
  });

  it('is not told while the share that fails is too large, though too few come for an alert', () => {
    deploy(alertOn({ ...RATE, moreThan: null, percent: { moreThan: 10, ofAtLeast: 20 } }));
    manager.checkErrorRate(CH, 0);
    manager.countOutcome({ messages: 30, failed: 30 }, MIN);
    manager.checkErrorRate(CH, 2 * MIN);
    manager.countOutcome({ messages: 10, failed: 10 }, 12 * MIN);
    manager.checkErrorRate(CH, 13 * MIN);
    expect(over()).toEqual([]);
    manager.countOutcome({ messages: 10, failed: 1 }, 23 * MIN);
    manager.checkErrorRate(CH, 24 * MIN);

    expect(over()).toHaveLength(1);
  });

  it('is not told of a failure rate when no message came, or the channel did not run for the whole window', () => {
    deploy(alertOn(RATE));
    manager.checkErrorRate(CH, 0);
    manager.countOutcome({ messages: 4, failed: 4 }, MIN);
    manager.checkErrorRate(CH, 2 * MIN);
    manager.checkErrorRate(CH, 20 * MIN);
    manager.forgetRates();
    manager.countOutcome({ messages: 1, failed: 1 }, 21 * MIN);
    manager.checkErrorRate(CH, 21 * MIN);
    manager.countOutcome({ messages: 1, failed: 0 }, 29 * MIN);
    manager.checkErrorRate(CH, 30 * MIN);
    expect(over()).toEqual([]);
    manager.checkErrorRate(CH, 31 * MIN);

    expect(over()).toHaveLength(1);
  });

  it('is told after a deploy only once a whole window of failures was counted', () => {
    deploy(alertOn(RATE));
    manager.countOutcome({ messages: 4, failed: 4 }, MIN);
    manager.checkErrorRate(CH, 2 * MIN);
    deploy(alertOn(RATE));
    manager.checkErrorRate(CH, 3 * MIN);
    manager.countOutcome({ messages: 1, failed: 0 }, 4 * MIN);
    manager.checkErrorRate(CH, 12 * MIN);
    expect(over()).toEqual([]);
    manager.checkErrorRate(CH, 13 * MIN);

    expect(over()).toHaveLength(1);
  });

  it('is told when the channel receives a message after a silence, also after a deploy', () => {
    deploy(alertOn(SILENCE));
    manager.checkSilence(CH, 0, 10 * MIN);
    deploy(alertOn(SILENCE));
    manager.checkSilence(CH, 11 * MIN, 12 * MIN);
    expect(over()).toEqual([]);
    manager.endSilence(CH, 13 * MIN);
    manager.endSilence(CH, 14 * MIN);

    expect(over()).toEqual(['told: It is over: the channel receives messages again']);
  });

  it('is not told of an alert that was changed meanwhile, which begins again', () => {
    deploy(alertOn(SILENCE));
    manager.checkSilence(CH, 0, 10 * MIN);
    manager.loadAlerts([alertOn(SILENCE, { name: 'Renamed' })]);
    manager.endSilence(CH, 13 * MIN);

    expect(over()).toEqual([]);
  });

  it('is not told of an alert that was changed or switched off while the channel was not deployed', () => {
    deploy(alertOn(QUEUE));
    queues(0, lis(6));
    queues(10, lis(6));
    deploy(alertOn(SILENCE));
    manager.endSilence(CH, 11 * MIN);
    expect(over()).toEqual([]);

    manager.checkSilence(CH, 11 * MIN, 21 * MIN);
    open.keep([]);
    deploy(alertOn(SILENCE));
    manager.endSilence(CH, 22 * MIN);
    expect(over()).toEqual([]);
  });
});
