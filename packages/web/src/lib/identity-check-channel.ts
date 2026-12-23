import { IDENTITY_CHECK_OUTCOME, type IdentityCheckOutcome } from '@galvanigraph/core-models';

/**
 * How the window at the sign-in provider tells the page that waits what came of
 * the check. The two cannot reach each other otherwise: a provider's page may cut
 * the tie between a window and the one that opened it.
 */
const NAME = 'galvanigraph_identity_check';

const OUTCOMES: readonly unknown[] = Object.values(IDENTITY_CHECK_OUTCOME);

export function readOutcome(value: unknown): IdentityCheckOutcome {
  return OUTCOMES.includes(value) ? (value as IdentityCheckOutcome) : IDENTITY_CHECK_OUTCOME.FAILED;
}

export function tellOutcome(outcome: IdentityCheckOutcome): void {
  const channel = new BroadcastChannel(NAME);
  channel.postMessage(outcome);
  channel.close();
}

/** Returns what stops it. */
export function onOutcome(hear: (outcome: IdentityCheckOutcome) => void): () => void {
  const channel = new BroadcastChannel(NAME);
  channel.onmessage = (event: MessageEvent<unknown>) => { hear(readOutcome(event.data)); };
  return () => { channel.close(); };
}
