/** Codes under which a change may have been made all the same: no answer, one that cannot be read, or an error along the way. */
const MAY_BE_DONE: ReadonlySet<string> = new Set(['NETWORK_ERROR', 'PARSE_ERROR', 'INTERNAL']);

/** The server's answer that it did not do what was asked. */
class RefusedError extends Error {}

/** What to throw for a change that was answered an error, so that `mayBeDone` can tell. */
export function changeError({ code, message }: { readonly code: string; readonly message: string }): Error {
  return MAY_BE_DONE.has(code) ? new Error(message) : new RefusedError(message);
}

/** Whether a change that failed may have been made all the same. A `fetch` that rejected had no answer. */
export function mayBeDone(error: Error): boolean {
  return !(error instanceof RefusedError);
}
