import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AlertManager } from '../alert-manager.js';
import type { LoadedAlert, ChannelErrorEvent } from '../alert-evaluator.js';
import type { ActionDispatcherDeps } from '../action-dispatcher.js';

function makeEvent(overrides?: Partial<ChannelErrorEvent>): ChannelErrorEvent {
  return {
    channelId: 'ch-001',
    errorTypes: ['SOURCE_CONNECTOR'],
    errorMessage: 'Connection refused',
    timestamp: 1000,
    ...overrides,
  };
}

function makeAlert(overrides?: Partial<LoadedAlert>): LoadedAlert {
  return {
    id: 'alert-001',
    name: 'Test Alert',
    enabled: true,
    trigger: { type: 'CHANNEL_ERROR', errorTypes: ['ANY'], regex: null },
    channelIds: [],
    actions: [{ id: 'a1', actionType: 'EMAIL', recipients: ['admin@test.com'], properties: null }],
    subjectTemplate: null,
    bodyTemplate: null,
    reAlertIntervalMs: null,
    maxAlerts: null,
    ...overrides,
  };
}

function makeDeps(): ActionDispatcherDeps {
  return {
    logger: { warn: vi.fn() },
  };
}

let manager: AlertManager;
let deps: ActionDispatcherDeps;

beforeEach(() => {
  vi.clearAllMocks();
  deps = makeDeps();
  manager = new AlertManager(deps);
});

describe('AlertManager.loadAlerts', () => {
  it('loads alerts', () => {
    const alerts = [makeAlert()];
    manager.loadAlerts(alerts);
    expect(manager.getAlerts()).toEqual(alerts);
  });

  it('replaces previous alerts', () => {
    manager.loadAlerts([makeAlert({ id: 'a1' })]);
    manager.loadAlerts([makeAlert({ id: 'a2' })]);
    expect(manager.getAlerts()).toHaveLength(1);
    expect(manager.getAlerts()[0]?.id).toBe('a2');
  });

  it('warns of an alert whose regex does not compile, since it can never match', () => {
    const withRegex = (id: string, regex: string | null, enabled = true): LoadedAlert =>
      makeAlert({ id, enabled, trigger: { type: 'CHANNEL_ERROR', errorTypes: ['ANY'], regex } });
    manager = new AlertManager({ ...deps, channelName: 'ADT Inbound' });
    manager.loadAlerts([
      withRegex('bad', '[unclosed'), withRegex('good', 'timeout|refused'), withRegex('none', null), withRegex('off', '(', false),
    ]);
    expect(deps.logger.warn).toHaveBeenCalledTimes(1);
    expect(deps.logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ alertId: 'bad', alertName: 'Test Alert', channelName: 'ADT Inbound', errMsg: expect.stringContaining('Unterminated character class') as string }),
      expect.stringContaining('never fires'),
    );
  });
});

