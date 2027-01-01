// The happy paths run against Postgres in data-source.itest.ts, which always has
// the encryption key configured, so the missing-key guard is tested here.

import { describe, it, expect, vi, beforeEach } from 'vitest';

const selectWhere = vi.fn().mockResolvedValue([]);

const mockDb = {
  transaction: vi.fn(async (run: (tx: unknown) => Promise<unknown>) => run(mockDb)),
  select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue({ where: selectWhere }) }),
  insert: vi.fn(),
  update: vi.fn(),
  delete: vi.fn(),
};

vi.mock('node:dns/promises', () => ({ lookup: () => Promise.reject(new Error('ENOTFOUND')) }));
vi.mock('../../lib/db.js', () => ({ db: mockDb, default: mockDb }));
vi.mock('drizzle-orm', () => ({
  sql: vi.fn(),
  eq: vi.fn((_c: unknown, v: unknown) => ({ v })),
  asc: vi.fn(() => ({})),
}));
// The real event emitter runs; the event store underneath it is the boundary,
// so the tests see the exact audit record that would be written.
const createEvent = vi.fn().mockResolvedValue({ ok: true, value: undefined });
vi.mock('../event.service.js', () => ({ EventService: { create: createEvent } }));
const runQuery = vi.fn();
vi.mock('../data-source-pool-manager.js', () => ({
  dataSourcePoolManager: { invalidate: vi.fn(), runQuery, shutdown: vi.fn() },
}));
const createPool = vi.fn();
vi.mock('@galvanigraph/connectors', () => ({ createPool }));

const mockIsConfigured = vi.fn();
vi.mock('../../lib/content-crypto.js', () => ({
  isContentEncryptionConfigured: () => mockIsConfigured(),
  encryptContent: (s: string) => ({ ok: true, value: `enc:${s}` }),
  decryptContent: (s: string) => ({ ok: true, value: s.replace(/^enc:/, '') }),
}));

const { DataSourceService } = await import('../data-source.service.js');

const input = {
  name: 'reporting-db', description: '', driver: 'postgres' as const, host: 'db', port: 5432,
  database: 'reports', user: 'ro', password: 'secret', readOnly: true, tls: false, serverPublicKey: '',
  maxConnections: 5, statementTimeoutMs: 30_000, maxRows: 10_000,
};

beforeEach(() => {
  vi.clearAllMocks();
  selectWhere.mockResolvedValue([]);
});

describe('DataSourceService.create — credential encryption guard', () => {
  it('refuses to create when CONTENT_ENCRYPTION_KEY is not configured (fail loud)', async () => {
    mockIsConfigured.mockReturnValue(false);

    const result = await DataSourceService.create(input);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toHaveProperty('code', 'CONFIG_ERROR');
    expect(mockDb.insert).not.toHaveBeenCalled();
  });

  it('returns ALREADY_EXISTS when a data source with the same name already exists', async () => {
    mockIsConfigured.mockReturnValue(true);
    selectWhere.mockResolvedValue([{ id: 'existing-id' }]);

    const result = await DataSourceService.create(input);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toHaveProperty('code', 'ALREADY_EXISTS');
    expect(mockDb.insert).not.toHaveBeenCalled();
  });

  it('encrypts the password before inserting when a key is configured', async () => {
    mockIsConfigured.mockReturnValue(true);
    const returning = vi.fn().mockResolvedValue([{
      id: 'id-1', name: input.name, description: '', driver: 'postgres', host: 'db', port: 5432,
      database: 'reports', dbUser: 'ro', passwordEncrypted: 'enc:secret', readOnly: true,
      maxConnections: 5, statementTimeoutMs: 30_000, maxRows: 10_000, createdAt: new Date(), updatedAt: new Date(),
    }]);
    mockDb.insert.mockReturnValue({ values: vi.fn().mockReturnValue({ returning }) });

    const result = await DataSourceService.create(input);

    expect(result.ok).toBe(true);
    const values = (mockDb.insert.mock.results[0]?.value as { values: ReturnType<typeof vi.fn> }).values;
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ passwordEncrypted: 'enc:secret' }));
    if (!result.ok) return;
    expect((result.value as unknown as Record<string, unknown>)['password']).toBeUndefined();
    expect((result.value as unknown as Record<string, unknown>)['passwordEncrypted']).toBeUndefined();
  });
});

