import { describe, expect, it } from 'vitest';
import { replyRefusal } from '../reply-refusal.js';

const channel = (responseMode: string, sourceConnectorProperties: Record<string, unknown>, sourceConnectorType = 'HTTP') =>
  ({ responseMode, sourceConnectorType, sourceConnectorProperties: { port: 8080, ...sourceConnectorProperties } });

describe('replyRefusal', () => {
  it.each([
    [{ responseStatusCode: '${status}' }, 'status'],
    [{ responseHeaders: { Location: '/orders/${id}', 'X-Fixed': 'yes' } }, 'id'],
    [{ responseHeadersVariable: 'replyHeaders' }, 'replyHeaders'],
  ])('refuses an answer on receipt that a script would have to make: %o', (properties, name) => {
    expect(replyRefusal(channel('AUTO_BEFORE', properties))).toContain(`its answer needs ${name}`);
  });

  it('lets a channel answer on receipt with what is fixed', () => {
    expect(replyRefusal(channel('AUTO_BEFORE', { responseStatusCode: 202, responseHeaders: { 'X-Fixed': 'yes' }, responseHeadersVariable: ' ' }))).toBeNull();
  });

  it('lets a channel that answers later fill its answer', () => {
    expect(replyRefusal(channel('AUTO_AFTER_TRANSFORMER', { responseStatusCode: '${status}' }))).toBeNull();
  });

  it('leaves another source, and settings that the connector refuses itself, alone', () => {
    expect(replyRefusal(channel('AUTO_BEFORE', { responseStatusCode: '${status}' }, 'TCP_MLLP'))).toBeNull();
    expect(replyRefusal(channel('AUTO_BEFORE', { responseStatusCode: '${status}', port: 0 }))).toBeNull();
  });
});
