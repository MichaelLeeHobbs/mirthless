import type { Server } from 'node:http';
import bcrypt from 'bcrypt';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import {
  adminActor, closeServer, describeIntegration, heldTransactions, listen, loadServerModules, waitForBlocked, WAIT, type ServerModules,
} from './_setup.js';

const PASSWORD = 'Correct-horse-1';

interface SignedIn {
  readonly accessToken: string;
  readonly cookie: string;
  readonly sessionId: string;
}

describeIntegration('signing out (real Postgres)', () => {
  let mods: ServerModules;
  let server: Server;
  let base: string;
  const users: string[] = [];
  const held = heldTransactions(() => mods.pool);

  beforeAll(async () => {
    process.env['API_RATE_LIMIT_MAX'] = '1000000';
    mods = await loadServerModules();
    ({ server, base } = await listen((await import('../../src/app.js')).default));
  });

  afterEach(async () => { await held.endAll(); });

  afterAll(async () => {
    await closeServer(server);
    if (users.length > 0) await mods.pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [users]);
    await mods.pool.end();
  });

  async function person(): Promise<{ id: string; username: string }> {
    const { userId } = await adminActor(mods.pool);
    users.push(userId);
    const { rows } = await mods.pool.query<{ username: string }>(
      'UPDATE users SET password_hash = $2 WHERE id = $1 RETURNING username', [userId, await bcrypt.hash(PASSWORD, 4)],
    );
    return { id: userId, username: rows[0]!.username };
  }

  async function signIn(username: string): Promise<SignedIn> {
    const res = await fetch(`${base}/api/v1/auth/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password: PASSWORD }),
    });
    expect(res.status).toBe(200);
    const { data } = await res.json() as { data: { accessToken: string } };
    const cookie = res.headers.getSetCookie()[0]!.split(';')[0]!;
    const claims = JSON.parse(Buffer.from(data.accessToken.split('.')[1]!, 'base64url').toString()) as { sessionId: string };
    return { accessToken: data.accessToken, cookie, sessionId: claims.sessionId };
  }

  const signOut = (accessToken: string, cookie: string): Promise<Response> =>
    fetch(`${base}/api/v1/auth/logout`, { method: 'POST', headers: { authorization: `Bearer ${accessToken}`, cookie } });

  const readStatus = async (s: SignedIn): Promise<number> =>
    (await fetch(`${base}/api/v1/channels`, { headers: { authorization: `Bearer ${s.accessToken}` } })).status;

  const renewStatus = async (s: SignedIn): Promise<number> =>
    (await fetch(`${base}/api/v1/auth/refresh`, { method: 'POST', headers: { cookie: s.cookie } })).status;

  it('ends the session: neither the access token nor the refresh token works again, and the sign-out is recorded', async () => {
    const who = await person();
    const session = await signIn(who.username);
    expect(await readStatus(session)).toBe(200);

    expect((await signOut(session.accessToken, session.cookie)).status).toBe(200);

    expect(await readStatus(session)).toBe(401);
    expect(await renewStatus(session)).toBe(401);
    await vi.waitFor(async () => {
      const { rows } = await mods.pool.query(`SELECT 1 FROM audit_log WHERE action = 'USER_LOGOUT' AND user_id = $1`, [who.id]);
      expect(rows).toHaveLength(1);
    }, WAIT);
  });

  it('ends the session of the refresh token the browser sent as well, when another tab signed in since', async () => {
    const who = await person();
    const first = await signIn(who.username);
    const second = await signIn(who.username);

    expect((await signOut(first.accessToken, second.cookie)).status).toBe(200);

    expect(await readStatus(first)).toBe(401);
    expect(await readStatus(second)).toBe(401);
    expect(await renewStatus(second)).toBe(401);
  });

  it('leaves the same person signed in elsewhere', async () => {
    const who = await person();
    const here = await signIn(who.username);
    const elsewhere = await signIn(who.username);

    expect((await signOut(here.accessToken, here.cookie)).status).toBe(200);

    expect(await readStatus(elsewhere)).toBe(200);
  });

  it('does not confirm when a refresh replaced the session while it was being ended', async () => {
    const who = await person();
    const session = await signIn(who.username);
    const refresh = await held.hold('DELETE FROM sessions WHERE id = $1', [session.sessionId]);

    const answer = signOut(session.accessToken, session.cookie);
    await waitForBlocked(mods.pool, 'delete from "sessions"');
    await held.end(refresh, 'COMMIT');

    expect((await answer).status).toBe(401);
  });
});
