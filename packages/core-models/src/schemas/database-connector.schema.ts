// Defaults live here only (D-274), but `port` has none: the registry uses the
// vendor's own (defaultDatabasePort). `tls` is a switch, not a certificate bag.

import { z } from 'zod/v4';
import {
  connectorPortSchema,
  pollingIntervalSchema,
  trimmedTextSchema,
  withoutKeys,
  sourceCommonProperties,
  destinationCommonProperties,
} from './connector-property-fields.js';

/** MariaDB uses `mysql`. */
export const DATABASE_VENDORS = ['postgresql', 'mysql', 'sqlserver'] as const;
export type DatabaseVendor = (typeof DATABASE_VENDORS)[number];

/** When the source runs its update query: never, after every row, after each row the pipeline recorded, or once after a poll that recorded every row. */
export const DATABASE_UPDATE_MODES = ['NEVER', 'ALWAYS', 'ON_SUCCESS', 'ONCE'] as const;

export const DATABASE_ROW_FORMATS = ['JSON'] as const;

export function defaultDatabasePort(vendor: string | undefined): number {
  if (vendor === 'sqlserver') return 1433;
  return vendor === 'mysql' ? 3306 : 5432;
}

/** A Mirth channel on another database (oracle) keeps its vendor and refuses here, saying which. */
const vendor = z.enum(DATABASE_VENDORS, {
  error: (issue) => `database "${String(issue.input)}" is not supported (PostgreSQL, MySQL and SQL Server are)`,
}).optional();

const connection = {
  vendor,
  /** For SQL Server also `server\INSTANCE`, whose port the server is asked for. */
  host: trimmedTextSchema,
  port: connectorPortSchema.optional(),
  database: trimmedTextSchema,
  /** Empty: PostgreSQL connects as PGUSER or the process's OS user, MySQL with no user name. */
  username: z.string().default(''),
  password: z.string().default(''),
  /** Connect over TLS and verify the server certificate. */
  tls: z.boolean().default(false),
  /** MySQL without TLS: the PEM of the key the password is encrypted with, when the server has not cached the login. */
  serverPublicKey: z.string().default(''),
} as const;

/** The names in `compareColumns`, in their order. */
export function compareColumnNames(text: string): readonly string[] {
  return text.split(',').map((name) => name.trim()).filter((name) => name !== '');
}

/** The source's keys; the docs guard compares them with the connector reference. */
export const databaseSourceObjectSchema = z.strictObject({
  ...connection,
  selectQuery: trimmedTextSchema,
  updateQuery: z.string().default(''),
  updateMode: z.enum(DATABASE_UPDATE_MODES).default('NEVER'),
  /**
   * With commas between them: the row's key, and what changes when someone corrects the row. Empty compares all columns.
   * For ALWAYS and ON_SUCCESS (D-614).
   */
  compareColumns: z.string().default(''),
  /** The receiver refuses to poll more often than every 100 ms. */
  pollingIntervalMs: pollingIntervalSchema(100, 5_000),
  rowFormat: z.enum(DATABASE_ROW_FORMATS).default('JSON'),
  ...sourceCommonProperties,
});

/** The destination's keys; the docs guard compares them with the connector reference. */
export const databaseDestinationObjectSchema = z.strictObject({
  ...connection,
  query: trimmedTextSchema,
  useTransaction: z.boolean().default(false),
  returnGeneratedKeys: z.boolean().default(false),
  ...destinationCommonProperties,
});

/**
 * Keys the Mirth importer wrote from 2026-03-03 until 2026-11-12 and nothing
 * read (#227). Such a channel deployed once its host, database and query were
 * filled in, and the editor cannot remove a key, so they are dropped.
 */
const MIRTH_IMPORT_KEYS: ReadonlySet<string> = new Set(['url', 'driver']);

/**
 * A source also drops the importer's `query` (its SELECT). It is never read as
 * the select query: a reader with only that never deployed, and starting it
 * now would run a SELECT nobody sees, with no update query, re-reading the
 * same rows every poll. It still refuses, naming `selectQuery`.
 */
const MIRTH_IMPORT_SOURCE_KEYS: ReadonlySet<string> = new Set([...MIRTH_IMPORT_KEYS, 'query']);

export const databaseSourcePropertiesSchema = z.preprocess((value) => withoutKeys(value, MIRTH_IMPORT_SOURCE_KEYS), databaseSourceObjectSchema.superRefine((props, ctx) => {
  if (props.updateMode !== 'NEVER' && props.updateQuery.trim() === '') {
    ctx.addIssue({ code: 'custom', path: ['updateQuery'], message: `required when updateMode is ${props.updateMode}` });
  }
  const marksEachRow = props.updateMode === 'ALWAYS' || props.updateMode === 'ON_SUCCESS';
  if (marksEachRow && props.compareColumns.trim() !== '' && new Set(compareColumnNames(props.compareColumns).map((name) => name.toLowerCase())).size < 2) {
    ctx.addIssue({ code: 'custom', path: ['compareColumns'], message: 'must name the key of the row and at least one column that changes when the row is corrected, such as id, version' });
  }
}));
export type DatabaseSourceProperties = z.infer<typeof databaseSourceObjectSchema>;

export const databaseDestinationPropertiesSchema = z.preprocess((value) => withoutKeys(value, MIRTH_IMPORT_KEYS), databaseDestinationObjectSchema);
export type DatabaseDestinationProperties = z.infer<typeof databaseDestinationObjectSchema>;
