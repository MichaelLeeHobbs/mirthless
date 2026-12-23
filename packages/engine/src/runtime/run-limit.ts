import type { Result } from '@galvanigraph/core-util';

/** How often a server stop may interrupt the same message before only a person runs it again (PIPE-REC-04). */
export const MAX_INTERRUPTIONS = 3;

export const INTERRUPTED_TOO_OFTEN = `the server stopped ${String(MAX_INTERRUPTIONS)} times while it was working on this message, so it is not run again by itself. `
  + 'The message may be what stops the server: find that out before you run it again.';

/** Counts the runs of a message that a server stop may interrupt. */
export interface RunCounter {
  /** Just before a run: how many have begun without ending, this one included. */
  count(messageId: number): Promise<Result<number>>;
  /** Unless it finished what it was for, a run that ended by itself is not counted. */
  end(messageId: number, finished: boolean): Promise<void>;
}
