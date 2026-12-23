import { describe, it, expect, vi, beforeEach } from 'vitest';
import { dispatchActions, substituteAlertTemplate, type ActionDispatcherDeps } from '../action-dispatcher.js';
import type { LoadedAlert, ChannelErrorEvent } from '../alert-evaluator.js';
import { ALERT_TEMPLATE_VARIABLES } from '@galvanigraph/core-models';

function makeEvent(overrides?: Partial<ChannelErrorEvent>): ChannelErrorEvent {
  return {
    channelId: 'ch-001',
    errorTypes: ['SOURCE_CONNECTOR'],
    errorMessage: 'Connection refused',
    timestamp: 1709337600000,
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

function makeDeps(overrides?: Partial<ActionDispatcherDeps>): ActionDispatcherDeps {
  return {
    logger: { warn: vi.fn() },
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('substituteAlertTemplate', () => {
  const alert = makeAlert({ name: 'My Alert' });
  const event = makeEvent({ channelId: 'ch-test', errorTypes: ['SOURCE_CONNECTOR'], errorMessage: 'Timeout' });

  it('substitutes ${alertName}', () => {
    expect(substituteAlertTemplate('Alert: ${alertName}', alert, event)).toBe('Alert: My Alert');
  });

  it('substitutes ${channelId}', () => {
    expect(substituteAlertTemplate('Ch: ${channelId}', alert, event)).toBe('Ch: ch-test');
  });

  it('substitutes ${errorType}, with each stage of a message that failed in several', () => {
    expect(substituteAlertTemplate('Type: ${errorType}', alert, event)).toBe('Type: SOURCE_CONNECTOR');
    const several = makeEvent({ errorTypes: ['DESTINATION_FILTER', 'DESTINATION_CONNECTOR'] });
    expect(substituteAlertTemplate('Type: ${errorType}', alert, several)).toBe('Type: DESTINATION_FILTER, DESTINATION_CONNECTOR');
  });

  it('substitutes ${errorMessage}', () => {
    expect(substituteAlertTemplate('Err: ${errorMessage}', alert, event)).toBe('Err: Timeout');
  });

  it('substitutes ${timestamp}', () => {
    const result = substituteAlertTemplate('Time: ${timestamp}', alert, event);
    expect(result).toContain('Time: ');
    expect(result).toContain('2024'); // Fixed timestamp is in 2024
  });

  it('returns template unchanged when no placeholders', () => {
    expect(substituteAlertTemplate('plain text', alert, event)).toBe('plain text');
  });

  it('substitutes ${channelName} with the channel name', () => {
    expect(substituteAlertTemplate('On ${channelName}', alert, event, 'ADT Inbound')).toBe('On ADT Inbound');
  });

  it('falls back to the channel ID for ${channelName} when the name is unknown', () => {
    expect(substituteAlertTemplate('On ${channelName}', alert, event)).toBe('On ch-test');
  });

  it('substitutes every listed variable', () => {
    const template = ALERT_TEMPLATE_VARIABLES.map((v) => '${' + v.name + '}').join('|');
    expect(substituteAlertTemplate(template, alert, event, 'ADT')).not.toContain('${');
  });

  it('leaves unknown placeholders as written', () => {
    expect(substituteAlertTemplate('Err: ${error}', alert, event)).toBe('Err: ${error}');
  });
});

describe('dispatchActions', () => {
  it('sends email when emailSender is configured', async () => {
    const emailSender = vi.fn().mockResolvedValue(undefined);
    const deps = makeDeps({ emailSender });
    const alert = makeAlert({
      actions: [{ id: 'a1', actionType: 'EMAIL', recipients: ['admin@test.com'], properties: null }],
    });

    await dispatchActions(alert, makeEvent(), deps);

    expect(emailSender).toHaveBeenCalledTimes(1);
    expect(emailSender).toHaveBeenCalledWith(
      ['admin@test.com'],
      'Alert: Test Alert',
      expect.any(String),
    );
  });

  it('uses subjectTemplate for email subject', async () => {
    const emailSender = vi.fn().mockResolvedValue(undefined);
    const deps = makeDeps({ emailSender });
    const alert = makeAlert({
      subjectTemplate: 'Error in ${channelId}',
      actions: [{ id: 'a1', actionType: 'EMAIL', recipients: ['admin@test.com'], properties: null }],
    });

    await dispatchActions(alert, makeEvent({ channelId: 'ch-abc' }), deps);

    expect(emailSender).toHaveBeenCalledWith(
      ['admin@test.com'],
      'Error in ch-abc',
      expect.any(String),
    );
  });

  it('fills ${channelName} from the channel the manager serves', async () => {
    const emailSender = vi.fn().mockResolvedValue(undefined);
    const deps = makeDeps({ emailSender, channelName: 'Lab Results' });
    const alert = makeAlert({ subjectTemplate: 'Error in ${channelName}' });

    await dispatchActions(alert, makeEvent(), deps);

    expect(emailSender).toHaveBeenCalledWith(['admin@test.com'], 'Error in Lab Results', expect.any(String));
  });

  it('uses default subject when no subjectTemplate', async () => {
    const emailSender = vi.fn().mockResolvedValue(undefined);
    const deps = makeDeps({ emailSender });
    const alert = makeAlert({
      name: 'My Alert',
      subjectTemplate: null,
      actions: [{ id: 'a1', actionType: 'EMAIL', recipients: ['admin@test.com'], properties: null }],
    });

    await dispatchActions(alert, makeEvent(), deps);

    expect(emailSender).toHaveBeenCalledWith(
      ['admin@test.com'],
      'Alert: My Alert',
      expect.any(String),
    );
  });

  it('logs warning when EMAIL action has no recipients', async () => {
    const emailSender = vi.fn().mockResolvedValue(undefined);
    const deps = makeDeps({ emailSender });
    const alert = makeAlert({
      actions: [{ id: 'a1', actionType: 'EMAIL', recipients: [], properties: null }],
    });

    await dispatchActions(alert, makeEvent(), deps);

    expect(emailSender).not.toHaveBeenCalled();
    expect(deps.logger.warn).toHaveBeenCalledTimes(1);
    const [, message] = (deps.logger.warn as ReturnType<typeof vi.fn>).mock.calls[0] as [Record<string, unknown>, string];
    expect(message).toContain('no recipients');
  });

  it('logs warning when emailSender is not configured', async () => {
    const deps = makeDeps();
    const alert = makeAlert({
      actions: [{ id: 'a1', actionType: 'EMAIL', recipients: ['admin@test.com'], properties: null }],
    });

    await dispatchActions(alert, makeEvent(), deps);

    expect(deps.logger.warn).toHaveBeenCalledTimes(1);
    const [, message] = (deps.logger.warn as ReturnType<typeof vi.fn>).mock.calls[0] as [Record<string, unknown>, string];
    expect(message).toContain('no email sender configured');
  });

  it('logs warning when emailSender throws', async () => {
    const emailSender = vi.fn().mockRejectedValue(new Error('SMTP down'));
    const deps = makeDeps({ emailSender });
    const alert = makeAlert({
      actions: [{ id: 'a1', actionType: 'EMAIL', recipients: ['admin@test.com'], properties: null }],
    });

    await dispatchActions(alert, makeEvent(), deps);

    expect(emailSender).toHaveBeenCalledTimes(1);
    expect(deps.logger.warn).toHaveBeenCalledTimes(1);
    const [, message] = (deps.logger.warn as ReturnType<typeof vi.fn>).mock.calls[0] as [Record<string, unknown>, string];
    expect(message).toContain('Failed to send alert email');
  });

  it('dispatches CHANNEL action to channelSender', async () => {
    const channelSender = vi.fn().mockResolvedValue(undefined);
    const deps = makeDeps({ channelSender });
    const alert = makeAlert({
      actions: [{
        id: 'a1',
        actionType: 'CHANNEL',
        recipients: [],
        properties: { channelId: 'target-ch' },
      }],
    });

    await dispatchActions(alert, makeEvent(), deps);

    expect(channelSender).toHaveBeenCalledTimes(1);
    expect(channelSender).toHaveBeenCalledWith('target-ch', expect.any(String));
  });

  it('logs warning when CHANNEL action has no channelSender', async () => {
    const deps = makeDeps();
    const alert = makeAlert({
      actions: [{
        id: 'a1',
        actionType: 'CHANNEL',
        recipients: [],
        properties: { channelId: 'target-ch' },
      }],
    });

    await dispatchActions(alert, makeEvent(), deps);

    expect(deps.logger.warn).toHaveBeenCalledTimes(1);
  });

  it('logs why a CHANNEL send failed, with the failed statement and without the alert\'s text (#693)', async () => {
    const channelSender = vi.fn().mockRejectedValue(new Error('Failed to initialize message: Failed query (57P01)', { cause: Object.assign(new Error('Failed query (57P01)'), { statement: 'insert into "messages"' }) }));
    const deps = makeDeps({ channelSender });
    const alert = makeAlert({
      actions: [{
        id: 'a1',
        actionType: 'CHANNEL',
        recipients: [],
        properties: { channelId: 'target-ch' },
      }],
    });

    await dispatchActions(alert, makeEvent({ errorMessage: 'MRN-8675309 was refused' }), deps);

    expect(deps.logger.warn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      errMsg: 'Failed to initialize message: Failed query (57P01)', statement: 'insert into "messages"', targetChannelId: 'target-ch',
    }), 'Failed to dispatch alert to channel target-ch');
    expect(JSON.stringify((deps.logger.warn as ReturnType<typeof vi.fn>).mock.calls)).not.toContain('MRN-8675309');
  });

  it('dispatches multiple actions', async () => {
    const channelSender = vi.fn().mockResolvedValue(undefined);
    const emailSender = vi.fn().mockResolvedValue(undefined);
    const deps = makeDeps({ channelSender, emailSender });
    const alert = makeAlert({
      actions: [
        { id: 'a1', actionType: 'EMAIL', recipients: ['admin@test.com'], properties: null },
        { id: 'a2', actionType: 'CHANNEL', recipients: [], properties: { channelId: 'ch-target' } },
      ],
    });

    await dispatchActions(alert, makeEvent(), deps);

    expect(emailSender).toHaveBeenCalledTimes(1);
    expect(channelSender).toHaveBeenCalledTimes(1);
  });

  it('uses bodyTemplate when available', async () => {
    const channelSender = vi.fn().mockResolvedValue(undefined);
    const deps = makeDeps({ channelSender });
    const alert = makeAlert({
      bodyTemplate: 'ERROR in ${channelId}: ${errorMessage}',
      actions: [{
        id: 'a1',
        actionType: 'CHANNEL',
        recipients: [],
        properties: { channelId: 'target-ch' },
      }],
    });

    await dispatchActions(alert, makeEvent({ channelId: 'ch-src', errorMessage: 'bad data' }), deps);

    expect(channelSender).toHaveBeenCalledWith('target-ch', 'ERROR in ch-src: bad data');
  });

  it('uses default body when no template', async () => {
    const channelSender = vi.fn().mockResolvedValue(undefined);
    const deps = makeDeps({ channelSender });
    const alert = makeAlert({
      bodyTemplate: null,
      actions: [{
        id: 'a1',
        actionType: 'CHANNEL',
        recipients: [],
        properties: { channelId: 'target-ch' },
      }],
    });

    await dispatchActions(alert, makeEvent(), deps);

    const content = channelSender.mock.calls[0]?.[1] as string;
    expect(content).toContain('Alert: Test Alert');
    expect(content).toContain('Channel: ch-001');
    expect(content).toContain('Error: Connection refused');
  });

  it('handles LOG action by logging warning', async () => {
    const deps = makeDeps();
    const alert = makeAlert({
      actions: [{ id: 'a1', actionType: 'LOG', recipients: [], properties: null }],
    });

    await dispatchActions(alert, makeEvent({ errorMessage: 'disk full' }), deps);

    expect(deps.logger.warn).toHaveBeenCalledTimes(1);
    const [, message] = (deps.logger.warn as ReturnType<typeof vi.fn>).mock.calls[0] as [Record<string, unknown>, string];
    expect(message).toContain('Test Alert');
    expect(message).toContain('disk full');
  });

  it('handles LOG action with correct metadata', async () => {
    const deps = makeDeps();
    const alert = makeAlert({
      id: 'alert-999',
      name: 'Critical Alert',
      actions: [{ id: 'a1', actionType: 'LOG', recipients: [], properties: null }],
    });

    await dispatchActions(alert, makeEvent({ channelId: 'ch-xyz' }), deps);

    expect(deps.logger.warn).toHaveBeenCalledTimes(1);
    const [obj] = (deps.logger.warn as ReturnType<typeof vi.fn>).mock.calls[0] as [Record<string, unknown>];
    expect(obj['alertId']).toBe('alert-999');
    expect(obj['alertName']).toBe('Critical Alert');
    expect(obj['channelId']).toBe('ch-xyz');
  });
});
