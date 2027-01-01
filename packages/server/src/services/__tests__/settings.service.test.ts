import { describe, it, expect, vi, beforeEach } from 'vitest';

let selectCallIndex = 0;
let selectResponses: (() => unknown)[] = [];

function resetSelectState(): void {
  selectCallIndex = 0;
  selectResponses = [];
}

function pushResponse(value: unknown): void {
  selectResponses.push(() => value);
}

function consumeResponse(): unknown {
  const fn = selectResponses[selectCallIndex];
  selectCallIndex++;
  if (fn) return fn();
  return [];
}

const mockSelectWhere = vi.fn().mockImplementation(() => consumeResponse());

const mockSelectFrom = vi.fn().mockImplementation(() => {
  return {
    then(resolve: (v: unknown) => void, reject?: (e: unknown) => void): Promise<unknown> {
      const value = consumeResponse();
      return Promise.resolve(value).then(resolve, reject);
    },
    where: mockSelectWhere,
  };
});

const mockSelect = vi.fn().mockReturnValue({ from: mockSelectFrom });

const mockOnConflictDoUpdate = vi.fn();
const mockReturning = vi.fn();
const mockInsertValues = vi.fn().mockReturnValue({
  onConflictDoUpdate: mockOnConflictDoUpdate,
});
const mockInsert = vi.fn().mockReturnValue({ values: mockInsertValues });

const mockDeleteWhere = vi.fn().mockResolvedValue(undefined);
const mockDelete = vi.fn().mockReturnValue({ where: mockDeleteWhere });

const mockUpdateSet = vi.fn((_values: unknown) => ({ where: vi.fn().mockResolvedValue(undefined) }));
const mockUpdate = vi.fn(() => ({ set: mockUpdateSet }));

const mockTransaction = vi.fn().mockImplementation((fn: (tx: unknown) => Promise<unknown>) => fn(mockDb));

const mockDb: Record<string, unknown> = {
  select: mockSelect,
  insert: mockInsert,
  update: mockUpdate,
  delete: mockDelete,
  execute: vi.fn(),
  transaction: mockTransaction,
};

vi.mock('../../lib/db.js', () => ({
  db: mockDb,
  default: mockDb,
}));

vi.mock('drizzle-orm', () => ({
  sql: vi.fn(() => 'the next revision'),
  eq: vi.fn((_col: unknown, val: unknown) => ({ type: 'eq', val })),
  inArray: vi.fn((_col: unknown, vals: unknown) => ({ type: 'inArray', vals })),
}));

const recorded = vi.hoisted(() => vi.fn());
vi.mock('../event.service.js', () => ({ EventService: { create: recorded } }));

const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
vi.mock('../../lib/logger.js', () => ({ default: log }));

const { onCaReplaced, SettingsService } = await import('../settings.service.js');
const { SCRIPT_LOG_SETTING, serverScriptLog } = await import('../../lib/script-log.js');

type Tx = Parameters<typeof onCaReplaced>[0];
const NOW = new Date('2026-03-01T12:00:00Z');
const SETTING_ID = 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11';

