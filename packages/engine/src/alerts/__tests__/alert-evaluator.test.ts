import { describe, it, expect } from 'vitest';
import type { ErrorEventType } from '@galvanigraph/core-models';
import { evaluateAlerts, type ChannelErrorEvent, type LoadedAlert } from '../alert-evaluator.js';

function makeEvent(overrides?: Partial<ChannelErrorEvent>): ChannelErrorEvent {
  return {
    channelId: 'ch-001',
    errorTypes: ['SOURCE_CONNECTOR'],
    errorMessage: 'Connection refused',
    timestamp: Date.now(),
    ...overrides,
  };
}

function makeAlert(overrides?: Partial<LoadedAlert>): LoadedAlert {
  return {
    id: 'alert-001',
    name: 'Test Alert',
    enabled: true,
    trigger: {
      type: 'CHANNEL_ERROR',
      errorTypes: ['ANY'],
      regex: null,
    },
    channelIds: [],
    actions: [{ id: 'a1', actionType: 'EMAIL', recipients: ['test@test.com'], properties: null }],
    subjectTemplate: null,
    bodyTemplate: null,
    reAlertIntervalMs: null,
    maxAlerts: null,
    ...overrides,
  };
}

describe('evaluateAlerts', () => {
  it('matches alert with ANY error type', () => {
    const event = makeEvent({ errorTypes: ['SOURCE_CONNECTOR'] });
    const alerts = [makeAlert()];

    const matched = evaluateAlerts(event, alerts);
    expect(matched).toHaveLength(1);
  });

  it('matches alert with specific error type', () => {
    const event = makeEvent({ errorTypes: ['SOURCE_CONNECTOR'] });
    const alerts = [makeAlert({
      trigger: { type: 'CHANNEL_ERROR', errorTypes: ['SOURCE_CONNECTOR'], regex: null },
    })];

    const matched = evaluateAlerts(event, alerts);
    expect(matched).toHaveLength(1);
  });

  it('does not match alert with non-matching error type', () => {
    const event = makeEvent({ errorTypes: ['SOURCE_CONNECTOR'] });
    const alerts = [makeAlert({
      trigger: { type: 'CHANNEL_ERROR', errorTypes: ['DESTINATION_CONNECTOR'], regex: null },
    })];

    const matched = evaluateAlerts(event, alerts);
    expect(matched).toHaveLength(0);
  });

  it('matches when channel is in channelIds scope', () => {
    const event = makeEvent({ channelId: 'ch-abc' });
    const alerts = [makeAlert({ channelIds: ['ch-abc', 'ch-def'] })];

    const matched = evaluateAlerts(event, alerts);
    expect(matched).toHaveLength(1);
  });

  it('does not match when channel is not in channelIds scope', () => {
    const event = makeEvent({ channelId: 'ch-other' });
    const alerts = [makeAlert({ channelIds: ['ch-abc', 'ch-def'] })];

    const matched = evaluateAlerts(event, alerts);
    expect(matched).toHaveLength(0);
  });

  it('matches all channels when channelIds is empty', () => {
    const event = makeEvent({ channelId: 'ch-any' });
    const alerts = [makeAlert({ channelIds: [] })];

    const matched = evaluateAlerts(event, alerts);
    expect(matched).toHaveLength(1);
  });

  it('matches when error message matches regex', () => {
    const event = makeEvent({ errorMessage: 'Connection refused on port 5432' });
    const alerts = [makeAlert({
      trigger: { type: 'CHANNEL_ERROR', errorTypes: ['ANY'], regex: 'Connection refused' },
    })];

    const matched = evaluateAlerts(event, alerts);
    expect(matched).toHaveLength(1);
  });

  it('does not match when error message does not match regex', () => {
    const event = makeEvent({ errorMessage: 'Timeout occurred' });
    const alerts = [makeAlert({
      trigger: { type: 'CHANNEL_ERROR', errorTypes: ['ANY'], regex: 'Connection refused' },
    })];

    const matched = evaluateAlerts(event, alerts);
    expect(matched).toHaveLength(0);
  });

  it('ignores disabled alerts', () => {
    const event = makeEvent();
    const alerts = [makeAlert({ enabled: false })];

    const matched = evaluateAlerts(event, alerts);
    expect(matched).toHaveLength(0);
  });

  it('handles invalid regex gracefully (no match)', () => {
    const event = makeEvent({ errorMessage: 'test' });
    const alerts = [makeAlert({
      trigger: { type: 'CHANNEL_ERROR', errorTypes: ['ANY'], regex: '[invalid' },
    })];

    const matched = evaluateAlerts(event, alerts);
    expect(matched).toHaveLength(0);
  });

  it('matches multiple alerts for the same event', () => {
    const event = makeEvent();
    const alerts = [
      makeAlert({ id: 'a1', name: 'Alert 1' }),
      makeAlert({ id: 'a2', name: 'Alert 2' }),
    ];

    const matched = evaluateAlerts(event, alerts);
    expect(matched).toHaveLength(2);
  });

  it('handles empty alerts array', () => {
    const event = makeEvent();
    const matched = evaluateAlerts(event, []);
    expect(matched).toHaveLength(0);
  });

  it('leaves the alerts on something else than an error to their own checks', () => {
    const event = makeEvent();
    const alerts = [makeAlert({
      trigger: { type: 'NO_MESSAGES', windowMinutes: 1, activeHours: null },
    })];

    const matched = evaluateAlerts(event, alerts);
    expect(matched).toHaveLength(0);
  });

  it('matches with multiple error types in trigger', () => {
    const event = makeEvent({ errorTypes: ['DESTINATION_FILTER'] });
    const alerts = [makeAlert({
      trigger: { type: 'CHANNEL_ERROR', errorTypes: ['SOURCE_CONNECTOR', 'DESTINATION_FILTER'], regex: null },
    })];

    const matched = evaluateAlerts(event, alerts);
    expect(matched).toHaveLength(1);
  });

  it.each<[ChannelErrorEvent['errorTypes'], ErrorEventType, boolean]>([
    [['PREPROCESSOR_SCRIPT'], 'SOURCE_CONNECTOR', true],
    [['SOURCE_FILTER'], 'SOURCE_CONNECTOR', true],
    [['SOURCE_TRANSFORMER'], 'SOURCE_CONNECTOR', true],
    [['POSTPROCESSOR_SCRIPT'], 'SOURCE_CONNECTOR', true],
    [['DESTINATION_FILTER'], 'DESTINATION_CONNECTOR', true],
    [['DESTINATION_TRANSFORMER'], 'DESTINATION_CONNECTOR', true],
    [['SOURCE_FILTER'], 'DESTINATION_CONNECTOR', false],
    [['DESTINATION_FILTER'], 'SOURCE_CONNECTOR', false],
    [['SOURCE_FILTER'], 'SOURCE_TRANSFORMER', false],
    [['SOURCE_CONNECTOR'], 'SOURCE_FILTER', false],
    [['DEPLOY_SCRIPT'], 'SOURCE_CONNECTOR', false],
    [['DEPLOY_SCRIPT'], 'DEPLOY_SCRIPT', true],
    [['DEPLOY_SCRIPT'], 'UNDEPLOY_SCRIPT', false],
    [['DESTINATION_FILTER', 'DESTINATION_CONNECTOR'], 'DESTINATION_FILTER', true],
  ])('a failure in %j is for an alert on %s: %s', (raised, wanted, matches) => {
    const alerts = [makeAlert({ trigger: { type: 'CHANNEL_ERROR', errorTypes: [wanted], regex: null } })];

    expect(evaluateAlerts(makeEvent({ errorTypes: raised }), alerts)).toEqual(matches ? alerts : []);
  });

  it('handles regex with special characters', () => {
    const event = makeEvent({ errorMessage: 'Error: timeout (30s)' });
    const alerts = [makeAlert({
      trigger: { type: 'CHANNEL_ERROR', errorTypes: ['ANY'], regex: 'timeout \\(\\d+s\\)' },
    })];

    const matched = evaluateAlerts(event, alerts);
    expect(matched).toHaveLength(1);
  });
});
