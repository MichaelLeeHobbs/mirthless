import { errorInfo } from '@galvanigraph/core-util';
import { mapErrorToStatus } from './controller-helpers.js';
import logger from './logger.js';

/**
 * Logs why one entry of an import or a restore was not written, unless the server refused it. The answer
 * is a success that lists it, so no other line of the log has the error, or the statement that failed.
 */
export function logEntryFailure(what: string, err: unknown): void {
  if (mapErrorToStatus(err) === 500) logger.error({ ...errorInfo(err), what }, 'Part of an import or a restore was not written');
}

/** The entry's line in the `errors` of a restore. */
export function restoreFailure(what: string, err: unknown): string {
  logEntryFailure(what, err);
  return `${what}: ${err instanceof Error ? err.message : String(err)}`;
}
