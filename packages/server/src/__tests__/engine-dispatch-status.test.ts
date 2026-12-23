import { describe, it, expect } from 'vitest';
import { reportedState, toDispatchStatus, toHandOffOutcome, toResponseSource, toSourceOutcome } from '../lib/message-outcome.js';

const AFTER_SOURCE = ['AUTO_BEFORE', 'AUTO_AFTER_TRANSFORMER'] as const;
const AFTER_DESTINATIONS = ['AUTO_AFTER_DESTINATIONS', 'POSTPROCESSOR', 'DESTINATION', 'NONE', 'SOMETHING_NEW'] as const;
const ALL_MODES = [...AFTER_SOURCE, ...AFTER_DESTINATIONS];

describe('toDispatchStatus', () => {
  it.each(ALL_MODES)('reports a delivered message as PROCESSED under %s', (mode) => {
    expect(toDispatchStatus({ status: 'SENT' }, mode)).toBe('PROCESSED');
  });

  it.each(ALL_MODES)('reports a filtered message as FILTERED under %s', (mode) => {
    expect(toDispatchStatus({ status: 'FILTERED' }, mode)).toBe('FILTERED');
  });

  it.each(ALL_MODES.filter((m) => m !== 'AUTO_BEFORE'))('reports an error before routing under %s', (mode) => {
    expect(toDispatchStatus({ status: 'ERROR', errorStage: 'SOURCE' }, mode)).toBe('ERROR');
  });

  it('reports any recorded message as PROCESSED under AUTO_BEFORE, which answers before processing', () => {
    expect(toDispatchStatus({ status: 'ERROR', errorStage: 'SOURCE' }, 'AUTO_BEFORE')).toBe('PROCESSED');
    expect(toDispatchStatus({ status: 'ERROR' }, 'AUTO_BEFORE')).toBe('PROCESSED');
  });

  it.each(AFTER_DESTINATIONS)('reports a destination failure as ERROR under %s', (mode) => {
    expect(toDispatchStatus({ status: 'ERROR', errorStage: 'DESTINATION' }, mode)).toBe('ERROR');
  });

  it.each(AFTER_SOURCE)('reports a destination failure as PROCESSED under %s, so the sender does not resend', (mode) => {
    expect(toDispatchStatus({ status: 'ERROR', errorStage: 'DESTINATION' }, mode)).toBe('PROCESSED');
  });

  it.each(ALL_MODES.filter((m) => m !== 'AUTO_BEFORE'))('treats an error with no stage as an error under %s', (mode) => {
    expect(toDispatchStatus({ status: 'ERROR' }, mode)).toBe('ERROR');
  });
});

// What a source that removes its input (a DICOM file) needs besides the status (#243, #320 review).
describe('toSourceOutcome', () => {
  it.each(AFTER_SOURCE)('flags a destination failure the sender is told is a success under %s', (mode) => {
    expect(toSourceOutcome({ messageId: 7, status: 'ERROR', errorStage: 'DESTINATION' }, mode))
      .toEqual({ messageId: 7, status: 'PROCESSED', destinationFailed: true });
  });

  it.each(AFTER_DESTINATIONS)('does not flag it under %s, where the status already says ERROR', (mode) => {
    expect(toSourceOutcome({ messageId: 7, status: 'ERROR', errorStage: 'DESTINATION' }, mode))
      .toEqual({ messageId: 7, status: 'ERROR' });
  });

  it('passes on a queued destination still waiting, and the response', () => {
    expect(toSourceOutcome({ messageId: 7, status: 'SENT', queued: true, response: 'ACK' }, 'AUTO_AFTER_DESTINATIONS'))
      .toEqual({ messageId: 7, status: 'PROCESSED', response: 'ACK', queued: true });
  });

  it('says that the response could not be read as a partner sent it (#722)', () => {
    expect(toSourceOutcome({ messageId: 7, status: 'SENT', response: 'P�', charsetError: 'not valid UTF-8' }, 'AUTO_AFTER_DESTINATIONS'))
      .toEqual({ messageId: 7, status: 'PROCESSED', response: 'P�', charsetError: 'not valid UTF-8' });
  });

  it('adds nothing for a delivered or filtered message', () => {
    expect(toSourceOutcome({ messageId: 7, status: 'SENT' }, 'AUTO_BEFORE')).toEqual({ messageId: 7, status: 'PROCESSED' });
    expect(toSourceOutcome({ messageId: 7, status: 'FILTERED' }, 'AUTO_BEFORE')).toEqual({ messageId: 7, status: 'FILTERED' });
  });

  it('gives the source the variables it asked for (#725)', () => {
    expect(toSourceOutcome({ messageId: 7, status: 'FILTERED', variables: { note: null } }, 'AUTO_AFTER_DESTINATIONS'))
      .toEqual({ messageId: 7, status: 'FILTERED', variables: { note: null } });
  });
});

