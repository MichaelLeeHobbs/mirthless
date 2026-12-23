import { describe, it, expect, vi, beforeEach } from 'vitest';
import { dispatchActions, dispatchCertificateNotice, substituteAlertTemplate, type ActionDispatcherDeps } from '../action-dispatcher.js';
import type { AlertDelivery } from '../alert-deliveries.js';
import type { AlertAction, LoadedAlert, ChannelErrorEvent } from '../alert-evaluator.js';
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
    deliver: vi.fn(),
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

  it.each([
    [['DESTINATION_CONNECTOR'], 'Error in the destination connector'],
    [['SOURCE_FILTER', 'SOURCE_CONNECTOR'], 'Error in the source filter and the source connector'],
  ] as const)('says in ${summary} where %j failed, and not the error, which can quote the message', (errorTypes, expected) => {
    const failed = makeEvent({ errorTypes, errorMessage: 'No match for PID|1||12345' });
    expect(substituteAlertTemplate('${summary}', alert, failed)).toBe(expected);
  });

  it.each(['QUEUE_DEPTH', 'ERROR_RATE', 'NO_MESSAGES'] as const)('says in ${summary} all that a %s alert found', (errorType) => {
    const found = makeEvent({ errorTypes: [errorType], errorMessage: '12 messages wait' });
    expect(substituteAlertTemplate('${summary}', alert, found)).toBe('12 messages wait');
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
  const EMAIL: AlertAction = { id: 'a1', actionType: 'EMAIL', recipients: ['admin@test.com'], properties: null };
  const CHANNEL: AlertAction = { id: 'a2', actionType: 'CHANNEL', recipients: [], properties: { channelId: 'target-ch' } };

  function delivered(alert: Partial<LoadedAlert>, event: Partial<ChannelErrorEvent> = {}, channelName?: string): AlertDelivery[] {
    const deliver = vi.fn<ActionDispatcherDeps['deliver']>();
    dispatchActions(makeAlert(alert), makeEvent(event), makeDeps({ deliver, ...(channelName === undefined ? {} : { channelName }) }));
    return deliver.mock.calls.map(([delivery]) => delivery);
  }

  it('hands over one delivery for each action, each with an id of its own', () => {
    const all = delivered({ actions: [EMAIL, CHANNEL] });
    expect(all).toMatchObject([EMAIL, CHANNEL].map((action) => ({ action, alert: { id: 'alert-001', name: 'Test Alert' }, channelId: 'ch-001' })));
    expect(new Set(all.map(({ id }) => id)).size).toBe(2);
  });

  it('fills the templates of the alert', () => {
    const [sent] = delivered({ subjectTemplate: 'Error in ${channelName}', bodyTemplate: 'ERROR in ${channelId}: ${errorMessage}' }, { channelId: 'ch-src', errorMessage: 'bad data' }, 'Lab Results');
    expect(sent).toMatchObject({ subject: 'Error in Lab Results', body: 'ERROR in ch-src: bad data' });
  });

  it('hands over the values as well, for an action with a template of its own', () => {
    const [sent] = delivered({ actions: [EMAIL] }, {}, 'ADT Inbound');
    expect(sent?.values).toEqual({
      alertName: 'Test Alert', channelName: 'ADT Inbound', channelId: 'ch-001', errorType: 'SOURCE_CONNECTOR',
      summary: 'Error in the source connector', errorMessage: 'Connection refused', timestamp: '2024-03-02T00:00:00.000Z',
    });
  });

  it('has a subject and a body of its own for an alert without templates', () => {
    const [sent] = delivered({ name: 'My Alert' });
    expect(sent!.subject).toBe('Alert: My Alert');
    expect(sent!.body.split('\n')).toEqual(expect.arrayContaining(['Alert: My Alert', 'Channel: ch-001', 'Error: Connection refused']));
  });

  it('handles LOG action by logging warning', () => {
    const deps = makeDeps();
    const alert = makeAlert({
      actions: [{ id: 'a1', actionType: 'LOG', recipients: [], properties: null }],
    });

    dispatchActions(alert, makeEvent({ errorMessage: 'disk full' }), deps);

    expect(deps.logger.warn).toHaveBeenCalledTimes(1);
    const [, message] = (deps.logger.warn as ReturnType<typeof vi.fn>).mock.calls[0] as [Record<string, unknown>, string];
    expect(message).toContain('Test Alert');
    expect(message).toContain('disk full');
  });

  it('handles LOG action with correct metadata', () => {
    const deps = makeDeps();
    const alert = makeAlert({
      id: 'alert-999',
      name: 'Critical Alert',
      actions: [{ id: 'a1', actionType: 'LOG', recipients: [], properties: null }],
    });

    dispatchActions(alert, makeEvent({ channelId: 'ch-xyz' }), deps);

    expect(deps.logger.warn).toHaveBeenCalledTimes(1);
    const [obj] = (deps.logger.warn as ReturnType<typeof vi.fn>).mock.calls[0] as [Record<string, unknown>];
    expect(obj['alertId']).toBe('alert-999');
    expect(obj['alertName']).toBe('Critical Alert');
    expect(obj['channelId']).toBe('ch-xyz');
  });
});

