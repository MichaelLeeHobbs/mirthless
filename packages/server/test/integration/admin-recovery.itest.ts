// The way back in when no administrator can sign in (D-632).

import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import bcrypt from 'bcrypt';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { describeIntegration, loadServerModules, userWithRole, type ServerModules } from './_setup.js';

const SERVER_DIR = fileURLToPath(new URL('../../', import.meta.url));
const PASSWORD = 'Correct-horse-1';
const RUN_LIMIT_MS = 120_000;
const PRINTED_PASSWORD = /^ {4}(\S+)$/m;

interface Account { readonly id: string; readonly username: string }
interface Run { readonly code: number; readonly stdout: string; readonly stderr: string }

describeIntegration('letting an administrator back in from the server (real Postgres)', () => {
  let mods: ServerModules;
  let AuthService: typeof import('../../src/services/auth.service.js').AuthService;
  let recoverAdmin: typeof import('../../src/services/admin-recovery.service.js').recoverAdmin;
  const users: string[] = [];

  async function account(role: string, state = ''): Promise<Account> {
    const { id } = await userWithRole(mods.pool, role, null);
    users.push(id);
    const { rows } = await mods.pool.query<{ username: string }>(
      `UPDATE users SET password_hash = $2 ${state} WHERE id = $1 RETURNING username`, [id, await bcrypt.hash(PASSWORD, 4)]);
    return { id, username: rows[0]!.username };
  }

  async function stored(who: Account): Promise<Record<string, unknown>> {
    const { rows } = await mods.pool.query<Record<string, unknown>>(
      `SELECT enabled, locked_until AS locked, failed_login_attempts AS attempts, must_change_password AS "mustChange", password_hash AS hash,
              (SELECT count(*)::int FROM sessions s WHERE s.user_id = u.id) AS sessions,
              (SELECT count(*)::int FROM user_identities i WHERE i.user_id = u.id) AS links FROM users u WHERE id = $1`, [who.id]);
    return rows[0]!;
  }

  const recordsOf = async (who: Account): Promise<ReadonlyArray<{ action: string; user_id: string | null; attributes: Record<string, unknown> }>> => (await mods.pool.query<{ action: string; user_id: string | null; attributes: Record<string, unknown> }>(
    `SELECT action, user_id, attributes FROM audit_log WHERE attributes->>'targetUserId' = $1 AND action IN ('ADMIN_RECOVERED', 'USER_ENABLED_CHANGED') ORDER BY id`, [who.id])).rows;

  const command = (username: string, env: NodeJS.ProcessEnv = {}): Promise<Run> => new Promise((resolve) => {
    execFile(process.execPath, ['--import', 'tsx', 'src/commands/recover-admin.ts', username], { cwd: SERVER_DIR, timeout: RUN_LIMIT_MS, env: { ...process.env, ...env } }, (err, stdout, stderr) => {
      resolve({ code: err === null ? 0 : Number(err.code ?? -1), stdout, stderr });
    });
  });

  beforeAll(async () => {
    mods = await loadServerModules();
    ({ AuthService } = await import('../../src/services/auth.service.js'));
    ({ recoverAdmin } = await import('../../src/services/admin-recovery.service.js'));
  });

  afterAll(async () => {
    await mods.pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [users]);
    await mods.pool.end();
  });

  it('gives a password to an administrator who has none', async () => {
    const admin = await account('admin');
    await mods.pool.query(`UPDATE users SET password_hash = '!' WHERE id = $1`, [admin.id]);
    const password = await recoverAdmin(admin.username);
    expect((await AuthService.login(admin.username, password.ok ? password.value : '')).ok).toBe(true);
  });

  it('enables and unlocks the named administrator, ends their sessions, and prints a password that must be changed', async () => {
    const admin = await account('admin', `, enabled = false, failed_login_attempts = 5, locked_until = now() + interval '10 minutes'`);
    const other = await account('admin', `, failed_login_attempts = 3`);
    const untouched = await stored(other);
    await mods.pool.query(`INSERT INTO user_identities (user_id, issuer, subject) VALUES ($1, 'https://login.hospital.example', $2)`, [admin.id, admin.username]);

    const run = await command(admin.username);

    expect(run.code, run.stderr).toBe(0);
    const password = PRINTED_PASSWORD.exec(run.stdout)?.[1] ?? '';
    const signedIn = await AuthService.login(admin.username, password);
    expect(signedIn.ok && signedIn.value.user.mustChangePassword).toBe(true);
    expect((await AuthService.login(admin.username, PASSWORD)).ok).toBe(false);
    expect(await stored(admin)).toMatchObject({ enabled: true, locked: null, mustChange: true, sessions: 1, links: 0 });
    expect(await recordsOf(admin)).toEqual([
      { action: 'USER_ENABLED_CHANGED', user_id: null, attributes: { targetUserId: admin.id, enabled: true, why: 'admin recovery on the server' } },
      { action: 'ADMIN_RECOVERED', user_id: null, attributes: { targetUserId: admin.id, username: admin.username, wasEnabled: false, wasLocked: true, linksRemoved: 1 } },
    ]);
    expect(await stored(other)).toEqual(untouched);
  }, RUN_LIMIT_MS);

  it('changes nobody who is not an administrator, or does not exist, and names the administrators', async () => {
    const viewer = await account('viewer', ', enabled = false');
    const admin = await account('admin');
    const disabled = await account('admin', ', enabled = false');
    const lapsed = await account('admin');
    await mods.pool.query(`UPDATE assignments SET expires_at = now() - interval '1 minute' WHERE user_id = $1`, [lapsed.id]);
    const before = await stored(viewer);

    const run = await command(viewer.username);
    const unknown = await recoverAdmin('itest-nobody-has-this-name');

    expect(run.code).toBe(1);
    expect(run.stderr).toContain('Nothing was changed.');
    expect(run.stderr).toContain(`${viewer.username} does not hold the admin role`);
    const named = run.stderr.split(/\r?\n/).filter((line) => line.startsWith('    ')).map((line) => line.trim());
    expect(named).toEqual(expect.arrayContaining([admin.username, `${disabled.username} (disabled)`]));
    expect(named.join()).not.toContain(lapsed.username);
    expect(named.join()).not.toContain(viewer.username);
    expect(await stored(viewer)).toEqual(before);
    expect(unknown.error).toHaveProperty('code', 'NOT_FOUND');
    expect(unknown.error?.message).toContain(admin.username);
  }, RUN_LIMIT_MS);

  it.each(['USER_ENABLED_CHANGED', 'ADMIN_RECOVERED'])('AUTH-BRK-06: changes nothing when the audit log cannot record %s, and says so', async (action) => {
    const admin = await account('admin', `, enabled = false, locked_until = now() + interval '10 minutes'`);
    await mods.pool.query(`INSERT INTO user_identities (user_id, issuer, subject) VALUES ($1, 'https://login.hospital.example', $2)`, [admin.id, admin.username]);
    const before = await stored(admin);
    await mods.pool.query(`CREATE FUNCTION itest_refuse_record() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$`);
    await mods.pool.query(`CREATE TRIGGER itest_refuse_record BEFORE INSERT ON audit_log FOR EACH ROW WHEN (NEW.action = '${action}') EXECUTE FUNCTION itest_refuse_record()`);

    const run = await command(admin.username).finally(() => mods.pool.query('DROP FUNCTION itest_refuse_record() CASCADE'));

    expect(run.code).toBe(1);
    expect(run.stdout).not.toMatch(PRINTED_PASSWORD);
    expect(run.stderr).toContain('Nothing was changed. The audit log could not record this');
    expect(run.stderr).not.toContain('may have taken effect');
    expect(await stored(admin)).toEqual(before);
    expect(await recordsOf(admin)).toEqual([]);
  }, RUN_LIMIT_MS);

  it('does not say that nothing was changed when the database failed', async () => {
    const run = await command('admin', { DATABASE_URL: 'postgresql://nobody:nothing@127.0.0.1:1/none' });

    expect(run.code).toBe(1);
    expect(run.stderr).toContain('may have taken effect');
    expect(run.stderr).not.toContain('Nothing was changed');
  }, RUN_LIMIT_MS);
});
