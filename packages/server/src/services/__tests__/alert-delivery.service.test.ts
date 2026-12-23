import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AlertAction, AlertDelivery } from '@galvanigraph/engine';

const set = vi.hoisted(() => vi.fn());
vi.mock('../../lib/db.js', () => {
  const done = Promise.resolve([]);
  const db = { delete: () => ({ where: () => done }), transaction: () => done, update: () => ({ set: (values: unknown) => { set(values); return { where: () => done }; } }) };
  return { db, default: db };
});
const audit = vi.hoisted(() => vi.fn());
vi.mock('../../lib/event-emitter.js', () => ({ emitAuditEvent: audit }));
const logger = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('../../lib/logger.js', () => ({ default: logger }));

const { AlertDeliveryService } = await import('../alert-delivery.service.js');

const EMAIL: AlertAction = { id: 'act-1', actionType: 'EMAIL', recipients: ['oncall@example.org'], properties: null };
const CHANNEL: AlertAction = { id: 'act-2', actionType: 'CHANNEL', recipients: [], properties: { channelId: 'ch-target' } };

const WEBHOOK: AlertAction = { id: 'act-3', actionType: 'WEBHOOK', recipients: [], properties: { host: 'hooks.example.org', body: '{"token":"typed into the body"}' }, sealed: 'enc:v1:abc' };

function deliveryOf(action: AlertAction): AlertDelivery {
  const text = 'PID|1||MRN-8675309';
  return {
    id: 'delivery-1', alert: { id: 'alert-1', name: 'Lab feed' }, action, channelId: 'ch-1', cleared: false, subject: 'MRN-8675309 was refused', body: text,
    values: { alertName: 'Lab feed', channelName: 'ADT', channelId: 'ch-1', errorType: 'SOURCE_FILTER', summary: 'Error in the source filter', errorMessage: text, timestamp: undefined },
  };
}

beforeEach(() => { vi.clearAllMocks(); });

describe('AlertDeliveryService', () => {
  const error = new Error('Failed to initialize message: Failed query (57P01)', { cause: Object.assign(new Error('Failed query (57P01)'), { statement: 'insert into "messages"' }) });
  const cause = { errMsg: 'Failed to initialize message: Failed query (57P01)', statement: 'insert into "messages"' };

  it('MON-DLV-07: logs a delivery that failed for good as an error, with its cause and its target and without the alert\'s text (#693)', () => {
    AlertDeliveryService.report({ ...deliveryOf(CHANNEL), attempts: 4, error }, true);

    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ ...cause, alertId: 'alert-1', alertName: 'Lab feed', channelId: 'ch-1', actionType: 'CHANNEL', targetChannelId: 'ch-target', attempts: 4 }),
      'An alert was not delivered',
    );
    expect(logger.warn).not.toHaveBeenCalled();
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain('MRN-8675309');
  });

  it('logs a try that failed as a warning, without the alert\'s text', () => {
    AlertDeliveryService.report({ ...deliveryOf(EMAIL), attempts: 1, error }, false);

    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ ...cause, alertId: 'alert-1', recipients: ['oncall@example.org'], attempts: 1 }),
      'An alert was not delivered yet: it is tried again',
    );
    expect(logger.error).not.toHaveBeenCalled();
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('MRN-8675309');
  });

  it('logs only the host of a webhook that failed', () => {
    AlertDeliveryService.report({ ...deliveryOf(WEBHOOK), cleared: true, attempts: 4, error }, true);

    expect(logger.error).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ actionType: 'WEBHOOK', webhookHost: 'hooks.example.org', cleared: true }), 'An alert was not delivered');
    expect(JSON.stringify(logger.error.mock.calls)).not.toMatch(/MRN-8675309|enc:v1|typed into the body/);
  });

  it('says of a failure that it was only that the alert is over', async () => {
    await AlertDeliveryService.tried({ ...deliveryOf(WEBHOOK), cleared: true, attempts: 1, error: new Error('Answered with 503') });

    expect(set).toHaveBeenCalledExactlyOnceWith({ attempts: 1, lastError: 'The message that the alert is over: Answered with 503' });
  });

  describe('the audit record of an alert email', () => {
    const recorded = (outcome: string): unknown => ({ action: 'ALERT_SENT', outcome, channelId: 'ch-1', attributes: { recipients: ['oncall@example.org'] } });

    it('says that it went out', async () => {
      await AlertDeliveryService.delivered(deliveryOf(EMAIL));

      expect(audit).toHaveBeenCalledExactlyOnceWith(recorded('SUCCESS'));
    });

    it('says that it did not', async () => {
      await AlertDeliveryService.failed({ ...deliveryOf(EMAIL), attempts: 4, error });

      expect(audit).toHaveBeenCalledExactlyOnceWith(recorded('FAILURE'));
    });

    it('names the host of a webhook', async () => {
      await AlertDeliveryService.delivered(deliveryOf(WEBHOOK));

      expect(audit).toHaveBeenCalledExactlyOnceWith({ action: 'ALERT_SENT', outcome: 'SUCCESS', channelId: 'ch-1', attributes: { webhookHost: 'hooks.example.org' } });
    });

    it('is not written for an alert into a channel', async () => {
      await AlertDeliveryService.delivered(deliveryOf(CHANNEL));
      await AlertDeliveryService.failed({ ...deliveryOf(CHANNEL), attempts: 4, error });

      expect(audit).not.toHaveBeenCalled();
    });
  });
});