describe('AlertManager.loadAlerts on a channel that is running', () => {
  const limited = makeAlert({ maxAlerts: 1, reAlertIntervalMs: 0 });
  const silent = makeAlert({ trigger: { type: 'NO_MESSAGES', errorTypes: [], regex: null, windowMinutes: 1 } });
  const to = (recipient: string): Pick<LoadedAlert, 'actions'> => ({ actions: [{ id: recipient, actionType: 'EMAIL', recipients: [recipient], properties: null }] });

  /** Reloads while the first email is being sent, as a mail server that hangs allows. */
  function reloadingDuringTheFirstSend(reload: () => void): string[] {
    const sent: string[] = [];
    manager = new AlertManager({
      ...deps,
      emailSender: async (recipients) => {
        sent.push(...recipients);
        if (sent.length === 1) reload();
      },
    });
    return sent;
  }

  describe.each([
    ['an error', makeAlert({ maxAlerts: 1, reAlertIntervalMs: 0 }), (): Promise<void> => manager.handleEvent(makeEvent())],
    ['a silence', { ...silent, maxAlerts: 1 }, (): Promise<void> => manager.checkSilence('ch-001', 0, 120_000)],
  ] as const)('while an alert on %s is being sent', (_on, alert, raise) => {
    const first = { ...alert, ...to('first@test.com'), id: 'a' };
    const second = { ...alert, ...to('old@test.com'), id: 'b' };

    it('does not send one that was disabled or deleted meanwhile', async () => {
      const sent = reloadingDuringTheFirstSend(() => { manager.loadAlerts([{ ...first }]); });
      manager.loadAlerts([first, second]);

      await raise();

      expect(sent).toEqual(['first@test.com']);
    });

    it('sends one that changed meanwhile as it is now, once', async () => {
      const sent = reloadingDuringTheFirstSend(() => { manager.loadAlerts([{ ...first }, { ...second, ...to('new@test.com') }]); });
      manager.loadAlerts([first, second]);

      await raise();
      await raise();

      expect(sent).toEqual(['first@test.com', 'new@test.com']);
    });

    it('counts the one being sent before it is changed, so the new one still alerts', async () => {
      const sent = reloadingDuringTheFirstSend(() => { manager.loadAlerts([{ ...first, ...to('new@test.com') }]); });
      manager.loadAlerts([first]);

      await raise();
      await raise();

      expect(sent).toEqual(['first@test.com', 'new@test.com']);
    });

    it('still sends one that was loaded again as it was', async () => {
      const sent = reloadingDuringTheFirstSend(() => { manager.loadAlerts([{ ...first }, { ...second }]); });
      manager.loadAlerts([first, second]);

      await raise();

      expect(sent).toEqual(['first@test.com', 'old@test.com']);
    });
  });

  it('keeps counting an alert that did not change', async () => {
    manager.loadAlerts([limited]);
    await manager.handleEvent(makeEvent());

    manager.loadAlerts([makeAlert({ maxAlerts: 1, reAlertIntervalMs: 0 }), makeAlert({ id: 'alert-002', channelIds: ['ch-002'] })]);
    await manager.handleEvent(makeEvent());

    expect(deps.logger.warn).toHaveBeenCalledTimes(1);
  });

  it('counts an alert that changed from the start', async () => {
    manager.loadAlerts([limited]);
    await manager.handleEvent(makeEvent());

    manager.loadAlerts([{ ...limited, actions: [{ id: 'a2', actionType: 'EMAIL', recipients: ['second@test.com'], properties: null }] }]);
    await manager.handleEvent(makeEvent());

    expect(deps.logger.warn).toHaveBeenCalledTimes(2);
  });

  it('counts an alert that was away from the start', async () => {
    manager.loadAlerts([limited]);
    await manager.handleEvent(makeEvent());

    manager.loadAlerts([]);
    manager.loadAlerts([limited]);
    await manager.handleEvent(makeEvent());

    expect(deps.logger.warn).toHaveBeenCalledTimes(2);
  });

  it('alerts again on a silence when the alert itself changed', async () => {
    manager.loadAlerts([silent]);
    await manager.checkSilence('ch-001', 0, 120_000);

    manager.loadAlerts([{ ...silent, name: 'Renamed' }]);
    await manager.checkSilence('ch-001', 0, 240_000);

    expect(deps.logger.warn).toHaveBeenCalledTimes(2);
  });

  it('does not alert again on a silence when another alert changed', async () => {
    manager.loadAlerts([silent]);
    await manager.checkSilence('ch-001', 0, 120_000);

    manager.loadAlerts([silent, makeAlert({ id: 'alert-002' })]);
    await manager.checkSilence('ch-001', 0, 240_000);

    expect(deps.logger.warn).toHaveBeenCalledTimes(1);
  });

  it('does not warn again of a regex that does not compile', () => {
    const bad = makeAlert({ trigger: { type: 'CHANNEL_ERROR', errorTypes: ['ANY'], regex: '(' } });
    manager.loadAlerts([bad]);
    manager.loadAlerts([bad]);

    expect(deps.logger.warn).toHaveBeenCalledTimes(1);
  });
});

describe('an alert that changed while another was being sent, and its event', () => {
  const alert = (id: string, regex: string | null): LoadedAlert => makeAlert({
    id, trigger: { type: 'CHANNEL_ERROR', errorTypes: ['ANY'], regex }, actions: [{ id, actionType: 'EMAIL', recipients: [`${id}@test.com`], properties: null }],
  });

  it.each([
    ['is sent when the alert still matches it', 'refused', ['a@test.com', 'b@test.com']],
    ['is not sent when the alert no longer matches it', 'timeout', ['a@test.com']],
  ])('%s', async (_what, regex, expected) => {
    const sent: string[] = [];
    manager = new AlertManager({
      ...deps,
      emailSender: async (recipients) => {
        sent.push(...recipients);
        if (sent.length === 1) manager.loadAlerts([alert('a', null), alert('b', regex)]);
      },
    });
    manager.loadAlerts([alert('a', null), alert('b', null)]);

    await manager.handleEvent(makeEvent());

    expect(sent).toEqual(expected);
  });
});

