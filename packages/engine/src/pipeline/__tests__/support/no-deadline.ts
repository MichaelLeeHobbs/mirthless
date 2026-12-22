/** The signal of a message that nothing halts. One with a time in it fails a test on a busy host (#496). */
export function noDeadline(): AbortSignal {
  return new AbortController().signal;
}
