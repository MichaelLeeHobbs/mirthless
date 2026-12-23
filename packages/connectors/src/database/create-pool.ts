import { ConnectionPool, type DatabasePool } from './connection-pool.js';
import { DATABASE_VENDOR, type DatabaseVendor } from './database-vendor.js';
import { MysqlPool } from './mysql-pool.js';
import { SqlServerPool } from './sqlserver-pool.js';

const POOLS: Readonly<Record<DatabaseVendor, () => DatabasePool>> = {
  [DATABASE_VENDOR.POSTGRESQL]: () => new ConnectionPool(),
  [DATABASE_VENDOR.MYSQL]: () => new MysqlPool(),
  [DATABASE_VENDOR.SQLSERVER]: () => new SqlServerPool(),
};

/** Not yet created: the caller calls `create`. */
export const createPool = (vendor: DatabaseVendor): DatabasePool => POOLS[vendor]();