describe('DataSourceService.update — SEC-CRD-04: the stored password stays with its connection', () => {
  const stored = {
    id: 'id-1', name: 'reporting-db', description: '', driver: 'postgres', host: 'db', port: 5432, database: 'reports', dbUser: 'ro',
    passwordEncrypted: 'enc:secret', readOnly: true, tls: true, serverPublicKey: '', maxConnections: 5, statementTimeoutMs: 30_000, maxRows: 10_000,
    createdAt: new Date(), updatedAt: new Date(),
  };
  const set = vi.fn();

  beforeEach(() => {
    mockIsConfigured.mockReturnValue(true);
    selectWhere.mockReturnValue({ for: vi.fn().mockResolvedValue([stored]) });
    set.mockReturnValue({ where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([stored]) }) });
    mockDb.update.mockReturnValue({ set });
  });

  it.each([
    ['driver', { driver: 'sqlserver' as const }],
    ['host', { host: 'other' }],
    ['port', { port: 5433 }],
    ['database', { database: 'other' }],
    ['user', { user: 'other' }],
    ['tls', { tls: false }],
    ['serverPublicKey', { serverPublicKey: 'other' }],
  ])('refuses another %s without a password, and changes nothing', async (field, change) => {
    const result = await DataSourceService.update('id-1', change);

    expect(result).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT', message: expect.stringContaining(`${field} changed`) as unknown } });
    expect(mockDb.update).not.toHaveBeenCalled();
    expect(createEvent).not.toHaveBeenCalled();
  });

  it('takes another connection with a password', async () => {
    const result = await DataSourceService.update('id-1', { driver: 'mysql', host: 'other', serverPublicKey: 'pem', password: 'typed' });

    expect(result.ok).toBe(true);
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ driver: 'mysql', host: 'other', serverPublicKey: 'pem', passwordEncrypted: 'enc:typed' }));
  });

  it('takes an empty password as the password given, for a server that asks for none', async () => {
    const result = await DataSourceService.update('id-1', { host: 'other', password: '' });

    expect(result.ok).toBe(true);
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ passwordEncrypted: 'enc:' }));
  });

  it('keeps the password when the connection is given as it is stored and other settings change', async () => {
    const result = await DataSourceService.update('id-1', { host: 'db', port: 5432, database: 'reports', user: 'ro', tls: true, maxRows: 5 });

    expect(result.ok).toBe(true);
    expect(set).toHaveBeenCalledWith(expect.not.objectContaining({ passwordEncrypted: expect.anything() as unknown }));
  });
});

describe('DataSourceService and the database type', () => {
  it.each([['postgres', 'postgresql'], ['mysql', 'mysql'], ['sqlserver', 'sqlserver']] as const)('tests a connection of type %s with the pool of that database, and closes it', async (driver, vendor) => {
    const pool = { create: vi.fn().mockResolvedValue({ ok: false, error: new Error('login failed') }), destroy: vi.fn() };
    createPool.mockReturnValue(pool);

    const result = await DataSourceService.testConnection({ ...input, driver, serverPublicKey: 'pem' });

    expect(result).toMatchObject({ ok: false, error: { message: 'login failed' } });
    expect(createPool).toHaveBeenCalledWith(vendor);
    expect(pool.create.mock.calls[0]?.[0]).toMatchObject({ host: 'db', port: 5432, database: 'reports', user: 'ro', password: 'secret', serverPublicKey: 'pem' });
    expect(pool.destroy).toHaveBeenCalledTimes(1);
  });

  it('runs a query with the driver and the decrypted password that are stored', async () => {
    selectWhere.mockResolvedValue([{ ...input, id: 'id-1', driver: 'mysql', serverPublicKey: 'pem', dbUser: 'ro', passwordEncrypted: 'enc:secret' }]);
    runQuery.mockResolvedValue([{ a: 1 }]);

    expect(await DataSourceService.runQuery('reporting-db', 'SELECT 1 AS a', ['x'])).toMatchObject({ ok: true, value: [{ a: 1 }] });
    expect(runQuery).toHaveBeenCalledWith(expect.objectContaining({ id: 'id-1', driver: 'mysql', user: 'ro', password: 'secret', serverPublicKey: 'pem' }), 'SELECT 1 AS a', ['x']);
  });
});

describe('DataSourceService audit events', () => {
  it('records a DATASOURCE_UPDATED success event with the caller and attributes on create', async () => {
    mockIsConfigured.mockReturnValue(true);
    const returning = vi.fn().mockResolvedValue([{ id: 'id-1', name: input.name, createdAt: new Date(), updatedAt: new Date() }]);
    mockDb.insert.mockReturnValue({ values: vi.fn().mockReturnValue({ returning }) });

    const result = await DataSourceService.create(input, { userId: 'user-1', ipAddress: '192.0.2.1' });

    expect(result.ok).toBe(true);
    expect(createEvent).toHaveBeenCalledTimes(1);
    expect(createEvent.mock.calls[0]?.[0]).toStrictEqual({
      level: 'INFO', name: 'DATASOURCE_UPDATED', outcome: 'SUCCESS',
      userId: 'user-1', channelId: null, serverId: null, ipAddress: '192.0.2.1',
      attributes: { action: 'create', dataSourceName: 'reporting-db' },
    });
  });

  it('records null user and address when there is no audit context', async () => {
    selectWhere.mockResolvedValue([{ id: 'id-1' }]);
    mockDb.delete.mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) });

    const result = await DataSourceService.delete('id-1');

    expect(result.ok).toBe(true);
    expect(createEvent.mock.calls[0]?.[0]).toStrictEqual({
      level: 'INFO', name: 'DATASOURCE_UPDATED', outcome: 'SUCCESS',
      userId: null, channelId: null, serverId: null, ipAddress: null,
      attributes: { action: 'delete', dataSourceId: 'id-1' },
    });
  });
});
