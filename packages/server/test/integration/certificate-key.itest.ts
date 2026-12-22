// What a change to a certificate does to its stored private key (#645).

import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { apiCall, closeServer, describeIntegration, listen, loadServerModules, userWithRole, type ServerModules, type TestUser } from './_setup.js';

const KEY = 'itest placeholder key';

interface Certificate { readonly description: string | null; readonly hasPrivateKey: boolean }

describeIntegration('the private key of a stored certificate (real Postgres)', () => {
  let mods: ServerModules;
  let server: Server;
  let base: string;
  let admin: TestUser;
  const made: string[] = [];

  // Made in SQL: a create parses its PEM, which a placeholder is not.
  async function certificateWithKey(): Promise<string> {
    const { rows } = await mods.pool.query<{ id: string }>(
      `INSERT INTO certificates (name, type, certificate_pem, private_key_pem, fingerprint, issuer, subject, not_before, not_after)
       VALUES ($1, 'SERVER', 'placeholder', $2, 'placeholder', 'CN=itest', 'CN=itest', now(), now() + interval '1 day') RETURNING id`,
      [`itest-645-${randomUUID().slice(0, 8)}`, KEY],
    );
    made.push(rows[0]!.id);
    return rows[0]!.id;
  }

  const storedKey = async (id: string): Promise<string | null> => {
    const { rows } = await mods.pool.query<{ private_key_pem: string | null }>('SELECT private_key_pem FROM certificates WHERE id = $1', [id]);
    return rows[0]!.private_key_pem;
  };

  beforeAll(async () => {
    process.env['API_RATE_LIMIT_MAX'] = '1000000';
    mods = await loadServerModules();
    admin = await userWithRole(mods.pool, 'admin', null);
    const app = (await import('../../src/app.js')).default;
    ({ server, base } = await listen(app));
  });

  afterAll(async () => {
    await closeServer(server);
    await mods.pool.query('DELETE FROM certificates WHERE id = ANY($1)', [made]);
    await mods.pool.query('DELETE FROM users WHERE id = $1', [admin.id]);
    await mods.pool.end();
  });

  it('SEC-CRT-03: keeps the key through an update that does not name it', async () => {
    const id = await certificateWithKey();

    const answer = await apiCall<Certificate>(base, admin.token, 'PUT', `/certificates/${id}`, { description: 'edited' });

    expect(answer.status).toBe(200);
    expect(answer.json.data).toMatchObject({ description: 'edited', hasPrivateKey: true });
    expect(await storedKey(id)).toBe(KEY);
  });

  it('SEC-CRT-03: removes the key when an update says so, and says that it is gone', async () => {
    const id = await certificateWithKey();

    const answer = await apiCall<Certificate>(base, admin.token, 'PUT', `/certificates/${id}`, { privateKeyPem: null });

    expect(answer.status).toBe(200);
    expect(answer.json.data).toMatchObject({ hasPrivateKey: false });
    expect(await storedKey(id)).toBeNull();
  });
});
