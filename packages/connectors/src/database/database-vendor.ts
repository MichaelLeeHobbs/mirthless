import type { PlaceholderStyle } from './query-builder.js';

/** The JDBC URL schemes Mirth uses (jdbc:postgresql:, jdbc:mysql:, jdbc:sqlserver:). */
export const DATABASE_VENDOR = {
  POSTGRESQL: 'postgresql',
  MYSQL: 'mysql',
  SQLSERVER: 'sqlserver',
} as const;
export type DatabaseVendor = (typeof DATABASE_VENDOR)[keyof typeof DATABASE_VENDOR];

const PLACEHOLDERS: Readonly<Record<DatabaseVendor, PlaceholderStyle>> = {
  [DATABASE_VENDOR.POSTGRESQL]: 'numbered',
  [DATABASE_VENDOR.MYSQL]: 'question',
  [DATABASE_VENDOR.SQLSERVER]: 'named',
};

export const placeholderStyle = (vendor: DatabaseVendor): PlaceholderStyle => PLACEHOLDERS[vendor];

interface Savepoint {
  readonly set: string;
  /** Null where there is nothing to do. */
  readonly release: string | null;
  readonly undo: string;
}

const STANDARD: Savepoint = { set: 'SAVEPOINT ack_row', release: 'RELEASE SAVEPOINT ack_row', undo: 'ROLLBACK TO SAVEPOINT ack_row' };
export const SAVEPOINT: Readonly<Record<DatabaseVendor, Savepoint>> = {
  [DATABASE_VENDOR.POSTGRESQL]: STANDARD,
  [DATABASE_VENDOR.MYSQL]: STANDARD,
  [DATABASE_VENDOR.SQLSERVER]: { set: 'SET NOCOUNT OFF; SAVE TRANSACTION ack_row', release: null, undo: 'ROLLBACK TRANSACTION ack_row' },
};
