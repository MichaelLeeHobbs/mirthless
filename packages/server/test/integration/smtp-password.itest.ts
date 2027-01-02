// #358, D-332, D-598: the alert email password is sent only to the server it was typed for.

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { UpsertSettingInput } from '@galvanigraph/core-models';
import { CA_PEM, CERT_FOR_ANOTHER_ADDRESS } from '../../../connectors/src/__fixtures__/named-certs.js';
import { describeIntegration, loadServerModules, WAIT, type ServerModules } from './_setup.js';

const KEYS = ['smtp.host', 'smtp.ca_cert_id', 'smtp.auth_pass', 'smtp.from', 'smtp.port'] as const;

describeIntegration('the stored SMTP password (real Postgres)', () => {
  let mods: ServerModules;
  let Settings: typeof import('../../src/services/settings.service.js').SettingsService;
  let Certificates: typeof import('../../src/services/certificate.service.js').CertificateService;
  const users: string[] = [];
  const madeCas: string[] = [];
  let before: Array<{ key: string; value: string | null; type: string; description: string | null; category: string | null }> = [];

  const setting = (key: string, value: string | null, type: UpsertSettingInput['type'] = 'string'): UpsertSettingInput =>
    ({ key, value, type, description: null, category: 'smtp' });
  const host = (value: string | null): UpsertSettingInput => setting('smtp.host', value);
  const ca = (value: string | null): UpsertSettingInput => setting('smtp.ca_cert_id', value);
  const password = (value: string): UpsertSettingInput => setting('smtp.auth_pass', value, 'password');

  async function storedPassword(): Promise<string | null | undefined> {
    const { rows } = await mods.pool.query<{ value: string | null }>("SELECT value FROM system_settings WHERE key = 'smtp.auth_pass'");
    return rows[0]?.value;
  }

  async function madeCa(): Promise<string> {
    const made = await Certificates.create({ name: `itest-870-${randomUUID().slice(0, 8)}`, description: '', type: 'CA', certificatePem: CA_PEM });
    if (!made.ok) throw made.error;
    madeCas.push(made.value.id);
    return made.value.id;
  }

  async function expectWaiting(n: number): Promise<void> {
    await vi.waitFor(async () => {
      const { rows } = await mods.pool.query<{ n: string }>(
        "SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
      );
      expect(Number(rows[0]!.n)).toBe(n);
    }, WAIT);
  }

  async function putBack(): Promise<void> {
    await mods.pool.query('DELETE FROM system_settings WHERE key = ANY($1)', [KEYS]);
    for (const s of before) {
      await mods.pool.query('INSERT INTO system_settings (key, value, type, description, category) VALUES ($1, $2, $3, $4, $5)', [s.key, s.value, s.type, s.description, s.category]);
    }
  }

  beforeAll(async () => {
    mods = await loadServerModules();
    ({ SettingsService: Settings } = await import('../../src/services/settings.service.js'));
    ({ CertificateService: Certificates } = await import('../../src/services/certificate.service.js'));
    before = (await mods.pool.query<(typeof before)[number]>('SELECT key, value, type, description, category FROM system_settings WHERE key = ANY($1)', [KEYS])).rows;
  });

  beforeEach(async () => {
    await mods.pool.query('DELETE FROM system_settings WHERE key = ANY($1)', [KEYS]);
    const saved = await Settings.bulkUpsert([host('mail.example.test'), password('hunter2')]);
    expect(saved.ok).toBe(true);
    expect(await storedPassword()).toBe('hunter2');
  });

  afterAll(async () => {
    await putBack();
    await mods.pool.query('DELETE FROM certificates WHERE id = ANY($1::uuid[])', [madeCas]);
    await mods.pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [users]);
    await mods.pool.end();
  });

  it.each([
    ['a save of another host', () => Settings.upsert(host('evil.example.test'))],
    ['a bulk save of another host', () => Settings.bulkUpsert([setting('smtp.from', 'a@example.test'), host('evil.example.test')])],
    ['a bulk save that also sends the old host', () => Settings.bulkUpsert([host('mail.example.test'), host('evil.example.test')])],
    ['emptying the host', () => Settings.upsert(host(''))],
    ['deleting the host', () => Settings.delete('smtp.host')],
    ['a save of a CA, which says who that host is', () => Settings.upsert(ca('0b5c1d1e-7c43-4a55-9f0e-1a2b3c4d5e6f'))],
    ['a bulk save of a CA that also sends the same host', () => Settings.bulkUpsert([host('mail.example.test'), ca('0b5c1d1e-7c43-4a55-9f0e-1a2b3c4d5e6f')])],
  ] as const)('is cleared by %s', async (_name, change) => {
    expect((await change()).ok).toBe(true);

    expect(await storedPassword()).toBe('');
  });

  it('is cleared when a host is set where none was, so deleting the host first gets nothing', async () => {
    await mods.pool.query("DELETE FROM system_settings WHERE key = 'smtp.host'");

    expect((await Settings.upsert(host('evil.example.test'))).ok).toBe(true);

    expect(await storedPassword()).toBe('');
  });

  it.each([
    ['a save of another', () => Settings.upsert(ca('1c6d2e2f-8d54-4b66-8a1f-2b3c4d5e6f70'))],
    ['emptying it', () => Settings.upsert(ca(''))],
    ['deleting it', () => Settings.delete('smtp.ca_cert_id')],
  ] as const)('is cleared when %s changes a stored CA', async (_name, change) => {
    expect((await Settings.bulkUpsert([ca('0b5c1d1e-7c43-4a55-9f0e-1a2b3c4d5e6f'), password('hunter2')])).ok).toBe(true);

    expect((await change()).ok).toBe(true);

    expect(await storedPassword()).toBe('');
  });

  it('is kept when a CA setting that is empty is deleted', async () => {
    expect((await Settings.upsert(ca(''))).ok).toBe(true);

    expect((await Settings.delete('smtp.ca_cert_id')).ok).toBe(true);

    expect(await storedPassword()).toBe('hunter2');
  });

  it.each([
    ['another certificate', CERT_FOR_ANOTHER_ADDRESS],
    ['a second certificate after the first', `${CA_PEM}\n${CERT_FOR_ANOTHER_ADDRESS}`],
  ])('is not sent to a server that %s, put under the id of the CA, vouches for (#870)', async (_what, pem) => {
    const id = await madeCa();
    expect((await Settings.bulkUpsert([ca(id.toUpperCase()), password('hunter2')])).ok).toBe(true);

    expect(await Certificates.update(id, { certificatePem: pem })).toMatchObject({ ok: false, error: { code: 'CONFLICT' } });

    expect(await Certificates.getById(id)).toMatchObject({ ok: true, value: { certificatePem: CA_PEM } });
    expect(await storedPassword()).toBe('hunter2');
  });

  it('does not stop a change of that certificate that keeps its text, nor one while no password is saved', async () => {
    const id = await madeCa();
    expect((await Settings.bulkUpsert([ca(id), password('hunter2')])).ok).toBe(true);

    expect(await Certificates.update(id, { description: 'edited', certificatePem: CA_PEM.replaceAll('\n', '\r\n') })).toMatchObject({ ok: true });
    expect((await Settings.upsert(password(''))).ok).toBe(true);
    expect(await Certificates.update(id, { certificatePem: CERT_FOR_ANOTHER_ADDRESS })).toMatchObject({ ok: true });
  });

  it.each([
    ['the same host is saved', () => Settings.upsert(host('mail.example.test'))],
    ['no CA is saved where there was none', () => Settings.bulkUpsert([ca('')])],
    ['another SMTP setting is saved', () => Settings.bulkUpsert([setting('smtp.port', '587', 'number'), setting('smtp.from', 'a@example.test')])],
  ] as const)('is kept when %s', async (_name, save) => {
    expect((await save()).ok).toBe(true);

    expect(await storedPassword()).toBe('hunter2');
  });

  it.each([[[host('new.example.test'), password('n3w')]], [[password('n3w'), host('new.example.test')]]])('is replaced when the save that changes the host sets a new one', async (inputs) => {
    expect((await Settings.bulkUpsert(inputs)).ok).toBe(true);

    expect(await storedPassword()).toBe('n3w');
  });

  it('is cleared with the host in one transaction, so a failed save leaves both', async () => {
    const tooLong = { ...setting('smtp.from', 'x'), category: 'x'.repeat(300) };

    expect((await Settings.bulkUpsert([host('evil.example.test'), tooLong])).ok).toBe(false);

    expect(await storedPassword()).toBe('hunter2');
    expect(await Settings.getByKey('smtp.host')).toMatchObject({ ok: true, value: { value: 'mail.example.test' } });
  });

  // Held open before its commit, with no host row to lock: the other save must still wait and see it.
  it.each([
    ['one save', () => Settings.upsert(host('evil.example.test'))],
    ['a bulk save', () => Settings.bulkUpsert([host('evil.example.test')])],
  ] as const)('is not sent to a host that %s sets while the password is being saved with another', async (_name, change) => {
    await mods.pool.query("DELETE FROM system_settings WHERE key = 'smtp.host'");
    await mods.pool.query("UPDATE system_settings SET value = '' WHERE key = 'smtp.auth_pass'");
    const blocker = await mods.pool.connect();
    try {
      // The admin's save stops after its first write, on the password row.
      await blocker.query('BEGIN');
      await blocker.query("SELECT 1 FROM system_settings WHERE key = 'smtp.auth_pass' FOR UPDATE");
      const saving = Settings.bulkUpsert([host('good.example.test'), password('hunter2')]);
      await expectWaiting(1);
      const changing = change();
      await expectWaiting(2);
      await blocker.query('COMMIT');
      expect((await saving).ok).toBe(true);
      expect((await changing).ok).toBe(true);
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
    }
    const stored = await Settings.getStoredValues(['smtp.host', 'smtp.auth_pass']);
    expect(stored).toMatchObject({ ok: true, value: new Map([['smtp.host', 'evil.example.test'], ['smtp.auth_pass', '']]) });
  });

  it('lets saves of both settings in any order, and deletes, run at once without a deadlock', async () => {
    for (let round = 0; round < 10; round++) {
      const results = await Promise.all([
        Settings.bulkUpsert([password('a'), host('a.example.test')]),
        Settings.bulkUpsert([host('b.example.test'), password('b')]),
        Settings.upsert(host('c.example.test')),
        Settings.upsert(password('d')),
        Settings.delete('smtp.host'),
        Settings.delete('smtp.auth_pass'),
      ]);
      expect(results.filter((r) => !r.ok && (r.error as { code?: string }).code !== 'NOT_FOUND')).toEqual([]);
    }
  });

  it('records that it was cleared, and only when there was one', async () => {
    const actor = randomUUID();
    await mods.pool.query("INSERT INTO users (id, username, email, password_hash) VALUES ($1, $2, $3, 'not-a-hash')", [actor, `itest-${actor}`, `${actor}@example.test`]);
    users.push(actor);
    await Settings.upsert(host('evil.example.test'), { userId: actor, ipAddress: null });
    await Settings.upsert(host('none-to-clear.example.test'), { userId: actor, ipAddress: null });

    await expect.poll(async () => (await mods.pool.query<{ attributes: unknown }>(
      "SELECT attributes FROM events WHERE user_id = $1 AND name = 'SETTINGS_CHANGED' ORDER BY attributes->>'cleared'", [actor],
    )).rows.map((r) => r.attributes)).toEqual([{ key: 'smtp.host', cleared: 'smtp.auth_pass' }, { key: 'smtp.host' }]);
  });
});