describe('toHandOffOutcome', () => {
  it.each(['SOURCE', 'DESTINATION'] as const)('tells of no failure under NONE (%s)', (errorStage) => {
    expect(toHandOffOutcome({ messageId: 7, status: 'ERROR', errorStage }, 'NONE'))
      .toEqual({ messageId: 7, status: 'PROCESSED', destinationFailed: true });
  });

  it.each(ALL_MODES.filter((m) => m !== 'NONE'))('is what the channel\'s own sender is told under %s', (mode) => {
    const processed = { messageId: 7, status: 'ERROR', errorStage: 'DESTINATION', response: 'MSA|AE' } as const;
    expect(toHandOffOutcome(processed, mode)).toEqual(toSourceOutcome(processed, mode));
  });
});

describe('reportedState', () => {
  const failed = { processed: true, status: 'ERROR' };

  it.each(ALL_MODES)('reads the ERROR of a message whose destinations were tried as a send that returned would, under %s', (responseMode) => {
    const { status } = toHandOffOutcome({ messageId: 7, status: 'ERROR', errorStage: 'DESTINATION' }, responseMode);
    expect(reportedState({ ...failed, routed: true, responseMode })).toEqual({ processed: true, status: status === 'ERROR' ? 'ERROR' : 'SENT' });
  });

  it.each(ALL_MODES)('reads the ERROR of a message that reached no destination as one of its source, under %s', (responseMode) => {
    const { status } = toHandOffOutcome({ messageId: 7, status: 'ERROR', errorStage: 'SOURCE' }, responseMode);
    expect(reportedState({ ...failed, routed: false, responseMode })).toEqual({ processed: true, status: status === 'ERROR' ? 'ERROR' : 'SENT' });
  });

  it('keeps an ERROR when the response mode is not known', () => {
    expect(reportedState({ ...failed, routed: true, responseMode: null })).toEqual(failed);
  });

  it.each(['SENT', 'FILTERED', 'TRANSFORMED', null])('leaves %s as it is', (status) => {
    expect(reportedState({ processed: false, status, routed: true, responseMode: 'AUTO_AFTER_DESTINATIONS' })).toEqual({ processed: false, status });
  });

  it.each(['RECEIVED', 'TRANSFORMED', 'SENT', 'FILTERED', 'ERROR', null])('reads %s as delivered for a channel that answers on receipt, whether it has run or not', (status) => {
    expect(reportedState({ processed: false, status, routed: false, responseMode: 'AUTO_BEFORE' })).toEqual({ processed: true, status: 'SENT' });
  });
});

describe('toResponseSource', () => {
  it('takes the response from the postprocessor in POSTPROCESSOR mode', () => {
    expect(toResponseSource('POSTPROCESSOR', null)).toEqual({ kind: 'POSTPROCESSOR' });
  });

  it('takes the response from the named destination in DESTINATION mode', () => {
    expect(toResponseSource('DESTINATION', 'To LIS')).toEqual({ kind: 'DESTINATION', destinationName: 'To LIS' });
  });

  it('takes no response in NONE mode', () => {
    expect(toResponseSource('NONE', 'To LIS')).toEqual({ kind: 'NONE' });
  });

  it.each([['DESTINATION', null], ['AUTO_AFTER_DESTINATIONS', null], ['AUTO_BEFORE', 'To LIS']] as const)(
    'leaves the default (first destination response) for %s with destination %s',
    (mode, name) => {
      expect(toResponseSource(mode, name)).toBeUndefined();
    },
  );
});
