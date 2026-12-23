import { afterEach, describe, expect, it, vi } from 'vitest';
import { DESTINATION_CONNECTOR_TYPES } from '@galvanigraph/core-models';
import { sendSignal } from '../send-backstop.js';

afterEach(() => { vi.restoreAllMocks(); });

const limits = (connectorType: string): number[] => {
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  sendSignal(connectorType, new AbortController().signal);
  const asked = timeout.mock.calls.map(([ms]) => ms);
  timeout.mockRestore();
  return asked;
};

describe('the end of a send', () => {
  const own = ['TCP_MLLP', 'HTTP', 'FHIR', 'DICOM'];

  it.each(own)('is left to the timeout of a %s destination, however long that is', (connectorType) => {
    expect(limits(connectorType)).toEqual([]);
  });

  it.each(DESTINATION_CONNECTOR_TYPES.filter((type) => !own.includes(type)))('comes after 5 minutes for a %s destination, which has no such setting', (connectorType) => {
    expect(limits(connectorType)).toEqual([300_000]);
  });

  it.each(['HTTP', 'FILE'])('comes with a halt for a %s destination', (connectorType) => {
    const halt = new AbortController();
    const signal = sendSignal(connectorType, halt.signal);
    expect(signal.aborted).toBe(false);
    halt.abort();
    expect(signal.aborted).toBe(true);
  });
});