describe('AlertManager.handleEvent', () => {
  it('dispatches matching alert actions', async () => {
    manager.loadAlerts([makeAlert()]);
    await manager.handleEvent(makeEvent());

    expect(deps.logger.warn).toHaveBeenCalledTimes(1);
  });

  it('does not dispatch for non-matching events', async () => {
    manager.loadAlerts([makeAlert({
      trigger: { type: 'CHANNEL_ERROR', errorTypes: ['DESTINATION_CONNECTOR'], regex: null },
    })]);

    await manager.handleEvent(makeEvent({ errorTypes: ['SOURCE_CONNECTOR'] }));

    expect(deps.logger.warn).not.toHaveBeenCalled();
  });

  it('does not dispatch for disabled alerts', async () => {
    manager.loadAlerts([makeAlert({ enabled: false })]);
    await manager.handleEvent(makeEvent());

    expect(deps.logger.warn).not.toHaveBeenCalled();
  });
});

describe('AlertManager throttling', () => {
  it('throttles re-alerts within interval', async () => {
    manager.loadAlerts([makeAlert({ reAlertIntervalMs: 5000 })]);

    await manager.handleEvent(makeEvent({ timestamp: 1000 }));
    expect(deps.logger.warn).toHaveBeenCalledTimes(1);

    await manager.handleEvent(makeEvent({ timestamp: 2000 }));
    expect(deps.logger.warn).toHaveBeenCalledTimes(1);

    await manager.handleEvent(makeEvent({ timestamp: 7000 }));
    expect(deps.logger.warn).toHaveBeenCalledTimes(2);
  });

  it('sends at most one alert a minute when no re-alert interval is set', async () => {
    manager.loadAlerts([makeAlert({ reAlertIntervalMs: null })]);

    await manager.handleEvent(makeEvent({ timestamp: 1_000 }));
    await manager.handleEvent(makeEvent({ timestamp: 2_000 }));
    await manager.handleEvent(makeEvent({ timestamp: 60_999 }));
    expect(deps.logger.warn).toHaveBeenCalledTimes(1);

    await manager.handleEvent(makeEvent({ timestamp: 61_000 }));
    expect(deps.logger.warn).toHaveBeenCalledTimes(2);
  });

  it('sends one alert when many errors arrive at once', async () => {
    let release: () => void = () => undefined;
    const emailSender = vi.fn().mockImplementation(() => new Promise<void>((resolve) => { release = resolve; }));
    manager = new AlertManager({ ...deps, emailSender });
    manager.loadAlerts([makeAlert({ reAlertIntervalMs: 5_000 })]);

    const all = Promise.all([manager.handleEvent(makeEvent()), manager.handleEvent(makeEvent()), manager.handleEvent(makeEvent())]);
    await Promise.resolve();
    release();
    await all;

    expect(emailSender).toHaveBeenCalledTimes(1);
  });

  it('does not throttle when reAlertIntervalMs is 0', async () => {
    manager.loadAlerts([makeAlert({ reAlertIntervalMs: 0 })]);

    await manager.handleEvent(makeEvent({ timestamp: 1000 }));
    await manager.handleEvent(makeEvent({ timestamp: 1001 }));

    expect(deps.logger.warn).toHaveBeenCalledTimes(2);
  });
});

describe('AlertManager max alerts', () => {
  it('stops after maxAlerts is reached', async () => {
    manager.loadAlerts([makeAlert({ maxAlerts: 2, reAlertIntervalMs: 0 })]);

    await manager.handleEvent(makeEvent({ timestamp: 1 }));
    await manager.handleEvent(makeEvent({ timestamp: 2 }));
    await manager.handleEvent(makeEvent({ timestamp: 3 }));

    expect(deps.logger.warn).toHaveBeenCalledTimes(2);
  });

  it('does not limit when maxAlerts is null', async () => {
    manager.loadAlerts([makeAlert({ maxAlerts: null, reAlertIntervalMs: 0 })]);

    await manager.handleEvent(makeEvent({ timestamp: 1 }));
    await manager.handleEvent(makeEvent({ timestamp: 2 }));
    await manager.handleEvent(makeEvent({ timestamp: 3 }));

    expect(deps.logger.warn).toHaveBeenCalledTimes(3);
  });
});

