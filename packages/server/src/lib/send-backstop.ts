import type { DestinationConnectorType } from '@galvanigraph/core-models';

/** Longest a send may take to a destination without a time limit among its settings. */
export const SEND_BACKSTOP_MS = 300_000;

/** These limit each wait of a send by their own timeout setting, which decides however long it is (D-492). */
const LIMITED_BY_THEIR_SETTING: ReadonlySet<string> = new Set<DestinationConnectorType>(['TCP_MLLP', 'HTTP', 'FHIR', 'DICOM']);

/** What ends one send. Made when the send begins: the 5 minutes run from then. */
export function sendSignal(connectorType: string, halt: AbortSignal): AbortSignal {
  return LIMITED_BY_THEIR_SETTING.has(connectorType) ? halt : AbortSignal.any([halt, AbortSignal.timeout(SEND_BACKSTOP_MS)]);
}
