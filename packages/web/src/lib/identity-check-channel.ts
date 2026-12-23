import { IDENTITY_CHECK_OUTCOME, type IdentityCheckOutcome } from '@galvanigraph/core-models';
import { isPlainObject } from '@galvanigraph/core-util';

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

/** `check`: the id that the server gave it. */
export interface EndedCheck {
  readonly check: string;
  readonly outcome: IdentityCheckOutcome;
}

export function tellOutcome(ended: EndedCheck): void {
  const channel = new BroadcastChannel(NAME);
  channel.postMessage(ended);
  channel.close();
}

/** Every page of the browser hears of every check, so whoever waits looks at the id. Returns what stops it. */
export function onOutcome(hear: (ended: EndedCheck) => void): () => void {
  const channel = new BroadcastChannel(NAME);
  channel.onmessage = ({ data }: MessageEvent<unknown>) => {
    if (isPlainObject(data) && typeof data['check'] === 'string') hear({ check: data['check'], outcome: readOutcome(data['outcome']) });
  };
  return () => { channel.close(); };
}