describe('AlertManager.resetAlert', () => {
  it('resets throttle state for a specific alert', async () => {
    manager.loadAlerts([makeAlert({ id: 'a1', maxAlerts: 1 })]);

    await manager.handleEvent(makeEvent({ timestamp: 1 }));
    expect(deps.logger.warn).toHaveBeenCalledTimes(1);

    await manager.handleEvent(makeEvent({ timestamp: 2 }));
    expect(deps.logger.warn).toHaveBeenCalledTimes(1);

    manager.resetAlert('a1');

    await manager.handleEvent(makeEvent({ timestamp: 3 }));
    expect(deps.logger.warn).toHaveBeenCalledTimes(2);
  });
});

describe('AlertManager.clearThrottleState', () => {
  it('clears all throttle state', async () => {
    manager.loadAlerts([
      makeAlert({ id: 'a1', maxAlerts: 1 }),
      makeAlert({ id: 'a2', maxAlerts: 1 }),
    ]);

    await manager.handleEvent(makeEvent({ timestamp: 1 }));
    expect(deps.logger.warn).toHaveBeenCalledTimes(2);

    await manager.handleEvent(makeEvent({ timestamp: 2 }));
    expect(deps.logger.warn).toHaveBeenCalledTimes(2);

    manager.clearThrottleState();

    await manager.handleEvent(makeEvent({ timestamp: 3 }));
    expect(deps.logger.warn).toHaveBeenCalledTimes(4);
  });
});

describe('AlertManager.checkSilence', () => {
  const MIN = 60_000;
  const silenceAlert = (overrides?: Partial<LoadedAlert>): LoadedAlert => makeAlert({
    id: 'silence-1',
    trigger: { type: 'NO_MESSAGES', errorTypes: [], regex: null, windowMinutes: 10 },
    ...overrides,
  });
  const fired = (): number => (deps.logger.warn as ReturnType<typeof vi.fn>).mock.calls.length;

  it('does not alert before the window has passed', async () => {
    manager.loadAlerts([silenceAlert()]);
    await manager.checkSilence('ch-001', 0, 9 * MIN);
    expect(fired()).toBe(0);
  });

  it('alerts once the channel has been silent for the window', async () => {
    manager.loadAlerts([silenceAlert()]);
    await manager.checkSilence('ch-001', 0, 10 * MIN);
    expect(fired()).toBe(1);
    expect((deps.logger.warn as ReturnType<typeof vi.fn>).mock.calls[0]![1]).toContain('No messages received in the last 10 minutes');
  });

  it('alerts only once per silence without a re-alert interval', async () => {
    manager.loadAlerts([silenceAlert()]);
    await manager.checkSilence('ch-001', 0, 10 * MIN);
    await manager.checkSilence('ch-001', 0, 60 * MIN);
    expect(fired()).toBe(1);
  });

  it('alerts again for a new silence after a message arrives', async () => {
    manager.loadAlerts([silenceAlert()]);
    await manager.checkSilence('ch-001', 0, 10 * MIN);
    await manager.checkSilence('ch-001', 20 * MIN, 30 * MIN);
    expect(fired()).toBe(2);
  });

  it('repeats during one silence at the re-alert interval', async () => {
    manager.loadAlerts([silenceAlert({ reAlertIntervalMs: 30 * MIN })]);
    await manager.checkSilence('ch-001', 0, 10 * MIN);
    await manager.checkSilence('ch-001', 0, 20 * MIN);
    await manager.checkSilence('ch-001', 0, 40 * MIN);
    expect(fired()).toBe(2);
  });

  it('stops at maxAlerts', async () => {
    manager.loadAlerts([silenceAlert({ reAlertIntervalMs: MIN, maxAlerts: 2 })]);
    for (let t = 10; t <= 15; t++) await manager.checkSilence('ch-001', 0, t * MIN);
    expect(fired()).toBe(2);
  });

  it('ignores disabled alerts, other channels and CHANNEL_ERROR alerts', async () => {
    manager.loadAlerts([
      silenceAlert({ id: 's-disabled', enabled: false }),
      silenceAlert({ id: 's-other', channelIds: ['ch-other'] }),
      makeAlert({ id: 'errors' }),
    ]);
    await manager.checkSilence('ch-001', 0, 60 * MIN);
    expect(fired()).toBe(0);
  });

  it('never fires a NO_MESSAGES alert for an error event', async () => {
    manager.loadAlerts([silenceAlert()]);
    await manager.handleEvent(makeEvent());
    expect(fired()).toBe(0);
  });
});
