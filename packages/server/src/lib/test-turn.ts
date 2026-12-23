// Tests of scripts and channels run one at a time per server, whoever asks (D-286, D-603): each may use a core
// and some hundred MB, beside channels that run.

import { Turns } from '@galvanigraph/engine';
import { ServiceError } from './service-error.js';

/** Most proxies give up on a request after 60 s, so it must leave time for the test itself. */
export const TEST_TURN_WAIT_MS = 30_000;
export const MAX_WAITING_TESTS = 10;

const BUSY = 'Other test runs are in progress on this server. Try again in a few seconds.';

const turns = new Turns();
let waiting = 0;

/** `run` once those that asked before have ended. `signal` ends the wait, and `run` has to heed it itself. */
export async function inTestTurn<T>(signal: AbortSignal | undefined, run: () => Promise<T>, waitMs = TEST_TURN_WAIT_MS): Promise<T> {
  if (waiting >= MAX_WAITING_TESTS) throw new ServiceError('CONFLICT', BUSY);
  waiting += 1;
  const limit = AbortSignal.timeout(waitMs);
  const given = signal === undefined ? limit : AbortSignal.any([signal, limit]);
  const end = await turns.take({ signal: given });
  waiting -= 1;
  try {
    if (given.aborted) throw new ServiceError('CONFLICT', BUSY);
    return await run();
  } finally {
    end();
  }
}
