import { errorInfo } from './error-info.js';

interface PoolClient {
  on(event: 'error', listener: (err: Error) => void): unknown;
}

/** The part of a `pg.Pool` this needs: the web uses this package too, so it does not depend on `pg`. */
interface ClientPool {
  on(event: 'connect', listener: (client: PoolClient) => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
}

interface WarningLogger {
  warn(fields: Readonly<Record<string, unknown>>, message: string): void;
}

/** Without a listener, pg throws the loss of a connection as an uncaught exception, which ends the process. */
export function surviveConnectionLoss(pool: ClientPool, logger: WarningLogger, where: Readonly<Record<string, unknown>> = {}): void {
  pool.on('connect', (client) => {
    let logged = false;
    // Stays on while the client is checked out, when the pool takes its own listener off.
    client.on('error', (err) => {
      if (!logged) logger.warn({ ...errorInfo(err), ...where }, 'The database ended a connection; the pool opens another when it needs one');
      logged = true;
    });
  });
  // The same error again, for a client that was idle.
  pool.on('error', () => undefined);
}
