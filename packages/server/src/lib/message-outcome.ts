// What becomes of a message, as its source and its sender are told.

import { charsetFlag } from '@galvanigraph/core-util';
import { RESPONSE_MODE } from '@galvanigraph/core-models';
import { DISPATCH_STATUS, type DispatchStatus } from '@galvanigraph/connectors';
import type { ResponseSource } from '@galvanigraph/engine';
import type { StoredSourceState } from '../services/message.service.js';

/**
 * What the source connector learns about a dispatched message. `status` lets a
 * source connector build the right response (e.g. an MLLP receiver returns an AA
 * ACK for SENT, AE for ERROR, AA for FILTERED).
 */
export interface SourceDispatchOutcome {
  readonly messageId: number;
  readonly status: DispatchStatus;
  readonly response?: string;
  /** Of `response` (see `DispatchResult.charsetError`). */
  readonly charsetError?: string;
  /** A queued destination has not delivered yet (see `DispatchResult.queued`). */
  readonly queued?: true;
  /** A destination failed although status is PROCESSED (see `DispatchResult.destinationFailed`). */
  readonly destinationFailed?: true;
  /** What the source asked for of the message's maps (see `DispatchResult.variables`). */
  readonly variables?: Readonly<Record<string, unknown>>;
}

const RESPOND_BEFORE_DESTINATIONS: ReadonlySet<string> = new Set(['AUTO_BEFORE', 'AUTO_AFTER_TRANSFORMER']);

/**
 * The channel's response mode decides whether a destination failure counts:
 * - AUTO_BEFORE / AUTO_AFTER_TRANSFORMER: no. The message was accepted and
 *   recorded, so the sender gets a success and does not resend (a resend would
 *   deliver a second copy to the destinations that worked).
 * - every other mode (AUTO_AFTER_DESTINATIONS is the default): yes.
 * An error before routing is reported (nothing was delivered), except under
 * AUTO_BEFORE, whose sender has its answer before the message runs.
 */
export function toDispatchStatus(
  outcome: { readonly status: 'SENT' | 'FILTERED' | 'ERROR'; readonly errorStage?: 'SOURCE' | 'DESTINATION' | undefined },
  responseMode: string,
): DispatchStatus {
  if (outcome.status === 'FILTERED') return DISPATCH_STATUS.FILTERED;
  if (outcome.status !== 'ERROR') return DISPATCH_STATUS.PROCESSED;
  // The failure stays on the message and raises its alert.
  if (responseMode === 'AUTO_BEFORE') return DISPATCH_STATUS.PROCESSED;
  if (outcome.errorStage === 'DESTINATION' && RESPOND_BEFORE_DESTINATIONS.has(responseMode)) {
    return DISPATCH_STATUS.PROCESSED;
  }
  return DISPATCH_STATUS.ERROR;
}

/**
 * A stored message as its sender would have been told of it, for a send that did not hear (D-403).
 * An ERROR counts as a destination's only when a destination is known to have been tried: one of a
 * message that went to none may be of its scripts or of its postprocessor, which nothing stored tells.
 */
export function reportedState(
  { processed, status, routed, responseMode }: StoredSourceState,
): { readonly processed: boolean; readonly status: string | null } {
  // It has been answered since it was stored, whatever becomes of it.
  if (responseMode === RESPONSE_MODE.AUTO_BEFORE) return { processed: true, status: 'SENT' };
  if (status !== 'ERROR') return { processed, status };
  const errorStage = routed ? 'DESTINATION' : 'SOURCE';
  const hidden = toDispatchStatus({ status: 'ERROR', errorStage }, handOffMode(responseMode ?? '')) !== DISPATCH_STATUS.ERROR;
  return { processed, status: hidden ? 'SENT' : status };
}

/** A channel that is set to send no response tells the channel that hands it a message of no failure (D-480). */
function handOffMode(responseMode: string): string {
  return responseMode === RESPONSE_MODE.NONE ? RESPONSE_MODE.AUTO_BEFORE : responseMode;
}

/**
 * What the source connector learns about a processed message: the status
 * the response mode gives it, plus what a source that removes its input
 * needs to keep it (a queued destination still waiting, or a failure the
 * status does not show).
 */
export function toSourceOutcome(
  processed: {
    readonly messageId: number;
    readonly status: 'SENT' | 'FILTERED' | 'ERROR';
    readonly errorStage?: 'SOURCE' | 'DESTINATION' | undefined;
    readonly response?: string | undefined;
    readonly charsetError?: string | undefined;
    readonly queued?: true | undefined;
    readonly variables?: Readonly<Record<string, unknown>> | undefined;
  },
  responseMode: string,
): SourceDispatchOutcome {
  const status = toDispatchStatus(processed, responseMode);
  const hiddenFailure = processed.status === 'ERROR' && status !== DISPATCH_STATUS.ERROR;
  return {
    messageId: processed.messageId,
    status,
    ...(processed.response === undefined ? {} : { response: processed.response }),
    ...charsetFlag(processed),
    ...(processed.queued ? { queued: true as const } : {}),
    ...(hiddenFailure ? { destinationFailed: true as const } : {}),
    ...(processed.variables === undefined ? {} : { variables: processed.variables }),
  };
}

/** `toSourceOutcome` for a message that another channel handed on. */
export function toHandOffOutcome(processed: Parameters<typeof toSourceOutcome>[0], responseMode: string): SourceDispatchOutcome {
  return toSourceOutcome(processed, handOffMode(responseMode));
}

export function toResponseSource(responseMode: string, responseConnectorName: string | null): ResponseSource | undefined {
  if (responseMode === RESPONSE_MODE.NONE) return { kind: 'NONE' };
  if (responseMode === 'POSTPROCESSOR') return { kind: 'POSTPROCESSOR' };
  if (responseMode === 'DESTINATION' && responseConnectorName) {
    return { kind: 'DESTINATION', destinationName: responseConnectorName };
  }
  return undefined;
}
