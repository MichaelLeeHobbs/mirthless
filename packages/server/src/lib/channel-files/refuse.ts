import { ServiceError } from '../service-error.js';

interface Refusal {
  readonly code?: 'INVALID_INPUT' | 'CONFLICT' | 'FORBIDDEN';
  /** Never logged: what JSON.parse says quotes the file. */
  readonly cause?: unknown;
}

/** For an import of files that must write nothing. */
export function refuse(reason: string, { code = 'INVALID_INPUT', cause }: Refusal = {}): ServiceError {
  return new ServiceError(code, `Nothing was imported: ${reason}`, undefined, cause === undefined ? undefined : { cause });
}
