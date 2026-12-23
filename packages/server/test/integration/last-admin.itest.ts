// Each round starts with exactly two enabled admins (any other enabled admin is
// set aside for the test and put back after) and fires both changes at once (#218).

import { beforeAll, afterAll, beforeEach, afterEach, expect, it } from 'vitest';
import { describeIntegration } from './_setup.js';

const ROUNDS = 10;
const ADMIN_HOLDERS = `SELECT a.user_id FROM assignments a JOIN roles r ON r.id = a.role_id
  WHERE r.admin AND (a.expires_at IS NULL OR a.expires_at > now())`;

describeIntegration('UserService last enabled admin (real Postgres)', () => {
  let UserService: typeof import('../../src/services/user.service.js').UserService;
  let pool: typeof import('../../src/lib/db.js').pool;
  let setAside: string[] = [];
  const created: string[] = [];

  beforeAll(async () => {
    ({ UserService } = await import('../../src/services/user.service.js'));
    ({ pool } = await import('../../src/lib/db.js'));
  });

  beforeEach(async () => {
    const { rows } = await pool.query<{ id: string }>(
      `UPDATE users SET enabled = false WHERE enabled = true AND id IN (${ADMIN_HOLDERS}) RETURNING id`,
    );
    setAside = rows.map((r) => r.id);
  });

  afterEach(async () => {
    if (created.length > 0) await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [created]);
    created.length = 0;
    if (setAside.length > 0) await pool.query('UPDATE users SET enabled = true WHERE id = ANY($1::uuid[])', [setAside]);
  });

  afterAll(async () => {
    await pool?.end();
  });

  async function createAdmin(name: string, passwordHash = 'not-a-real-hash'): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO users (username, email, password_hash, enabled)
       VALUES ($1, $2, $3, true) RETURNING id`,
      [name, `${name}@example.test`, passwordHash],
    );
    const id = rows[0]?.id;
    if (!id) throw new Error('admin insert returned no id');
    await pool.query(`INSERT INTO assignments (user_id, role_id) SELECT $1, id FROM roles WHERE admin`, [id]);
    created.push(id);
    return id;
  }

  async function enabledAdminCount(): Promise<number> {
    const { rows } = await pool.query<{ n: string }>(`SELECT count(*) AS n FROM users WHERE enabled = true AND id IN (${ADMIN_HOLDERS})`);
    return Number(rows[0]?.n ?? 0);
  }

  async function round(i: number, change: 'disable' | 'demote'): Promise<void> {
    const tag = `itest-admin-${change}-${String(Date.now())}-${String(i)}`;
    const a = await createAdmin(`${tag}-a`);
    const b = await createAdmin(`${tag}-b`);
    const input = change === 'disable' ? { enabled: false } : { role: 'viewer' as const };

    const results = await Promise.all([
      UserService.updateUser(a, input, b),
      UserService.updateUser(b, input, a),
    ]);

    expect(results.filter((r) => r.ok), `round ${String(i)}: exactly one ${change} succeeds`).toHaveLength(1);
    const refused = results.find((r) => !r.ok);
    // CONFLICT when the loser's check ran after the winner committed; FORBIDDEN
    // when it saw its own actor already disabled or demoted (the target rule).
    expect(['CONFLICT', 'FORBIDDEN']).toContain(refused && !refused.ok ? (refused.error as { code?: string }).code : undefined);
    expect(await enabledAdminCount()).toBe(1);

    await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [[a, b]]);
    created.length = 0;
  }

  it('lets only one of two admins disable the other at the same moment', async () => {
    for (let i = 0; i < ROUNDS; i++) await round(i, 'disable');
  });

  it('lets only one of two admins demote the other at the same moment', async () => {
    for (let i = 0; i < ROUNDS; i++) await round(i, 'demote');
  });

  it('does not count an admin without a password, who is out while the sign-in provider is', async () => {
    const tag = `itest-admin-sso-${String(Date.now())}`;
    const withPassword = await createAdmin(`${tag}-a`);
    const without = await createAdmin(`${tag}-b`, '!');

    const refused = [
      await UserService.updateUser(withPassword, { enabled: false }, without),
      await UserService.updateUser(withPassword, { role: 'viewer' }, without),
      await UserService.setAssignments(withPassword, [], { userId: without }),
      await UserService.deleteUser(withPassword, without),
    ];

    expect(refused.map((r) => (r.ok ? 'done' : (r.error as { code?: string }).code))).toEqual(['CONFLICT', 'CONFLICT', 'CONFLICT', 'CONFLICT']);
    expect((await UserService.updateUser(without, { enabled: false }, withPassword)).ok).toBe(true);
  });

  it('lets only one of two admins remove the other at the same moment', async () => {
    for (let i = 0; i < ROUNDS; i++) {
      const tag = `itest-admin-delete-${String(Date.now())}-${String(i)}`;
      const a = await createAdmin(`${tag}-a`);
      const b = await createAdmin(`${tag}-b`);

      const results = await Promise.all([UserService.deleteUser(a, b), UserService.deleteUser(b, a)]);

      expect(results.filter((r) => r.ok), `round ${String(i)}: exactly one removal succeeds`).toHaveLength(1);
      const refused = results.find((r) => !r.ok);
      expect(['CONFLICT', 'FORBIDDEN']).toContain(refused && !refused.ok ? (refused.error as { code?: string }).code : undefined);
      expect(await enabledAdminCount()).toBe(1);
      await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [[a, b]]);
      created.length = 0;
    }
  });
});
