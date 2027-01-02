import { tryCatch, type Result } from 'stderr-lib';
import { eq, asc } from 'drizzle-orm';
import { changedLoginFields, DRIVER_VENDOR, type CreateDataSourceInput, type DbDriver, type TestDataSourceInput, type UpdateDataSourceInput } from '@galvanigraph/core-models';
import { ServiceError } from '../lib/service-error.js';
import { assertDatabaseAllowed, testLookup } from '../lib/test-address.js';
import { uniqueConstraint } from '../lib/pg-error.js';
import { emitSuccessEvent, type AuditContext } from '../lib/event-emitter.js';
import { db } from '../lib/db.js';
import { dataSources } from '../db/schema/index.js';
import { encryptContent, decryptContent, isContentEncryptionConfigured } from '../lib/content-crypto.js';
import { dataSourcePoolManager, type PooledDataSource } from './data-source-pool-manager.js';

function nameTaken(name: string): ServiceError {
  return new ServiceError('ALREADY_EXISTS', `Data source "${name}" already exists`);
}

// Response types never include the password.

export interface DataSourceSummary {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly driver: DbDriver;
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly user: string;
  readonly readOnly: boolean;
  readonly tls: boolean;
  readonly serverPublicKey: string;
  readonly maxConnections: number;
  readonly statementTimeoutMs: number;
  readonly maxRows: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

function toSummary(row: typeof dataSources.$inferSelect): DataSourceSummary {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    driver: row.driver,
    host: row.host,
    port: row.port,
    database: row.database,
    user: row.dbUser,
    readOnly: row.readOnly,
    tls: row.tls,
    serverPublicKey: row.serverPublicKey,
    maxConnections: row.maxConnections,
    statementTimeoutMs: row.statementTimeoutMs,
    maxRows: row.maxRows,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function requirePasswordForNewLogin(stored: DataSourceSummary, input: UpdateDataSourceInput): void {
  if (input.password !== undefined) return;
  const changed = changedLoginFields(stored, input);
  if (changed.length === 0) return;
  throw new ServiceError('INVALID_INPUT', `Enter the password again: ${changed.join(', ')} changed, and the stored password is kept only for the connection it was saved for`);
}

/** With no key configured, refuse rather than store plaintext. */
function encryptPassword(password: string): string {
  if (!isContentEncryptionConfigured()) {
    throw new ServiceError('CONFIG_ERROR', 'CONTENT_ENCRYPTION_KEY must be configured to store data source credentials');
  }
  const enc = encryptContent(password);
  if (!enc.ok) throw new ServiceError('CONFIG_ERROR', `Failed to encrypt data source password: ${enc.error.message}`);
  return enc.value;
}

export class DataSourceService {
  static async list(): Promise<Result<readonly DataSourceSummary[]>> {
    return tryCatch(async () => {
      const rows = await db.select().from(dataSources).orderBy(asc(dataSources.name));
      return rows.map(toSummary);
    });
  }

  static async getById(id: string): Promise<Result<DataSourceSummary>> {
    return tryCatch(async () => {
      const [row] = await db.select().from(dataSources).where(eq(dataSources.id, id));
      if (!row) throw new ServiceError('NOT_FOUND', `Data source ${id} not found`);
      return toSummary(row);
    });
  }

  static async create(input: CreateDataSourceInput, context?: AuditContext): Promise<Result<DataSourceSummary>> {
    return tryCatch(async () => {
      const [existing] = await db.select({ id: dataSources.id }).from(dataSources).where(eq(dataSources.name, input.name));
      if (existing) throw nameTaken(input.name);

      // Encrypt before touching the DB so a missing key fails loud without a row.
      const passwordEncrypted = encryptPassword(input.password);
      const [row] = await db
        .insert(dataSources)
        .values({
          name: input.name,
          description: input.description,
          driver: input.driver,
          host: input.host,
          port: input.port,
          database: input.database,
          dbUser: input.user,
          passwordEncrypted,
          readOnly: input.readOnly,
          tls: input.tls,
          serverPublicKey: input.serverPublicKey,
          maxConnections: input.maxConnections,
          statementTimeoutMs: input.statementTimeoutMs,
          maxRows: input.maxRows,
        })
        .returning()
        // Two requests at once can both pass the check above; the one that loses gets its answer.
        .catch((err: unknown) => { throw uniqueConstraint(err) === dataSources.name.uniqueName ? nameTaken(input.name) : err; });

      emitSuccessEvent('DATASOURCE_UPDATED', context, { action: 'create', dataSourceName: input.name });
      return toSummary(row!);
    });
  }

  static async update(id: string, input: UpdateDataSourceInput, context?: AuditContext): Promise<Result<DataSourceSummary>> {
    return tryCatch(async () => {
      const row = await db.transaction(async (tx) => {
        // Locked, so the password kept is the one of the connection compared here.
        const [existing] = await tx.select().from(dataSources).where(eq(dataSources.id, id)).for('update');
        if (!existing) throw new ServiceError('NOT_FOUND', `Data source ${id} not found`);
        requirePasswordForNewLogin(toSummary(existing), input);

        if (input.name && input.name !== existing.name) {
          const [dup] = await tx.select({ id: dataSources.id }).from(dataSources).where(eq(dataSources.name, input.name));
          if (dup) throw nameTaken(input.name);
        }

        const updates: Record<string, unknown> = { updatedAt: new Date() };
        if (input.name !== undefined) updates['name'] = input.name;
        if (input.description !== undefined) updates['description'] = input.description;
        if (input.driver !== undefined) updates['driver'] = input.driver;
        if (input.host !== undefined) updates['host'] = input.host;
        if (input.port !== undefined) updates['port'] = input.port;
        if (input.database !== undefined) updates['database'] = input.database;
        if (input.user !== undefined) updates['dbUser'] = input.user;
        if (input.password !== undefined) updates['passwordEncrypted'] = encryptPassword(input.password);
        if (input.readOnly !== undefined) updates['readOnly'] = input.readOnly;
        if (input.tls !== undefined) updates['tls'] = input.tls;
        if (input.serverPublicKey !== undefined) updates['serverPublicKey'] = input.serverPublicKey;
        if (input.maxConnections !== undefined) updates['maxConnections'] = input.maxConnections;
        if (input.statementTimeoutMs !== undefined) updates['statementTimeoutMs'] = input.statementTimeoutMs;
        if (input.maxRows !== undefined) updates['maxRows'] = input.maxRows;

        const [updated] = await tx.update(dataSources).set(updates).where(eq(dataSources.id, id)).returning()
          .catch((err: unknown) => { throw input.name && uniqueConstraint(err) === dataSources.name.uniqueName ? nameTaken(input.name) : err; });
        return updated!;
      });
      await dataSourcePoolManager.invalidate(id);
      emitSuccessEvent('DATASOURCE_UPDATED', context, { action: 'update', dataSourceId: id });
      return toSummary(row);
    });
  }

  static async delete(id: string, context?: AuditContext): Promise<Result<void>> {
    return tryCatch(async () => {
      const [existing] = await db.select({ id: dataSources.id }).from(dataSources).where(eq(dataSources.id, id));
      if (!existing) throw new ServiceError('NOT_FOUND', `Data source ${id} not found`);
      await db.delete(dataSources).where(eq(dataSources.id, id));
      await dataSourcePoolManager.invalidate(id);
      emitSuccessEvent('DATASOURCE_UPDATED', context, { action: 'delete', dataSourceId: id });
    });
  }

  static async runQuery(name: string, sql: string, params: readonly unknown[]): Promise<Result<readonly Record<string, unknown>[]>> {
    return tryCatch(async () => {
      const [row] = await db.select().from(dataSources).where(eq(dataSources.name, name));
      if (!row) throw new ServiceError('NOT_FOUND', `Data source "${name}" not found`);
      const pw = decryptContent(row.passwordEncrypted);
      if (!pw.ok) throw new ServiceError('CONFIG_ERROR', `Failed to decrypt data source credentials: ${pw.error.message}`);
      const resolved: PooledDataSource = {
        id: row.id,
        driver: row.driver,
        host: row.host,
        port: row.port,
        database: row.database,
        user: row.dbUser,
        password: pw.value,
        readOnly: row.readOnly,
        tls: row.tls,
        serverPublicKey: row.serverPublicKey,
        maxConnections: row.maxConnections,
        statementTimeoutMs: row.statementTimeoutMs,
        maxRows: row.maxRows,
      };
      return dataSourcePoolManager.runQuery(resolved, sql, params);
    });
  }

  static async testConnection(input: TestDataSourceInput): Promise<Result<void>> {
    const { createPool } = await import('@galvanigraph/connectors');
    return tryCatch(async () => {
      await assertDatabaseAllowed(input.host);
      const pool = createPool(DRIVER_VENDOR[input.driver]);
      const created = await pool.create({
        host: input.host,
        port: input.port,
        database: input.database,
        user: input.user,
        password: input.password,
        tls: input.tls,
        serverPublicKey: input.serverPublicKey,
        maxConnections: 1,
        idleTimeoutMs: 5_000,
        connectionTimeoutMs: 8_000,
        statementTimeoutMs: 8_000,
        lookup: testLookup,
      });
      try {
        if (!created.ok) throw new Error(created.error.message);
      } finally {
        await pool.destroy();
      }
    });
  }
}
