import { DATABASE_VENDOR, type DatabaseVendor } from './database-vendor.js';

/** The data does not fit the statement, or a constraint, the schema or a trigger refuses it. */
const POSTGRES_CLASSES: readonly string[] = ['21', '22', '23', '42', '44', 'P0'];
/** Also given to a login that may not connect to the database. */
const POSTGRES_NO_PERMISSION = '42501';

const MYSQL_CLASSES: readonly string[] = ['21', '22', '23', '45'];
/** 42S02 a missing table, 42S22 a missing column. Plain 42000 also stands for a missing database and too many connections. */
const MYSQL_SCHEMA = '42S';
/**
 * ER_PARSE_ERROR, WARN_DATA_TRUNCATED, ER_NO_DEFAULT_FOR_FIELD, ER_TRUNCATED_WRONG_VALUE_FOR_FIELD and
 * ER_CHECK_CONSTRAINT_VIOLATED, whose SQLSTATE says too little.
 */
const MYSQL_ERRNOS: readonly unknown[] = [1064, 1265, 1364, 1366, 3819];

/**
 * The data does not fit (a conversion, a length, a range, a division by zero), a constraint or a trigger refuses it, or
 * the statement or the schema is wrong. Not 229, a missing right, for the reason given above, nor a deadlock, a time
 * limit, a full disk or a database that is read-only or offline: they say nothing of the message.
 */
const SQLSERVER_ERRORS: readonly unknown[] = [
  220, 232, 241, 242, 244, 245, 248, 257, 295, 517, 2628, 8114, 8115, 8134, 8152, 8169, 9420,
  334, 512, 515, 544, 547, 2601, 2627, 3609, 3616,
  102, 105, 109, 110, 120, 137, 156, 170, 201, 206, 207, 208, 213, 214, 2812, 4104, 4121, 8101, 8144, 8145, 8178,
];
/** An error that a procedure or a trigger raises itself. */
const SQLSERVER_OWN = 50_000;

function textOf(err: Error, key: string): string {
  const value: unknown = Object.getOwnPropertyDescriptor(err, key)?.value;
  return typeof value === 'string' && value.length === 5 ? value : '';
}

/** Whether the server answered that it does not run this statement, and not that it is busy, closing or refuses the login. */
export function isRefusedStatement(err: unknown, vendor: DatabaseVendor): err is Error {
  if (!(err instanceof Error)) return false;
  if (vendor === DATABASE_VENDOR.SQLSERVER) return 'number' in err && (SQLSERVER_ERRORS.includes(err.number) || Number(err.number) >= SQLSERVER_OWN);
  if (vendor === DATABASE_VENDOR.MYSQL) {
    const state = textOf(err, 'sqlState');
    return MYSQL_CLASSES.includes(state.slice(0, 2)) || state.startsWith(MYSQL_SCHEMA) || ('errno' in err && MYSQL_ERRNOS.includes(err.errno));
  }
  const state = textOf(err, 'code');
  return state !== POSTGRES_NO_PERMISSION && POSTGRES_CLASSES.includes(state.slice(0, 2));
}
