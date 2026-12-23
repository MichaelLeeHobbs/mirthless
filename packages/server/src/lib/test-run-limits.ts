// What a test may take of the server, of a script (D-286) or of a channel (D-603).

/** Loading the engine comes before the script's or the channel's own time (#188). */
export const TEST_RUN_START_LIMIT_MS = 30_000;
/** For a test of a channel: every script of it, each within its own limit. */
export const CASE_LIMIT_MS = 15_000;
/** For a run of saved cases, waits and starts included: most proxies give up on a request after 60 s. */
export const CASES_RUN_LIMIT_MS = 50_000;
/** For a script, or its channel's own limit when that is shorter. */
export const TEST_RUN_TIMEOUT_MS = 5_000;
/** Typed arrays are outside a heap limit, so growth is capped separately. */
export const TEST_RUN_MEMORY_GROWTH_MB = 256;
