/** Any unit test, for one that hangs. None relies on failing sooner, but for those about a time limit, which set their own (D-540). */
export const UNIT_LIMIT_MS = 120_000;

/**
 * One wait on a condition in a unit test. Below the limit above, so that a miss says what waited, and
 * below the 30 s after which a page of the web reads its list again: that must not pass for the read
 * a test waits for.
 */
export const UNIT_WAIT_MS = 20_000;

/** The same for `vi.waitFor` and `vi.waitUntil`, which no config sets a limit for. */
export const UNIT_WAIT = { timeout: UNIT_WAIT_MS } as const;
