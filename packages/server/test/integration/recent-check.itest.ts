// Who may change who has access: a session whose person proved lately who they are (D-631).

import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import bcrypt from 'bcrypt';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import {
  apiCall, closeServer, deleteTestChannel, describeIntegration, heldTransactions, insertTestChannel, insertTestGroup, issueKey, listen, loadServerModules, userWithRole,
  waitForBlocked, type ApiAnswer, type ServerModules, type TestUser,
} from './_setup.js';

const PASSWORD = 'Correct-horse-1';
const CHANNEL = randomUUID();

describeIntegration('the recent check (real Postgres)', () => {
  let mods: ServerModules;
  let AuthService: typeof import('../../src/services/auth.service.js').AuthService;
  let server: Server;
  let base: string;
  const users: string[] = [];
  const groups: string[] = [];
  const held = heldTransactions(() => mods.pool);

  async function person(role: string, groupIds: readonly string[] | null = null): Promise<TestUser> {
    const made = await userWithRole(mods.pool, role, groupIds);
    users.push(made.id);
    await mods.pool.query('UPDATE users SET password_hash = $2 WHERE id = $1', [made.id, await bcrypt.hash(PASSWORD, 4)]);
    return made;
  }

  async function group(): Promise<string> {
    const id = await insertTestGroup(mods.pool);
    groups.push(id);
    return id;
  }

  const call = (who: Pick<TestUser, 'token'>, method: string, path: string, body?: unknown): Promise<ApiAnswer<unknown>> => apiCall(base, who.token, method, path, body);
  const confirm = (who: TestUser, password = PASSWORD): Promise<ApiAnswer<unknown>> => call(who, 'POST', '/auth/reauthenticate', { password });

  async function checkedAgo(who: TestUser, ago: string | null): Promise<void> {
    await mods.pool.query(`UPDATE sessions SET checked_at = now() - $2::interval WHERE user_id = $1`, [who.id, ago]);
  }

  async function checkedAt(who: TestUser): Promise<Date | null> {
    const { rows } = await mods.pool.query<{ checked_at: Date | null }>('SELECT checked_at FROM sessions WHERE user_id = $1', [who.id]);
    expect(rows).toHaveLength(1);
    return rows[0]!.checked_at;
  }

  /** The records are written after the answer. */
  async function audited(who: TestUser, prefix: string, atLeast = 1): Promise<ReadonlyArray<{ action: string; reason: string | null }>> {
    const read = async (): Promise<Array<{ action: string; reason: string | null }>> => (await mods.pool.query<{ action: string; reason: string | null }>(
      `SELECT action, attributes->>'reason' AS reason FROM audit_log WHERE user_id = $1 AND action LIKE $2 ORDER BY id`, [who.id, `${prefix}%`],
    )).rows;
    await expect.poll(async () => (await read()).length).toBeGreaterThanOrEqual(atLeast);
    return read();
  }

  beforeAll(async () => {
    process.env['API_RATE_LIMIT_MAX'] = '1000000';
    mods = await loadServerModules();
    ({ AuthService } = await import('../../src/services/auth.service.js'));
    await insertTestChannel(mods, CHANNEL);
    ({ server, base } = await listen((await import('../../src/app.js')).default));
  });

  afterEach(async () => { await held.endAll(); });

  afterAll(async () => {
    await closeServer(server);
    await mods.pool.query('DELETE FROM users WHERE id IN (SELECT user_id FROM api_keys WHERE issued_by = ANY($1::uuid[]))', [users]);
    await mods.pool.query('DELETE FROM roles WHERE key_role AND NOT EXISTS (SELECT 1 FROM assignments a WHERE a.role_id = roles.id)');
    await mods.pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [users]);
    await mods.pool.query('DELETE FROM channel_groups WHERE id = ANY($1::uuid[])', [groups]);
    await deleteTestChannel(mods, CHANNEL);
    await mods.pool.end();
  });

  it.each([['six minutes ago', '6 minutes'], ['never', null]] as const)('refuses to give someone a role when the person was last checked %s, records it, and does it after they confirm', async (_when, ago) => {
    const admin = await person('admin');
    const target = await person('viewer');
    await checkedAgo(admin, ago);
    const promote = (): Promise<ApiAnswer<unknown>> => call(admin, 'PUT', `/users/${target.id}`, { role: 'admin' });
    const rolesOf = async (): Promise<readonly string[]> => (await mods.pool.query<{ name: string }>(
      'SELECT r.name FROM assignments a JOIN roles r ON r.id = a.role_id WHERE a.user_id = $1', [target.id])).rows.map((r) => r.name);

    const refused = await promote();

    expect(refused.status).toBe(401);
    expect(refused.json.error?.code).toBe('REAUTH_REQUIRED');
    expect(await rolesOf()).toEqual(['viewer']);
    expect(await audited(admin, 'ACCESS_DENIED')).toEqual([{ action: 'ACCESS_DENIED', reason: 'recent_check_required' }]);

    expect((await confirm(admin)).status).toBe(204);
    expect((await promote()).status).toBe(200);
    expect(await rolesOf()).toEqual(['admin']);
    expect(await audited(admin, 'REAUTHENTICAT')).toEqual([{ action: 'REAUTHENTICATED', reason: null }]);
  });

  it('counts a sign-in with a password as the check, and a refresh as none: the new session keeps the old time', async () => {
    const admin = await person('admin');
    const { rows } = await mods.pool.query<{ username: string }>('SELECT username FROM users WHERE id = $1', [admin.id]);
    await mods.pool.query('DELETE FROM sessions WHERE user_id = $1', [admin.id]);
    const login = await AuthService.login(rows[0]!.username, PASSWORD);
    if (!login.ok) throw login.error;
    const signedIn = await checkedAt(admin);
    expect(signedIn).not.toBeNull();

    const refreshed = await AuthService.refreshSession(login.value.refreshToken);
    if (!refreshed.ok) throw refreshed.error;

    expect(await checkedAt(admin)).toEqual(signedIn);
    await checkedAgo(admin, '6 minutes');
    const again = await AuthService.refreshSession(refreshed.value.refreshToken);
    if (!again.ok) throw again.error;
    expect((await call({ token: again.value.accessToken }, 'POST', '/roles', { name: `itest-${randomUUID()}`, permissions: [] })).json.error?.code).toBe('REAUTH_REQUIRED');
  });

  it('never waits for a check to take access away: disabling a user and revoking a key', async () => {
    const admin = await person('admin');
    const target = await person('viewer');
    const { key } = await issueKey(base, admin, ['channels:read']);
    await checkedAgo(admin, null);

    expect((await call(admin, 'PATCH', `/api-keys/${key.id}/enabled`, { enabled: false })).status).toBe(200);
    expect((await call(admin, 'PATCH', `/api-keys/${key.id}/enabled`, { enabled: true })).json.error?.code).toBe('REAUTH_REQUIRED');
    expect((await call(admin, 'POST', `/api-keys/${key.id}/revoke`, { reason: 'Done with it' })).status).toBe(200);
    expect((await call(admin, 'PUT', `/users/${target.id}`, { enabled: false })).status).toBe(200);
    expect((await call(admin, 'PUT', `/users/${target.id}`, { enabled: true })).json.error?.code).toBe('REAUTH_REQUIRED');
    expect((await call(admin, 'DELETE', `/users/${target.id}`)).status).toBe(204);
  });

  it('asks before a channel joins a group that gives someone access to it, and not before it joins or leaves another', async () => {
    const admin = await person('admin');
    const granting = await group();
    const plain = await group();
    await person('channel-deployer', [granting]);
    await checkedAgo(admin, null);
    const put = (groupIds: readonly string[]): Promise<ApiAnswer<unknown>> => call(admin, 'PUT', `/channels/${CHANNEL}/groups`, { groupIds });

    expect((await put([plain])).status).toBe(200);
    expect((await put([plain, granting])).json.error?.code).toBe('REAUTH_REQUIRED');
    expect((await confirm(admin)).status).toBe(204);
    expect((await put([plain, granting])).status).toBe(200);
    await checkedAgo(admin, null);
    expect((await put([granting])).status, 'it is in that group already').toBe(200);
    expect((await put([])).status).toBe(200);
  });

  it('refuses an API key what needs a check, and nothing else of the same route', async () => {
    const admin = await person('admin');
    const granting = await group();
    const plain = await group();
    await person('channel-deployer', [granting]);
    const key = await issueKey(base, admin, ['channels:read', 'channels:write', 'channels:deploy']);
    const put = (groupIds: readonly string[]): Promise<ApiAnswer<unknown>> => call(key, 'PUT', `/channels/${CHANNEL}/groups`, { groupIds });

    expect((await put([plain])).status).toBe(200);
    const refused = await put([plain, granting]);

    expect(refused.status).toBe(403);
    expect(refused.json.error?.code).toBe('FORBIDDEN');
    expect((await call(key, 'POST', '/auth/reauthenticate', { password: PASSWORD })).status).toBe(403);
    expect((await put([])).status).toBe(200);
  });

  it('counts a wrong password towards the lock, and leaves the session unchecked', async () => {
    const admin = await person('admin');
    await checkedAgo(admin, null);

    const wrong = await confirm(admin, 'wrong-password');
    expect(wrong.status).toBe(400);
    expect(wrong.json.error?.code).toBe('INVALID_CREDENTIALS');
    for (let n = 2; n <= 5; n += 1) await confirm(admin, 'wrong-password');

    const locked = await confirm(admin);
    expect(locked.status).toBe(423);
    expect(await checkedAt(admin)).toBeNull();
    const records = await audited(admin, 'REAUTHENTICAT', 6);
    expect(records.map((r) => r.action)).toEqual(Array.from({ length: 6 }, () => 'REAUTHENTICATION_FAILED'));
    expect(records.filter((r) => r.reason === 'account_locked')).toHaveLength(1);
  });

  it('refuses to unlock one\'s own account, and lets someone else do it', async () => {
    const admin = await person('admin');
    const colleague = await person('admin');
    for (let n = 1; n <= 5; n += 1) await confirm(admin, 'wrong-password');

    expect((await call(admin, 'POST', `/users/${admin.id}/unlock`)).status).toBe(400);
    expect((await confirm(admin)).status).toBe(423);

    expect((await call(colleague, 'POST', `/users/${admin.id}/unlock`)).status).toBe(204);
    expect((await confirm(admin)).status).toBe(204);
  });

  it('asks before a leaver\'s API keys are taken over, and changes nothing until then', async () => {
    const admin = await person('admin');
    const leaver = await person('admin');
    const { key } = await issueKey(base, leaver, ['channels:read']);
    await checkedAgo(admin, null);

    const refused = await call(admin, 'DELETE', `/users/${leaver.id}?takeOwnership=${key.id}`);

    expect(refused.json.error?.code).toBe('REAUTH_REQUIRED');
    const { rows } = await mods.pool.query<{ enabled: boolean }>('SELECT enabled FROM users WHERE id = $1', [leaver.id]);
    expect(rows).toEqual([{ enabled: true }]);
    expect((await confirm(admin)).status).toBe(204);
    expect((await call(admin, 'DELETE', `/users/${leaver.id}?takeOwnership=${key.id}`)).status).toBe(200);
  });

  it('refuses a password that was reset while it was being checked', async () => {
    const admin = await person('admin');
    await checkedAgo(admin, null);
    const reset = await held.hold('UPDATE users SET password_hash = $2 WHERE id = $1', [admin.id, await bcrypt.hash('Another-horse-2', 4)]);

    const confirming = confirm(admin);
    await waitForBlocked(mods.pool, 'select "id" from "users"');
    await held.end(reset, 'COMMIT');

    // As for an ended session, which a reset makes it.
    expect((await confirming).status).toBe(401);
    expect(await checkedAt(admin)).toBeNull();
    expect(await audited(admin, 'REAUTHENTICAT')).toEqual([{ action: 'REAUTHENTICATION_FAILED', reason: 'password_changed' }]);
  });

  it('checks only a session of the person whose password it is', async () => {
    const admin = await person('admin');
    const other = await person('admin');
    const { rows } = await mods.pool.query<{ id: string }>('SELECT id FROM sessions WHERE user_id = $1', [other.id]);

    const result = await AuthService.reauthenticate(admin.id, rows[0]!.id, PASSWORD, null);

    expect(result.ok).toBe(false);
    expect((result.error as { code?: string } | null)?.code).toBe('UNAUTHORIZED');
  });
});
