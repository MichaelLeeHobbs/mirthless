import { ServiceError } from '../service-error.js';

/** Before anything is written. `cause`: for the log. */
export function refuse(reason: string, cause?: unknown): ServiceError {
  return new ServiceError('INVALID_INPUT', `Nothing was imported: ${reason}`, undefined, cause === undefined ? undefined : { cause });
}
