import { describe, it, expect } from 'vitest';
import {
  changedLoginFields,
  createDataSourceSchema,
  updateDataSourceSchema,
  dbQueryInputSchema,
  testDataSourceSchema,
} from '../datasource.schema.js';

describe('createDataSourceSchema', () => {
  const base = { name: 'reporting-db', host: 'db.internal', database: 'reports', user: 'ro', password: 'secret' };

  it('accepts a valid data source and applies defaults', () => {
    const result = createDataSourceSchema.safeParse(base);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.driver).toBe('postgres');
    expect(result.data.port).toBe(5432);
    expect(result.data.readOnly).toBe(true);
    expect(result.data.maxConnections).toBe(5);
    expect(result.data.statementTimeoutMs).toBe(30_000);
    expect(result.data.maxRows).toBe(10_000);
    expect(result.data.description).toBe('');
  });

  it('allows opting into read-write', () => {
    const result = createDataSourceSchema.safeParse({ ...base, readOnly: false });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.readOnly).toBe(false);
  });

  it.each([createDataSourceSchema, testDataSourceSchema])('gives a SQL Server or MySQL data source its own port, unless it names one', (schema) => {
    expect(schema.parse({ ...base, driver: 'sqlserver' })).toMatchObject({ driver: 'sqlserver', port: 1433 });
    expect(schema.parse({ ...base, driver: 'mysql' })).toMatchObject({ driver: 'mysql', port: 3306, serverPublicKey: '' });
    expect(schema.parse({ ...base, driver: 'sqlserver', port: 5432 }).port).toBe(5432);
    expect(schema.parse(base)).toMatchObject({ driver: 'postgres', port: 5432 });
  });

  it('rejects a driver there is none for', () => {
    expect(createDataSourceSchema.safeParse({ ...base, driver: 'oracle' }).success).toBe(false);
    expect(updateDataSourceSchema.safeParse({ driver: 'oracle' }).success).toBe(false);
  });

  const publicKey = '-----BEGIN PUBLIC KEY-----\nMIIB+/=\n-----END PUBLIC KEY-----\n';

  it.each([publicKey, publicKey.replaceAll('PUBLIC', 'RSA PUBLIC'), '', ' \n'])('takes %j as the key of the server', (serverPublicKey) => {
    for (const schema of [createDataSourceSchema, testDataSourceSchema]) expect(schema.parse({ ...base, driver: 'mysql', serverPublicKey }).serverPublicKey).toBe(serverPublicKey);
    expect(updateDataSourceSchema.parse({ serverPublicKey })).toEqual({ serverPublicKey });
  });

  it.each([publicKey.replaceAll('PUBLIC', 'PRIVATE'), `${publicKey}${publicKey.replaceAll('PUBLIC', 'PRIVATE')}`, 'junk'])('refuses %j as the key of the server', (serverPublicKey) => {
    for (const schema of [createDataSourceSchema, testDataSourceSchema]) expect(schema.safeParse({ ...base, driver: 'mysql', serverPublicKey }).success).toBe(false);
    expect(updateDataSourceSchema.safeParse({ serverPublicKey }).success).toBe(false);
  });

  it('requires a password on create', () => {
    const { password: _omit, ...noPass } = base;
    const result = createDataSourceSchema.safeParse(noPass);
    expect(result.success).toBe(false);
  });

  it('rejects an out-of-range port', () => {
    expect(createDataSourceSchema.safeParse({ ...base, port: 70_000 }).success).toBe(false);
    expect(createDataSourceSchema.safeParse({ ...base, port: 0 }).success).toBe(false);
  });

  it('rejects an empty name/host/database/user', () => {
    expect(createDataSourceSchema.safeParse({ ...base, name: '' }).success).toBe(false);
    expect(createDataSourceSchema.safeParse({ ...base, host: '' }).success).toBe(false);
    expect(createDataSourceSchema.safeParse({ ...base, database: '' }).success).toBe(false);
    expect(createDataSourceSchema.safeParse({ ...base, user: '' }).success).toBe(false);
  });

  it('rejects maxConnections above the cap', () => {
    expect(createDataSourceSchema.safeParse({ ...base, maxConnections: 51 }).success).toBe(false);
  });
});

describe('updateDataSourceSchema', () => {
  it('accepts a partial update without a password', () => {
    const result = updateDataSourceSchema.safeParse({ description: 'updated', readOnly: false });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.password).toBeUndefined();
  });

  it('accepts a password change', () => {
    expect(updateDataSourceSchema.safeParse({ password: 'rotated' }).success).toBe(true);
  });

  it('rejects an out-of-range statement timeout', () => {
    expect(updateDataSourceSchema.safeParse({ statementTimeoutMs: 50 }).success).toBe(false);
  });
});

describe('dbQueryInputSchema', () => {
  it('accepts sql with params and defaults params to []', () => {
    const result = dbQueryInputSchema.safeParse({ sql: 'SELECT 1' });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.params).toEqual([]);
  });

  it('rejects empty sql', () => {
    expect(dbQueryInputSchema.safeParse({ sql: '' }).success).toBe(false);
  });

  it('carries params through', () => {
    const result = dbQueryInputSchema.safeParse({ sql: 'SELECT $1', params: ['a', 1, true] });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.params).toEqual(['a', 1, true]);
  });
});

describe('SEC-CRD-04: changedLoginFields', () => {
  const stored = {
    name: 'reporting-db', description: '', driver: 'postgres' as const, host: 'db.internal', port: 5432, database: 'reports', user: 'ro',
    readOnly: true, tls: true, serverPublicKey: '', maxConnections: 5, statementTimeoutMs: 30_000, maxRows: 10_000,
  };

  it('names each setting that decides where the password goes, and no other', () => {
    const change = {
      name: 'other', description: 'other', driver: 'sqlserver' as const, host: 'other', port: 1, database: 'other', user: 'other',
      readOnly: false, tls: false, serverPublicKey: 'other', maxConnections: 1, statementTimeoutMs: 1_000, maxRows: 1,
    };

    expect(changedLoginFields(stored, change)).toEqual(['driver', 'host', 'port', 'database', 'user', 'tls', 'serverPublicKey']);
  });

  it('names none for settings left out or given as they are stored', () => {
    expect(changedLoginFields(stored, {})).toEqual([]);
    expect(changedLoginFields(stored, stored)).toEqual([]);
  });
});
