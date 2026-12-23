import { describe, expect, it } from 'vitest';
import { responseDestinationProblem, storedResponseDestination } from '../response-destination.js';

const lab = { id: 'd1', name: 'Lab', enabled: true, queueMode: 'NEVER' };

describe('CHAN-EDIT-10: a problem with the destination a channel answers from', () => {
  it.each([
    ['none chosen', '', [lab], 'error'],
    ['a missing one', 'Gone', [lab], 'error'],
    ['a disabled one', 'Lab', [{ ...lab, enabled: false }], 'warning'],
    ['one that always queues', 'Lab', [{ ...lab, queueMode: 'ALWAYS' }], 'warning'],
    ['one of two with the name', 'Lab', [lab, { ...lab, id: 'd2' }], 'warning'],
  ])('%s: an error only when the deploy refuses it', (_what, name, destinations, severity) => {
    expect(responseDestinationProblem(storedResponseDestination(name, destinations), destinations)?.severity).toBe(severity);
  });

  it('is none for one that queues on failure only', () => {
    const destinations = [{ ...lab, queueMode: 'ON_FAILURE' }];
    expect(responseDestinationProblem(storedResponseDestination('Lab', destinations), destinations)).toBeNull();
  });
});
