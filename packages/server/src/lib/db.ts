import { MAX_TIMER_DELAY_MS } from '@galvanigraph/core-models';
import { surviveConnectionLoss } from '@galvanigraph/core-util';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { config } from '../config/index.js';
import * as schema from '../db/schema/index.js';
import logger from './logger.js';
import './query-error.js';
import { closeUnanswered } from './unanswered-statement.js';

/** Verifies the server certificate unless explicitly opted out: the link carries PHI. */
export function buildDbSslConfig(): false | { rejectUnauthorized: boolean; ca?: string } {
  if (!config.DATABASE_SSL) return false;
  return {
    rejectUnauthorized: config.DATABASE_SSL_REJECT_UNAUTHORIZED,
    ...(config.DATABASE_SSL_CA ? { ca: config.DATABASE_SSL_CA } : {}),
  };
}

/** Finds a connection whose network path went silent while it is idle or waits for an answer: no error comes, and it would keep its place in the pool (#704). */
export const DB_KEEP_ALIVE = { keepAlive: true, keepAliveInitialDelayMillis: 10_000 } as const;

/** How much longer than Postgres's own limit this side waits, so that a slow statement fails with Postgres's error. */
const NO_ANSWER_MARGIN_MS = 60_000;

/**
 * Postgres keeps the statement timeout, so one on this side ends the wait of a statement that was sent into a
 * silent network, which no keepalive finds (D-477). Null when statements have no limit.
 */
export function answerLimitMs(): number | null {
  const limit = config.DATABASE_STATEMENT_TIMEOUT_MS;
  return limit > 0 ? Math.min(limit + NO_ANSWER_MARGIN_MS, MAX_TIMER_DELAY_MS) : null;
}

/**
 * Without a statement timeout a query stuck behind a lock holds its connection
 * for good, and a pool's worth of those stops the server.
 */
export function buildPoolConfig(): pg.PoolConfig {
  return {
    connectionString: config.DATABASE_URL,
    max: 20,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: config.DATABASE_CONNECT_TIMEOUT_MS,
    ...DB_KEEP_ALIVE,
    ssl: buildDbSslConfig(),
    // JIT goes by the estimated cost, which grows with the number of channel partitions, and compiling
    // took longer than the statement (D-435).
    options: '-c jit=off',
    ...(config.DATABASE_STATEMENT_TIMEOUT_MS > 0 ? { statement_timeout: config.DATABASE_STATEMENT_TIMEOUT_MS } : {}),
  };
}

const pool = new pg.Pool(buildPoolConfig());

surviveConnectionLoss(pool, logger);
const answerLimit = answerLimitMs();
if (answerLimit !== null) closeUnanswered(pool, answerLimit);

export { pool };

const pooled = drizzle(pool, { schema });

/** Kept with the connection: to make one reads the whole schema, 0.1 ms that each stored message would pay several times. */
const onConnection = new WeakMap<pg.PoolClient, NodePgDatabase<typeof schema>>();

/**
 * Drizzle's own does not give the connection back when `begin` fails. One that broke by then would hold its
 * place in the pool for good, and after `max` of them every statement waits for a connection in vain (#699).
 */
const transaction: typeof pooled.transaction = async (run, config) => {
  const client = await pool.connect();
  let begun = false;
  try {
    const own = onConnection.get(client) ?? drizzle(client, { schema });
    onConnection.set(client, own);
    return await own.transaction((tx) => {
      begun = true;
      return run(tx);
    }, config);
  } finally {
    // One that is not known to be out of its transaction is closed: Postgres may be ending it, or what the next
    // user writes would be lost with the open transaction. After a `begin` that failed the status is the one before it.
    client.release(!begun || client.getTransactionStatus() !== 'I');
  }
};

export const db = Object.assign(pooled, { transaction });

/** A database transaction, as `db.transaction` passes it to its callback. */
export type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** What a read needs: the pool, or a transaction so several reads see one snapshot. */
export type DbReader = Pick<typeof db, 'select'>;

export default db;