function makeSettingRow(overrides?: Partial<Record<string, unknown>>): Record<string, unknown> {
  return {
    id: SETTING_ID,
    key: 'general.server_name',
    value: 'Production Server',
    type: 'string',
    description: 'The server display name',
    category: 'general',
    revision: 1,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

beforeEach(() => {
  resetSelectState();
  vi.clearAllMocks();
  recorded.mockResolvedValue({ ok: true, value: undefined, error: null });
  mockOnConflictDoUpdate.mockReturnValue({ returning: mockReturning });
});

describe('SettingsService', () => {
  describe('list', () => {
    it('returns all settings', async () => {
      const settings = [
        makeSettingRow(),
        makeSettingRow({ id: 'b0eebc99-9c0b-4ef8-bb6d-6bb9bd380b22', key: 'features.maintenance_mode', value: 'false', type: 'boolean', category: 'features' }),
      ];
      pushResponse(settings);

      const result = await SettingsService.list();

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value).toHaveLength(2);
      expect(result.value[0]!.key).toBe('general.server_name');
    });

    it('filters by category', async () => {
      pushResponse([makeSettingRow()]);

      const result = await SettingsService.list({ category: 'general' });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value).toHaveLength(1);
      expect(mockSelectWhere).toHaveBeenCalled();
    });

    it('returns empty list', async () => {
      pushResponse([]);

      const result = await SettingsService.list();

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value).toHaveLength(0);
    });

    it('maps null optional fields', async () => {
      pushResponse([makeSettingRow({ value: undefined, description: undefined, category: undefined })]);

      const result = await SettingsService.list();

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value[0]!.value).toBeNull();
      expect(result.value[0]!.description).toBeNull();
      expect(result.value[0]!.category).toBeNull();
    });
  });

  describe('getByKey', () => {
    it('returns setting detail', async () => {
      pushResponse([makeSettingRow()]);

      const result = await SettingsService.getByKey('general.server_name');

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.key).toBe('general.server_name');
      expect(result.value.value).toBe('Production Server');
      expect(result.value.type).toBe('string');
    });

    it('returns NOT_FOUND for missing key', async () => {
      pushResponse([]);

      const result = await SettingsService.getByKey('nonexistent.key');

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toHaveProperty('code', 'NOT_FOUND');
    });

    it('masks a secret setting value on read (finding 5b)', async () => {
      pushResponse([makeSettingRow({ key: 'smtp.auth_pass', type: 'password', value: 'hunter2', category: 'smtp' })]);

      const result = await SettingsService.getByKey('smtp.auth_pass');

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.value).not.toBe('hunter2');
      expect(result.value.value).toBe('__REDACTED__');
    });
  });

  describe('getStoredValues', () => {
    it('returns secrets unmasked, for the server to use, and leaves out a key that is not set', async () => {
      pushResponse([
        makeSettingRow({ key: 'smtp.auth_pass', type: 'password', value: 'hunter2', category: 'smtp' }),
        makeSettingRow({ key: 'smtp.from', value: null }),
      ]);

      const result = await SettingsService.getStoredValues(['smtp.auth_pass', 'smtp.from', 'smtp.host']);

      expect(result).toMatchObject({ ok: true, value: new Map([['smtp.auth_pass', 'hunter2']]) });
    });
  });

  describe('list — secret redaction', () => {
    it('masks secret values but leaves non-secret values intact', async () => {
      pushResponse([
        makeSettingRow({ key: 'smtp.host', value: 'mail.example.com' }),
        makeSettingRow({ key: 'smtp.auth_pass', type: 'password', value: 'hunter2', category: 'smtp' }),
      ]);

      const result = await SettingsService.list();

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const byKey = new Map(result.value.map((s) => [s.key, s.value]));
      expect(byKey.get('smtp.host')).toBe('mail.example.com');
      expect(byKey.get('smtp.auth_pass')).toBe('__REDACTED__');
    });
  });

  describe('upsert', () => {
    it('creates a new setting', async () => {
      const row = makeSettingRow();
      mockReturning.mockResolvedValueOnce([row]);

      const result = await SettingsService.upsert({
        key: 'general.server_name',
        value: 'Production Server',
        type: 'string',
        description: 'The server display name',
        category: 'general',
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.key).toBe('general.server_name');
      expect(mockInsert).toHaveBeenCalled();
      expect(mockOnConflictDoUpdate).toHaveBeenCalled();
    });

    it('updates existing setting via conflict', async () => {
      const row = makeSettingRow({ value: 'Updated Server' });
      mockReturning.mockResolvedValueOnce([row]);

      const result = await SettingsService.upsert({
        key: 'general.server_name',
        value: 'Updated Server',
        type: 'string',
        description: null,
        category: 'general',
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.value).toBe('Updated Server');
    });
  });

  it('refuses a value sent back as a read shows it, and saves none of them', async () => {
    const masked = { key: 'smtp.auth_pass', value: '__REDACTED__' };
    for (const result of [await SettingsService.upsert(masked), await SettingsService.bulkUpsert([{ key: 'smtp.from', value: 'x' }, masked])]) {
      expect(result).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it.each([['9', false], ['3601', false], ['30.5', false], ['soon', false], ['10', true], ['3600', true], ['', true]])('takes "%s" seconds between two checks of the queues: %s', async (value, taken) => {
    mockTransaction.mockClear();
    const saved = await SettingsService.upsert({ key: 'alerts.queue_check_seconds', value });

    expect(saved.error?.code === 'INVALID_INPUT').toBe(!taken);
    expect(mockTransaction).toHaveBeenCalledTimes(taken ? 1 : 0);
  });

  it.each([['our-ca', false], ['-----BEGIN PRIVATE KEY-----', false], ['0b5c1d1e-7c43-4a55-9f0e-1a2b3c4d5e6f', true], ['', true]])('takes "%s" as the CA of the mail server: %s, and does not repeat it (#870)', async (value, taken) => {
    mockTransaction.mockClear();
    const saved = await SettingsService.upsert({ key: 'smtp.ca_cert_id', value });

    if (!taken) expect(saved.error).toMatchObject({ code: 'INVALID_INPUT', message: 'smtp.ca_cert_id must be the id of a stored certificate' });
    expect(mockTransaction).toHaveBeenCalledTimes(taken ? 1 : 0);
  });

  describe('bulkUpsert', () => {
    it('upserts multiple settings in transaction', async () => {
      const row1 = makeSettingRow();
      const row2 = makeSettingRow({ id: 'b0eebc99-9c0b-4ef8-bb6d-6bb9bd380b22', key: 'features.maintenance_mode', value: 'false' });
      mockReturning
        .mockResolvedValueOnce([row1])
        .mockResolvedValueOnce([row2]);

      const result = await SettingsService.bulkUpsert([
        { key: 'general.server_name', value: 'Production Server', type: 'string', description: null, category: 'general' },
        { key: 'features.maintenance_mode', value: 'false', type: 'boolean', description: null, category: 'features' },
      ]);

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value).toHaveLength(2);
      expect(mockTransaction).toHaveBeenCalled();
    });
  });

  describe('a save on the version that was read (#655)', () => {
    const NAME = 'general.server_name';
    const PORT = 'smtp.port';

    it.each([
      ['one setting', () => SettingsService.upsert({ key: NAME, value: 'Mine', revision: 1 })],
      ['several at once', () => SettingsService.bulkUpsert([{ key: PORT, value: '25', revision: 4 }, { key: NAME, value: 'Mine', revision: 1 }])],
    ])('of %s is refused when it is an older one: nothing is written or recorded, and the answer names the setting', async (_what, save) => {
      pushResponse([{ key: NAME, revision: 2 }, { key: PORT, revision: 4 }]);

      expect(await save()).toMatchObject({ ok: false, error: { code: 'CONFLICT', message: 'Setting "general.server_name" has been modified by another user' } });

      expect(mockInsert).not.toHaveBeenCalled();
      expect(recorded).not.toHaveBeenCalled();
    });

    it('names every setting that was changed since, once', async () => {
      pushResponse([{ key: NAME, revision: 2 }, { key: PORT, revision: 5 }]);

      expect(await SettingsService.bulkUpsert([{ key: NAME, value: 'a', revision: 1 }, { key: PORT, value: '25', revision: 4 }, { key: NAME, value: 'b', revision: 1 }]))
        .toMatchObject({ ok: false, error: { message: 'Settings "general.server_name", "smtp.port" have been modified by another user' } });
    });

    it.each([
      ['was deleted since it was read', [], 1, false],
      ['was stored since it was seen missing', [{ key: NAME, revision: 1 }], 0, false],
      ['is still missing', [], 0, true],
      ['is as it was read', [{ key: NAME, revision: 3 }], 3, true],
    ])('of one that %s: taken or not', async (_what, rows, revision, taken) => {
      pushResponse(rows);
      mockReturning.mockResolvedValue([makeSettingRow()]);

      expect((await SettingsService.upsert({ key: NAME, value: 'Mine', revision })).ok).toBe(taken);
      expect(mockInsert).toHaveBeenCalledTimes(taken ? 1 : 0);
    });

    it('is not asked of a client that sends no version', async () => {
      mockReturning.mockResolvedValue([makeSettingRow({ revision: 8 })]);

      expect(await SettingsService.upsert({ key: NAME, value: 'Mine' })).toMatchObject({ ok: true, value: { revision: 8 } });
      expect(mockSelect).not.toHaveBeenCalled();
    });
  });

  describe('a change of the mail server (#655)', () => {
    const CA = '0b5c1d1e-7c43-4a55-9f0e-1a2b3c4d5e6f';
    const stored = (password: string | null): unknown => [{ key: 'smtp.host', value: 'mail.example.test' }, { key: 'smtp.ca_cert_id', value: CA }, { key: 'smtp.auth_pass', value: password }];
    const NEXT = expect.objectContaining({ revision: 'the next revision' });

    it.each([
      ['host', 'smtp.host', 'other.example.test'],
      ['CA', 'smtp.ca_cert_id', ''],
    ])("raises the password's revision with another %s, also when none is stored, and records a password as cleared only when there was one", async (_what, key, value) => {
      mockReturning.mockResolvedValue([makeSettingRow()]);
      for (const [password, record] of [['hunter2', { key, cleared: 'smtp.auth_pass' }], ['', { key }], [null, { key }]] as const) {
        mockUpdateSet.mockClear();
        recorded.mockClear();
        pushResponse(stored(password));

        expect((await SettingsService.upsert({ key, value })).ok).toBe(true);

        expect(mockUpdateSet).toHaveBeenCalledExactlyOnceWith(NEXT);
        expect(recorded).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ attributes: record }));
      }
    });

    it("leaves the password's revision for a save of the same host", async () => {
      pushResponse(stored(''));
      mockReturning.mockResolvedValue([makeSettingRow()]);

      expect((await SettingsService.upsert({ key: 'smtp.host', value: 'mail.example.test' })).ok).toBe(true);
      expect(mockUpdateSet).not.toHaveBeenCalled();
    });

    it("raises the password's revision with another certificate under the id of the CA while none is stored, and for no other certificate", async () => {
      pushResponse(stored(''));
      await onCaReplaced(mockDb as unknown as Tx, CA.toUpperCase());
      expect(mockUpdateSet).toHaveBeenCalledExactlyOnceWith(NEXT);

      pushResponse(stored(''));
      await onCaReplaced(mockDb as unknown as Tx, SETTING_ID);
      expect(mockUpdateSet).toHaveBeenCalledOnce();
    });

    it('is refused for another certificate under the id of the CA while a password is stored', async () => {
      pushResponse(stored('hunter2'));

      await expect(onCaReplaced(mockDb as unknown as Tx, CA)).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(mockUpdateSet).not.toHaveBeenCalled();
    });
  });

  describe('the record of a change (#164)', () => {
    const save = (value: string) => ({ key: SCRIPT_LOG_SETTING, value, type: 'boolean' as const });

    it.each(['true', 'false'])('says which way the logging of scripts was set: %s', async (value) => {
      mockReturning.mockResolvedValue([makeSettingRow({ key: SCRIPT_LOG_SETTING, value, type: 'boolean' })]);
      await SettingsService.upsert(save(value), { userId: 'u1', ipAddress: null });
      expect(recorded).toHaveBeenLastCalledWith(expect.objectContaining({ name: 'SETTINGS_CHANGED', userId: 'u1', attributes: { key: SCRIPT_LOG_SETTING, [SCRIPT_LOG_SETTING]: value } }));

      await SettingsService.bulkUpsert([{ key: 'general.server_name', value: 'x', type: 'string' }, save(value)]);
      expect(recorded).toHaveBeenLastCalledWith(expect.objectContaining({ attributes: { keys: ['general.server_name', SCRIPT_LOG_SETTING], [SCRIPT_LOG_SETTING]: value } }));
    });

    it('says what is stored of a setting that is given twice: the last', async () => {
      mockReturning.mockResolvedValue([makeSettingRow({ key: SCRIPT_LOG_SETTING, value: 'true', type: 'boolean' })]);
      await SettingsService.bulkUpsert([save('false'), save('true')]);
      expect(recorded).toHaveBeenLastCalledWith(expect.objectContaining({ attributes: { keys: [SCRIPT_LOG_SETTING, SCRIPT_LOG_SETTING], [SCRIPT_LOG_SETTING]: 'true' } }));
    });

    it('holds the value of no other setting', async () => {
      mockReturning.mockResolvedValue([makeSettingRow()]);
      await SettingsService.upsert({ key: 'general.server_name', value: 'x', type: 'string' });
      expect(recorded).toHaveBeenLastCalledWith(expect.objectContaining({ attributes: { key: 'general.server_name' } }));
    });
  });

  describe('applied (#164)', () => {
    const stored = (value: string): unknown => [makeSettingRow({ key: SCRIPT_LOG_SETTING, value, type: 'boolean' })];

    function scriptsLog(): boolean {
      log.info.mockClear();
      serverScriptLog({ channelId: 'c', script: 'Deploy' }).line({ level: 'INFO', time: 't', text: 'x' });
      return log.info.mock.calls.length > 0;
    }

    it.each([['true', true], ['false', false], ['TRUE', false]])('puts what is stored into force: %s', async (value, on) => {
      pushResponse(stored(value));
      await SettingsService.applied();
      expect(scriptsLog()).toBe(on);
    });

    it('reads once the read before has ended, so that the last change is the one in force', async () => {
      let answer: (rows: unknown) => void = () => undefined;
      selectResponses.push(() => new Promise((resolve) => { answer = resolve; }));
      pushResponse(stored('false'));

      const both = [SettingsService.applied(), SettingsService.applied()];
      await new Promise((resolve) => { setImmediate(resolve); });
      expect(mockSelectWhere).toHaveBeenCalledOnce();
      answer(stored('true'));
      await Promise.all(both);

      expect(mockSelectWhere).toHaveBeenCalledTimes(2);
      expect(scriptsLog()).toBe(false);
    });

    it('is off when it is not stored, or cannot be read, which is logged', async () => {
      pushResponse(stored('true'));
      await SettingsService.applied();
      pushResponse([]);
      await SettingsService.applied();
      expect(scriptsLog()).toBe(false);

      pushResponse(stored('true'));
      await SettingsService.applied();
      selectResponses.push(() => Promise.reject(new Error('connection terminated')));
      await SettingsService.applied();
      expect(scriptsLog()).toBe(false);
      expect(log.error).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ errMsg: 'connection terminated' }), expect.stringContaining('could not be read'));
    });

    it('is not read for a change of other settings', async () => {
      await SettingsService.applied(['smtp.host']);
      expect(mockSelectWhere).not.toHaveBeenCalled();
    });
  });

  describe('delete', () => {
    it('deletes existing setting', async () => {
      pushResponse([{ id: SETTING_ID }]);

      const result = await SettingsService.delete('general.server_name');

      expect(result.ok).toBe(true);
      expect(mockDelete).toHaveBeenCalled();
    });

    it('returns NOT_FOUND for missing setting', async () => {
      pushResponse([]);

      const result = await SettingsService.delete('nonexistent.key');

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toHaveProperty('code', 'NOT_FOUND');
    });
  });
});