describe('dispatchCertificateNotice', () => {
  const notice = {
    certificateId: 'cert-1', occasion: 'cert-1:7', summary: 'The certificate "lab" expires in 7 days', text: 'The certificate "lab" expires in 7 days. It is used by the channels ADT and Lab.',
    usedBy: { ids: 'ch-1, ch-2', names: 'ADT and Lab' }, timestamp: 1709337600000,
  };

  it('SEC-CRT-02: hands over one delivery for each action, about the certificate and none of its channels', () => {
    const deliver = vi.fn<(delivery: AlertDelivery) => void>();
    const actions: AlertAction[] = [
      { id: 'a1', actionType: 'EMAIL', recipients: ['admin@test.com'], properties: null },
      { id: 'a2', actionType: 'WEBHOOK', recipients: [], properties: null },
    ];

    dispatchCertificateNotice(makeAlert({ actions }), notice, makeDeps({ deliver }));

    const sent = deliver.mock.calls.map(([delivery]) => delivery);
    expect(sent.map(({ action }) => action.id)).toEqual(['a1', 'a2']);
    expect(sent[0]).toMatchObject({
      channelId: null, certificateId: 'cert-1', occasion: 'cert-1:7', cleared: false, subject: 'Alert: Test Alert', body: `Alert: Test Alert\n${notice.text}\nTime: 2024-03-02T00:00:00.000Z`,
    });
  });

  it('fills the templates of the alert with the channels that use it', () => {
    const deliver = vi.fn<(delivery: AlertDelivery) => void>();
    const template = ALERT_TEMPLATE_VARIABLES.map((v) => '${' + v.name + '}').join('|');

    dispatchCertificateNotice(makeAlert({ subjectTemplate: '${channelName}', bodyTemplate: template }), notice, makeDeps({ deliver }));

    expect(deliver.mock.calls[0]?.[0]).toMatchObject({
      subject: 'ADT and Lab', body: `Test Alert|ADT and Lab|ch-1, ch-2|CERTIFICATE_EXPIRY|${notice.summary}|${notice.text}|2024-03-02T00:00:00.000Z`,
    });
  });

  it('logs it for a LOG action', () => {
    const deps = makeDeps();
    dispatchCertificateNotice(makeAlert({ actions: [{ id: 'a1', actionType: 'LOG', recipients: [], properties: null }] }), notice, deps);

    expect(deps.deliver).not.toHaveBeenCalled();
    expect(deps.logger.warn).toHaveBeenCalledWith({ alertId: 'alert-001', alertName: 'Test Alert', certificateId: 'cert-1' }, `Alert "Test Alert": ${notice.text}`);
  });
});
