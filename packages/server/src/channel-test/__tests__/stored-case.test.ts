import { describe, expect, it } from 'vitest';
import type { ChannelTestResult, TestedDestination } from '@galvanigraph/core-models';
import type { ConnectorDetail, MessageDetail } from '../../services/message-query.service.js';
import { isAsStored, mapsOf, storedCase } from '../stored-case.js';

const connector = (metaDataId: number, status: string, content: ConnectorDetail['content']): ConnectorDetail => ({ metaDataId, connectorName: null, status, sendAttempts: 1, content });
const SOURCE = connector(0, 'TRANSFORMED', { raw: 'hello', sourceMap: '{"file":"a.hl7","channelHops":["x"]}' });

function message(destinations: readonly ConnectorDetail[], over: Partial<MessageDetail> = {}, source = SOURCE): MessageDetail {
  return {
    messageId: 41, correlationId: 'corr', receivedAt: '2026-12-01T10:00:00.000Z', processed: true, processedAt: null, serverId: null,
    connectors: [source, ...destinations], ...over,
  };
}

const MAPS = mapsOf({ configuration: null, global: null });
const answersOf = (...destinations: ConnectorDetail[]): unknown => {
  const one = storedCase(message(destinations), MAPS);
  return typeof one === 'string' ? one : one.given.answers;
};

describe('A stored message as a case', () => {
  it('is what came in, with what came with it, at the time it was received', () => {
    expect(storedCase(message([]), MAPS)).toEqual({
      given: { input: 'hello', sourceMap: { file: 'a.hl7' }, time: '2026-12-01T10:00:00.000Z', maps: MAPS, answers: [], calls: [] },
      replayOf: { messageId: 41, correlationId: 'corr' },
    });
  });

  it('has what each partner answered then, and a refusal is for good', () => {
    expect(answersOf(
      connector(1, 'SENT', { sent: 'a', response: 'ACK', responseTransformed: 'changed' }),
      connector(2, 'ERROR', { sent: 'a', response: 'no room', error: 'HTTP 500' }),
      connector(3, 'ERROR', { sent: 'a', error: 'timed out' }),
    )).toEqual([
      { metaDataId: 1, status: 'SENT', content: 'ACK', final: false },
      { metaDataId: 2, status: 'ERROR', content: 'no room', error: 'HTTP 500', final: true },
      { metaDataId: 3, status: 'ERROR', content: '', error: 'timed out', final: true },
    ]);
  });

  it('has no answer of a partner that was not asked, or whose answer is not known', () => {
    expect(answersOf(
      connector(1, 'FILTERED', {}),
      connector(2, 'ERROR', { processingError: 'Script error' }),
      connector(3, 'SENT', {}),
      connector(4, 'SENT', { sent: 'a', response: 'caf\uFFFD', responseError: 'not UTF-8' }),
    )).toEqual([]);
  });

  it.each(['RECEIVED', 'PENDING', 'QUEUED'])('cannot be made while a destination is %s', (status) => {
    expect(storedCase(message([connector(1, status, {})]), MAPS)).toBe('NOT_FINISHED');
  });

  it('cannot be made of a message that is being processed, or was not kept whole', () => {
    expect(storedCase(message([], { processed: false }), MAPS)).toBe('NOT_FINISHED');
    for (const content of [{}, { raw: 'hello' }, { raw: 'hello', sourceMap: '{' }]) {
      expect(storedCase(message([], {}, connector(0, 'TRANSFORMED', content)), MAPS)).toBe('NOT_KEPT');
    }
  });

  it('has the values of the live maps as a script reads them', () => {
    expect(mapsOf({
      configuration: [{ category: 'lab', name: 'code', value: '7' }],
      global: [{ key: 'text', value: '7', isJson: false }, { key: 'list', value: '[1]', isJson: true }],
    })).toEqual({ configuration: { 'lab.code': '7' }, global: { text: '7', list: [1] }, globalChannel: {} });
  });
});

const ran = (metaDataId: number, over: Partial<TestedDestination>): TestedDestination => ({ metaDataId, name: 'x', status: 'SENT', content: null, variables: {}, response: null, error: null, ...over });
const result = (...destinations: TestedDestination[]): ChannelTestResult => ({
  outcome: 'PROCESSED', error: null, reply: null, destinations, metadata: {}, calls: [], logs: [], missing: { calls: [], answers: [], configuration: [] }, timeZone: 'UTC', durationMs: 1,
});

describe('A run of a stored message', () => {
  const sent = connector(1, 'SENT', { sent: 'a', response: 'ACK', responseTransformed: 'changed' });

  it('is as stored when each destination got and gave the same', () => {
    const stored = message([sent, connector(2, 'FILTERED', {})]);
    const filtered = ran(2, { status: 'FILTERED' });
    expect(isAsStored(stored, result(ran(1, { content: 'a', response: 'changed' }), filtered, ran(3, { status: 'NOT_ROUTED' })))).toBe(true);
    expect(isAsStored(stored, result(ran(1, { content: 'b', response: 'changed' }), filtered))).toBe(false);
    expect(isAsStored(stored, result(ran(1, { content: 'a', response: 'ACK' }), filtered))).toBe(false);
    expect(isAsStored(stored, result(ran(1, { content: 'a', response: 'changed' })))).toBe(false);
    expect(isAsStored(stored, result(ran(1, { content: 'a', response: 'changed' }), filtered, ran(3, { content: 'a' })))).toBe(false);
  });

  it('is not when the source filtered the message then, and does not now', () => {
    const filtered = message([], {}, connector(0, 'FILTERED', SOURCE.content));
    expect(isAsStored(filtered, result())).toBe(false);
    expect(isAsStored(filtered, { ...result(), outcome: 'FILTERED' })).toBe(true);
  });

  it('is not known to be when what was sent or answered was not kept', () => {
    expect(isAsStored(message([connector(1, 'SENT', {})]), result(ran(1, {})))).toBeNull();
  });
});
