import type pg from 'pg';
import logger from './logger.js';

/** A script can hold up the event loop past any limit. The timers run before the answer that came meanwhile is read, so one look is not enough. */
const SECOND_LOOK_MS = 1_000;

/**
 * Closes a connection whose statement got no answer within `limitMs`, so the statement fails, its transaction's
 * rollback fails at once too, and its place in the pool is free (D-477). Not pg's own `query_timeout`: that one
 * takes a late look for no answer, and leaves the connection open, so the rollback waits the limit again.
 * For statements sent one after the other: each starts the limit anew.
 */
export function closeUnanswered(pool: Pick<pg.Pool, 'on'>, limitMs: number): void {
  pool.on('connect', (client) => {
    let timer: NodeJS.Timeout | undefined;
    const close = (): void => {
      logger.warn({ limitMs }, 'The database did not answer a statement in time; its connection is closed, and whether the statement was carried out is not known');
      void client.end();
    };
    const answered = (): void => { clearTimeout(timer); };
    client.on('drain', answered);
    client.on('end', answered);
    // Assertion: the overloads of `query` are passed through as they come.
    const query = client.query.bind(client) as (...args: unknown[]) => unknown;
    client.query = ((...args: unknown[]) => {
      answered();
      timer = setTimeout(() => { timer = setTimeout(close, SECOND_LOOK_MS); }, limitMs);
      return query(...args);
    }) as typeof client.query;
  });
}
