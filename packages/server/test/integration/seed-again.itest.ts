// The container runs the seed at every start, so what administrators changed must survive it (D-705).

import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { migratedFrom, urlFor, type MigrationDb } from './_migration-db.js';
import { adminActor, describeIntegration, loadServerModules, unwrap, type ServerModules, type TestActor } from './_setup.js';

const SERVER_DIR = fileURLToPath(new URL('../../', import.meta.url));
const SEED = { username: 'admin', password: 'Admin123!' } as const;
const RUN_LIMIT_MS = 120_000;

interface Run { readonly code: number; readonly output: string }

describeIntegration('starting again on a seeded database (real Postgres)', () => {
  let database: MigrationDb;
  let mods: ServerModules;
  let AuthService: typeof import('../../src/services/auth.service.js').AuthService;
  let UserService: typeof import('../../src/services/user.service.js').UserService;

  const seed = (): Promise<Run> => new Promise((resolve) => {
    execFile(process.execPath, ['--import', 'tsx', 'src/db/seeds/run-seed.ts'], { cwd: SERVER_DIR, timeout: RUN_LIMIT_MS, env: { ...process.env, SEED_DEMO_DATA: 'false' } }, (err, stdout, stderr) => {
      resolve({ code: err === null ? 0 : Number(err.code ?? -1), output: stdout + stderr });
    });
  });

  async function seeded(): Promise<string> {
    const run = await seed();
    expect(run.code, run.output).toBe(0);
    return run.output;
  }

  const idOfSeeded = async (): Promise<string> => (await mods.pool.query<{ id: string }>('SELECT id FROM users WHERE username = $1', [SEED.username])).rows[0]!.id;
  const rolesOf = async (userId: string): Promise<readonly unknown[]> => (await mods.pool.query(
    'SELECT r.name, a.all_channels AS "allChannels", a.expires_at AS "expiresAt" FROM assignments a JOIN roles r ON r.id = a.role_id WHERE a.user_id = $1', [userId])).rows;

  /** Every row that says who may do what, and how the server is set. */
  async function stored(): Promise<Record<string, readonly unknown[]>> {
    const found: Record<string, readonly unknown[]> = {};
    for (const table of ['users', 'assignments', 'assignment_groups', 'roles', 'role_permissions', 'channel_groups', 'system_settings']) {
      found[table] = (await mods.pool.query<{ row: unknown }>(`SELECT to_jsonb(t) AS row FROM ${table} t ORDER BY to_jsonb(t)::text`)).rows;
    }
    return found;
  }

  async function seededWithAnotherAdmin(): Promise<{ readonly id: string; readonly other: TestActor }> {
    await seeded();
    return { id: await idOfSeeded(), other: await adminActor(mods.pool) };
  }

  beforeAll(async () => {
    // Of its own: these tests need one without accounts, and change built-in rows.
    database = await migratedFrom(Number.MAX_SAFE_INTEGER, () => Promise.resolve());
    vi.stubEnv('DATABASE_URL', urlFor(database.client.database!));
    mods = await loadServerModules();
    ({ AuthService } = await import('../../src/services/auth.service.js'));
    ({ UserService } = await import('../../src/services/user.service.js'));
  });

  beforeEach(async () => { await mods.pool.query('DELETE FROM users'); });

  afterAll(async () => {
    await mods?.pool.end();
    vi.unstubAllEnvs();
    await database?.drop();
  });

  it('gives a new database an administrator who can sign in and must change the password', async () => {
    await seeded();

    const signedIn = unwrap(await AuthService.login(SEED.username, SEED.password));
    expect(signedIn.user.mustChangePassword).toBe(true);
    expect(await rolesOf(signedIn.user.id)).toEqual([{ name: 'admin', allChannels: true, expiresAt: null }]);
  }, RUN_LIMIT_MS);

  it('AUTH-USR-12: gives no role to an account whose roles an administrator removed', async () => {
    const { id, other } = await seededWithAnotherAdmin();
    unwrap(await UserService.setAssignments(id, [], other));

    await seeded();

    expect(await rolesOf(id)).toEqual([]);
  }, RUN_LIMIT_MS);

  it('AUTH-USR-12: creates no account beside those of a database that has none named admin', async () => {
    const { userId } = await adminActor(mods.pool);

    expect(await seeded()).toContain('no "admin" was created');

    expect((await mods.pool.query('SELECT id FROM users')).rows).toEqual([{ id: userId }]);
  }, RUN_LIMIT_MS);

  it('keeps every change to the accounts, the built-in roles, the Default group and the settings', async () => {
    const { id, other } = await seededWithAnotherAdmin();
    unwrap(await UserService.changePassword(id, 'Correct-horse-1', other.userId));
    unwrap(await UserService.deleteUser(id, other.userId, other));
    await mods.pool.query(`UPDATE users SET must_change_password = false, email = 'renamed@example.test' WHERE id = $1`, [id]);
    await mods.pool.query(`DELETE FROM role_permissions WHERE role_id = (SELECT id FROM roles WHERE name = 'viewer')`);
    await mods.pool.query(`UPDATE roles SET description = 'ours' WHERE name = 'deployer'`);
    await mods.pool.query(`DELETE FROM roles WHERE name = 'developer'`);
    await mods.pool.query(`UPDATE channel_groups SET description = 'ours' WHERE name = 'Default'`);
    await mods.pool.query(`UPDATE system_settings SET value = 'ours'`);
    const before = await stored();

    await seeded();

    expect(await stored()).toEqual(before);
  }, RUN_LIMIT_MS);

  it('leaves no account without its role when it is cut short, and the next start makes both', async () => {
    await mods.pool.query(`CREATE FUNCTION itest_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$`);
    await mods.pool.query('CREATE TRIGGER itest_refuse BEFORE INSERT ON assignments FOR EACH ROW EXECUTE FUNCTION itest_refuse()');
    const cutShort = await seed();
    await mods.pool.query('DROP FUNCTION itest_refuse() CASCADE');
    expect(cutShort.code).toBe(1);
    expect((await mods.pool.query('SELECT id FROM users')).rows).toEqual([]);

    await seeded();

    expect(await rolesOf(await idOfSeeded())).toHaveLength(1);
  }, RUN_LIMIT_MS);
});
