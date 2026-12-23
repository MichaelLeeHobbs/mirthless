// What a test may take of the server, of a script (D-286) or of a channel (D-603).

/** Loading the engine comes before the script's or the channel's own time (#188). */
export const TEST_RUN_START_LIMIT_MS = 30_000;
/** For a script, or its channel's own limit when that is shorter. */
export const TEST_RUN_TIMEOUT_MS = 5_000;
/** Typed arrays are outside a heap limit, so growth is capped separately. */
export const TEST_RUN_MEMORY_GROWTH_MB = 256;
