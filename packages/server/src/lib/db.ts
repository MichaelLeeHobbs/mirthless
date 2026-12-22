import { surviveConnectionLoss } from '@galvanigraph/core-util';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { config } from '../config/index.js';
import * as schema from '../db/schema/index.js';
import logger from './logger.js';
import './query-error.js';

/** Verifies the server certificate unless explicitly opted out: the link carries PHI. */
export function buildDbSslConfig(): false | { rejectUnauthorized: boolean; ca?: string } {
  if (!config.DATABASE_SSL) return false;
  return {
    rejectUnauthorized: config.DATABASE_SSL_REJECT_UNAUTHORIZED,
    ...(config.DATABASE_SSL_CA ? { ca: config.DATABASE_SSL_CA } : {}),
  };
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
    ssl: buildDbSslConfig(),
    // JIT goes by the estimated cost, which grows with the number of channel partitions, and compiling
    // took longer than the statement (D-435).
    options: '-c jit=off',
    ...(config.DATABASE_STATEMENT_TIMEOUT_MS > 0 ? { statement_timeout: config.DATABASE_STATEMENT_TIMEOUT_MS } : {}),
  };
}

const pool = new pg.Pool(buildPoolConfig());

surviveConnectionLoss(pool, logger);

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
  try {
    const own = onConnection.get(client) ?? drizzle(client, { schema });
    onConnection.set(client, own);
    return await own.transaction(run, config);
  } finally {
    client.release();
  }
};

export const db = Object.assign(pooled, { transaction });

/** A database transaction, as `db.transaction` passes it to its callback. */
export type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** What a read needs: the pool, or a transaction so several reads see one snapshot. */
export type DbReader = Pick<typeof db, 'select'>;

export default db;
