// A sign-in, a refresh or a change of one's own password that a password reset,
// a disable or a lock meets half way.

import bcrypt from 'bcrypt';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { describeIntegration, heldTransactions, waitForBlocked, WAIT } from './_setup.js';

const PASSWORD = 'Correct-horse-1';
const RESET_TO = 'Reset-horse-2';
const NEW_PASSWORD = 'Another-horse-3';

const RESET = 'UPDATE users SET password_hash = $2 WHERE id = $1';
const DISABLE = 'UPDATE users SET enabled = ($2::text IS NULL) WHERE id = $1';

const CHANGES = [
  { change: 'a password reset', statement: RESET, answer: 'INVALID_CREDENTIALS', reason: 'password_changed' },
  { change: 'a disable', statement: DISABLE, answer: 'ACCOUNT_DEACTIVATED', reason: 'account_disabled' },
] as const;

describeIntegration('an account that changes during a sign-in (real Postgres)', () => {
  let AuthService: typeof import('../../src/services/auth.service.js').AuthService;
  let UserService: typeof import('../../src/services/user.service.js').UserService;
  let pool: typeof import('../../src/lib/db.js').pool;
  let resetHash: string;
  const created: string[] = [];
  const held = heldTransactions(() => pool);

  beforeAll(async () => {
    ({ AuthService } = await import('../../src/services/auth.service.js'));
    ({ UserService } = await import('../../src/services/user.service.js'));
    ({ pool } = await import('../../src/lib/db.js'));
    resetHash = await bcrypt.hash(RESET_TO, 4);
  });

  afterEach(async () => {
    await held.endAll();
    if (created.length > 0) await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [created]);
    created.length = 0;
  });

  afterAll(async () => { await pool?.end(); });

  async function createUser(): Promise<{ id: string; username: string }> {
    const username = `itest-change-${String(Date.now())}-${String(created.length)}`;
    const { rows } = await pool.query<{ id: string }>(
      'INSERT INTO users (username, email, password_hash, failed_login_attempts) VALUES ($1, $2, $3, 2) RETURNING id',
      [username, `${username}@example.test`, await bcrypt.hash(PASSWORD, 4)],
    );
    const id = rows[0]!.id;
    created.push(id);
    return { id, username };
  }

  async function account(id: string): Promise<{ attempts: number; signedInAt: Date | null; locked: boolean; sessions: number; hash: string }> {
    const { rows } = await pool.query<{ attempts: number; signedInAt: Date | null; locked: boolean; sessions: number; hash: string }>(
      `SELECT failed_login_attempts AS attempts, last_login_at AS "signedInAt", coalesce(locked_until > now(), false) AS locked, password_hash AS hash,
              (SELECT count(*)::int FROM sessions s WHERE s.user_id = u.id) AS sessions
         FROM users u WHERE id = $1`, [id],
    );
    return rows[0]!;
  }

  /** Audit records are written in the background, so in no certain order. */
  async function expectReasons(id: string, action: string, reasons: readonly string[]): Promise<void> {
    await vi.waitFor(async () => {
      const { rows } = await pool.query<{ reason: string }>(
        `SELECT attributes->>'reason' AS reason FROM audit_log WHERE user_id = $1 AND action = $2`, [id, action],
      );
      expect(rows.map((r) => r.reason).sort()).toEqual([...reasons].sort());
    }, WAIT);
  }

  const code = (r: { ok: boolean; error?: unknown }): string | undefined => (r.ok ? undefined : (r.error as { code?: string }).code);

  /** What a reset and a disable do, in their order. Not UserService: it reads assignments, which the tests below lock. */
  async function changeAccount(statement: string, id: string): Promise<void> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(statement, [id, resetHash]);
      await client.query('DELETE FROM sessions WHERE user_id = $1', [id]);
      await client.query('COMMIT');
      client.release();
    } catch (err) {
      client.release(true);
      throw err;
    }
  }

  it.each(CHANGES)('refuses a sign-in when $change is committed while its password is being checked, and records only the refusal', async ({ statement, answer, reason }) => {
    const { id, username } = await createUser();
    // Uncommitted, so the sign-in reads the account as it was and then waits here to record itself.
    const change = await held.hold(statement, [id, resetHash]);
    const login = AuthService.login(username, PASSWORD);
    await waitForBlocked(pool, 'update "users"');
    await held.end(change, 'COMMIT');

    expect(code(await login)).toBe(answer);

    expect(await account(id)).toMatchObject({ attempts: 2, signedInAt: null, sessions: 0 });
    await expectReasons(id, 'USER_LOGIN_FAILED', [reason]);
    await expectReasons(id, 'USER_LOGIN', []);
  });

  it('leaves no session of a sign-in that a password reset overtakes after it was recorded', async () => {
    const { id, username } = await createUser();
    // The sign-in reads the user's assignments between recording itself and opening its session.
    const reading = await held.hold('LOCK TABLE assignments IN ACCESS EXCLUSIVE MODE');
    const login = AuthService.login(username, PASSWORD);
    await waitForBlocked(pool, 'select');
    const change = changeAccount(RESET, id);
    await Promise.race([change, waitForBlocked(pool, 'UPDATE users')]);
    await held.end(reading, 'COMMIT');
    await Promise.all([login, change]);

    expect((await account(id)).sessions).toBe(0);
  });

  it.each(CHANGES)('leaves no session of a refresh that $change overtakes', async ({ statement }) => {
    const { id, username } = await createUser();
    const signedIn = await AuthService.login(username, PASSWORD);
    if (!signedIn.ok) throw new Error(`login failed: ${signedIn.error.message}`);
    const reading = await held.hold('LOCK TABLE assignments IN ACCESS EXCLUSIVE MODE');
    const refresh = AuthService.refreshSession(signedIn.value.refreshToken);
    await waitForBlocked(pool, 'select');
    const change = changeAccount(statement, id);
    await Promise.race([change, waitForBlocked(pool, 'UPDATE users')]);
    await held.end(reading, 'COMMIT');
    await Promise.all([refresh, change]);

    expect((await account(id)).sessions).toBe(0);
  });

  it('leaves the refresh token working when the database fails during the refresh', async () => {
    const { username } = await createUser();
    const signedIn = await AuthService.login(username, PASSWORD);
    if (!signedIn.ok) throw new Error(`login failed: ${signedIn.error.message}`);
    const reading = await held.hold('LOCK TABLE assignments IN ACCESS EXCLUSIVE MODE');
    const refresh = AuthService.refreshSession(signedIn.value.refreshToken);
    await waitForBlocked(pool, 'select');
    await pool.query(`SELECT pg_cancel_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
    expect((await refresh).ok).toBe(false);
    await held.end(reading, 'COMMIT');

    expect((await AuthService.refreshSession(signedIn.value.refreshToken)).ok).toBe(true);
  });

  it('keeps the password an administrator set while the user was changing the old one', async () => {
    const { id } = await createUser();
    const reset = await held.hold(RESET, [id, resetHash]);
    const own = UserService.changeOwnPassword(id, PASSWORD, NEW_PASSWORD);
    await waitForBlocked(pool, 'update "users"');
    await held.end(reset, 'COMMIT');

    expect(code(await own)).toBe('CONFLICT');

    expect((await account(id)).hash).toBe(resetHash);
    await expectReasons(id, 'PASSWORD_CHANGE_FAILED', ['password_changed']);
  });

  it('counts wrong current passwords towards the lock, and then refuses the right one, without ending the open session', async () => {
    const { id, username } = await createUser();
    const signedIn = await AuthService.login(username, PASSWORD);
    expect(signedIn.ok).toBe(true);

    const answers: (string | undefined)[] = [];
    for (let i = 0; i < 5; i++) answers.push(code(await UserService.changeOwnPassword(id, 'wrong-password', NEW_PASSWORD)));

    expect(answers).toEqual([...Array.from({ length: 4 }, () => 'INVALID_CREDENTIALS'), 'ACCOUNT_LOCKED']);
    expect(code(await UserService.changeOwnPassword(id, PASSWORD, NEW_PASSWORD))).toBe('ACCOUNT_LOCKED');
    expect(await account(id)).toMatchObject({ attempts: 5, locked: true, sessions: 1 });
    expect(code(await AuthService.login(username, PASSWORD))).toBe('ACCOUNT_LOCKED');
    await expectReasons(id, 'PASSWORD_CHANGE_FAILED', [...Array.from({ length: 4 }, () => 'invalid_password'), 'invalid_password_locked', 'account_locked']);
  });

  it('AUTH-USR-04: takes half of a character pair for a wrong password, and counts it', async () => {
    const { id, username } = await createUser();
    // What UTF-8 makes of every such half.
    await pool.query('UPDATE users SET password_hash = $2 WHERE id = $1', [id, await bcrypt.hash(`${PASSWORD}\uFFFD`, 4)]);

    expect(code(await AuthService.login(username, `${PASSWORD}\uD83D`))).toBe('INVALID_CREDENTIALS');
    expect(code(await UserService.changeOwnPassword(id, `${PASSWORD}\uDE00`, NEW_PASSWORD))).toBe('INVALID_CREDENTIALS');

    expect(await account(id)).toMatchObject({ attempts: 4, sessions: 0 });
    await expectReasons(id, 'USER_LOGIN_FAILED', ['invalid_password']);
  });

  it('starts the count again when the user changes their password with the right one', async () => {
    const { id, username } = await createUser();

    expect((await UserService.changeOwnPassword(id, PASSWORD, NEW_PASSWORD)).ok).toBe(true);

    expect((await account(id)).attempts).toBe(0);
    expect((await AuthService.login(username, NEW_PASSWORD)).ok).toBe(true);
  });
});
