// See docs/design/11-datasources.md.

import { z } from 'zod/v4';
import { idSchema } from './id.schema.js';
import { defaultDatabasePort, type DatabaseVendor } from './database-connector.schema.js';

export const DB_DRIVER = {
  POSTGRES: 'postgres',
  /** Also MariaDB. */
  MYSQL: 'mysql',
  SQLSERVER: 'sqlserver',
} as const;
export type DbDriver = (typeof DB_DRIVER)[keyof typeof DB_DRIVER];

/** What a database connector calls the same database. */
export const DRIVER_VENDOR: Readonly<Record<DbDriver, DatabaseVendor>> = {
  [DB_DRIVER.POSTGRES]: 'postgresql',
  [DB_DRIVER.MYSQL]: 'mysql',
  [DB_DRIVER.SQLSERVER]: 'sqlserver',
};

const driverSchema = z.enum(DB_DRIVER);

const withDefaultPort = <T extends { readonly driver: DbDriver; readonly port?: number | undefined }>(input: T): T & { readonly port: number } =>
  ({ ...input, port: input.port ?? defaultDatabasePort(DRIVER_VENDOR[input.driver]) });

const portSchema = z.number().int().min(1).max(65_535);
const maxConnectionsSchema = z.number().int().min(1).max(50);
const statementTimeoutSchema = z.number().int().min(100).max(600_000);
const maxRowsSchema = z.number().int().min(1).max(1_000_000);
/** Anything else is refused here, because this setting is shown to whoever may read data sources, and a private key must not be. */
const serverPublicKeySchema = z.string().max(16_384).regex(
  /^\s*(?:-----BEGIN (?:RSA )?PUBLIC KEY-----[^-]+-----END (?:RSA )?PUBLIC KEY-----\s*)?$/,
  'Must be a public key in PEM form (-----BEGIN PUBLIC KEY-----)',
);

export const createDataSourceSchema = z.object({
  name: z.string().min(1).max(255),
  description: z.string().default(''),
  driver: driverSchema.default(DB_DRIVER.POSTGRES),
  /** For SQL Server also `server\INSTANCE`, whose port the server is asked for. */
  host: z.string().min(1).max(255),
  port: portSchema.optional(),
  database: z.string().min(1).max(255),
  user: z.string().min(1).max(255),
  /** Stored encrypted at rest. */
  password: z.string(),
  /** Enforced by the database, whatever its role may do: a read-only transaction (on MySQL for a query only) or, on SQL Server, a cursor. */
  readOnly: z.boolean().default(true),
  /** Connect with TLS and verify the server certificate. */
  tls: z.boolean().default(false),
  /** MySQL without TLS: the key the password is encrypted with, when the server has not cached the login. */
  serverPublicKey: serverPublicKeySchema.default(''),
  maxConnections: maxConnectionsSchema.default(5),
  statementTimeoutMs: statementTimeoutSchema.default(30_000),
  maxRows: maxRowsSchema.default(10_000),
}).transform(withDefaultPort);

export type CreateDataSourceInput = z.infer<typeof createDataSourceSchema>;

export const updateDataSourceSchema = z.object({
  name: z.string().min(1).max(255).optional(),
  description: z.string().optional(),
  driver: driverSchema.optional(),
  host: z.string().min(1).max(255).optional(),
  port: portSchema.optional(),
  database: z.string().min(1).max(255).optional(),
  user: z.string().min(1).max(255).optional(),
  /** Omit to leave the stored password unchanged. Required when `changedLoginFields` names a field. */
  password: z.string().optional(),
  readOnly: z.boolean().optional(),
  tls: z.boolean().optional(),
  serverPublicKey: serverPublicKeySchema.optional(),
  maxConnections: maxConnectionsSchema.optional(),
  statementTimeoutMs: statementTimeoutSchema.optional(),
  maxRows: maxRowsSchema.optional(),
});

export type UpdateDataSourceInput = z.infer<typeof updateDataSourceSchema>;

type DataSourceSettings = Required<Omit<UpdateDataSourceInput, 'password'>>;

/** Whether a setting decides where the password is sent, over what protection or as whom. */
const DECIDES_LOGIN: Readonly<Record<keyof DataSourceSettings, boolean>> = {
  name: false,
  description: false,
  driver: true,
  host: true,
  port: true,
  database: true,
  user: true,
  readOnly: false,
  tls: true,
  serverPublicKey: true,
  maxConnections: false,
  statementTimeoutMs: false,
  maxRows: false,
};

/** The settings a change gives another value, for which the stored password must not be kept (D-409). */
export function changedLoginFields(stored: Readonly<DataSourceSettings>, change: Readonly<Omit<UpdateDataSourceInput, 'password'>>): string[] {
  return Object.entries(DECIDES_LOGIN)
    .filter(([, decides]) => decides)
    .map(([field]) => field as keyof DataSourceSettings)
    .filter((field) => change[field] !== undefined && change[field] !== stored[field]);
}

export const dbQueryInputSchema = z.object({
  sql: z.string().min(1),
  params: z.array(z.unknown()).default([]),
});

export type DbQueryInput = z.infer<typeof dbQueryInputSchema>;

export const testDataSourceSchema = z.object({
  driver: driverSchema.default(DB_DRIVER.POSTGRES),
  host: z.string().min(1).max(255),
  port: portSchema.optional(),
  database: z.string().min(1).max(255),
  user: z.string().min(1).max(255),
  password: z.string(),
  tls: z.boolean().default(false),
  serverPublicKey: serverPublicKeySchema.default(''),
}).transform(withDefaultPort);

export type TestDataSourceInput = z.infer<typeof testDataSourceSchema>;

export const dataSourceUuidParamSchema = z.object({
  id: idSchema,
});
