// Signing in at an OpenID Connect provider (D-633): real requests and signatures against a provider in this process.
// Needs CONTENT_ENCRYPTION_KEY.

import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { LinkedIdentities, SingleSignOnView, UpdateSingleSignOnInput } from '@galvanigraph/core-models';
import { startProvider, type ProviderPerson, type TestProvider } from '../oidc-provider.js';
import { apiCall, closeServer, describeIntegration, heldTransactions, issueKey, listen, loadServerModules, signInByPassword, userWithRole, waitForBlocked, type ApiAnswer, type ServerModules, type TestUser } from './_setup.js';

interface Finished {
  readonly location: string;
  readonly cookies: ReadonlyMap<string, string>;
}

describeIntegration('single sign-on (real Postgres, a provider in the test)', () => {
  let mods: ServerModules;
  let provider: TestProvider;
  let server: Server;
  let base: string;
  let admin: TestUser;
  const users: string[] = [];
  const held = heldTransactions(() => mods.pool);

  async function person(role: string | null = 'viewer'): Promise<TestUser> {
    const made = await userWithRole(mods.pool, role, null);
    users.push(made.id);
    return made;
  }

  const call = <T = unknown>(who: Pick<TestUser, 'token'>, method: string, path: string, body?: unknown): Promise<ApiAnswer<T>> => apiCall<T>(base, who.token, method, path, body);

  const settings = (over: Partial<UpdateSingleSignOnInput> = {}): UpdateSingleSignOnInput => ({
    enabled: true, label: 'Hospital account', issuer: provider.issuer, clientId: provider.clientId, clientSecret: provider.clientSecret, allowedDomains: [], askEachTime: true, ...over,
  });
  const save = (over: Partial<UpdateSingleSignOnInput> = {}, who: TestUser = admin): Promise<ApiAnswer<SingleSignOnView>> => call(who, 'PUT', '/single-sign-on', settings(over));

  async function linked(role: string | null = 'viewer'): Promise<TestUser & { readonly sub: string }> {
    const user = await person(role);
    const sub = `sub-${randomUUID()}`;
    expect((await call(admin, 'POST', `/users/${user.id}/identities`, { issuer: provider.issuer, subject: sub })).status).toBe(204);
    // Only what a single sign-on opens is counted.
    await mods.pool.query('DELETE FROM sessions WHERE user_id = $1', [user.id]);
    return { ...user, sub };
  }

  function cookiesOf(res: Response): Map<string, string> {
    return new Map(res.headers.getSetCookie().map((line) => { const [pair = ''] = line.split(';'); const at = pair.indexOf('='); return [pair.slice(0, at), pair.slice(at + 1)] as const; }));
  }

  async function start(): Promise<{ readonly url: string; readonly checks: string }> {
    const res = await fetch(`${base}/api/v1/auth/oidc/start`, { method: 'POST' });
    expect(res.status).toBe(200);
    const { data } = await res.json() as { data: { url: string } };
    return { url: data.url, checks: cookiesOf(res).get('sso-checks') ?? '' };
  }

  /** The browser comes back to the address of the console, which hands the request to this server. */
  async function comeBack(address: string, checks: string | null): Promise<Finished> {
    const { pathname, search } = new URL(address);
    const res = await fetch(`${base}${pathname}${search}`, { redirect: 'manual', headers: checks === null ? {} : { cookie: `sso-checks=${checks}` } });
    expect(res.status).toBe(303);
    return { location: res.headers.get('location') ?? '', cookies: cookiesOf(res) };
  }

  async function signIn(who: ProviderPerson): Promise<Finished> {
    const { url, checks } = await start();
    return comeBack(provider.signIn(url, who), checks);
  }

  const refusedAs = (why: string): string => `http://localhost:5173/login?sso=${why}`;
  const SIGNED_IN = 'http://localhost:5173/signed-in';

  async function sessionsOf(id: string): Promise<ReadonlyArray<{ checked_at: Date | null }>> {
    return (await mods.pool.query<{ checked_at: Date | null }>('SELECT checked_at FROM sessions WHERE user_id = $1', [id])).rows;
  }

  /** What the page of a check is told, and of which one. */
  function told({ location }: Finished): { readonly outcome: string | null; readonly check: string | null } {
    const { origin, pathname, searchParams } = new URL(location);
    expect(origin + pathname).toBe('http://localhost:5173/identity-checked');
    return { outcome: searchParams.get('outcome'), check: searchParams.get('check') };
  }
  const now = (): number => Math.floor(Date.now() / 1000);

  /** An administrator with a link, whose session has no recent check. */
  async function unchecked(): Promise<TestUser & { readonly sub: string }> {
    const user = await person('admin');
    const sub = `sub-${randomUUID()}`;
    expect((await call(admin, 'POST', `/users/${user.id}/identities`, { issuer: provider.issuer, subject: sub })).status).toBe(204);
    await mods.pool.query('UPDATE sessions SET checked_at = NULL WHERE user_id = $1', [user.id]);
    return { ...user, sub };
  }

  async function startCheck(who: TestUser): Promise<{ readonly id: string; readonly url: string; readonly checks: string }> {
    const res = await fetch(`${base}/api/v1/auth/oidc/check`, { method: 'POST', headers: { authorization: `Bearer ${who.token}` } });
    expect(res.status).toBe(200);
    const { data } = await res.json() as { data: { id: string; url: string } };
    return { ...data, checks: cookiesOf(res).get('sso-checks') ?? '' };
  }

  async function check(who: TestUser, as: ProviderPerson): Promise<Finished> {
    const { url, checks } = await startCheck(who);
    return comeBack(provider.signIn(url, as), checks);
  }

  async function checksRecorded(who: TestUser): Promise<ReadonlyArray<{ action: string; reason: string | null }>> {
    const read = async (): Promise<Array<{ action: string; reason: string | null }>> => (await mods.pool.query<{ action: string; reason: string | null }>(
      `SELECT action, attributes->>'reason' AS reason FROM audit_log WHERE user_id = $1 AND action LIKE 'REAUTHENTICAT%' AND attributes->>'method' = 'oidc' ORDER BY id`, [who.id])).rows;
    await expect.poll(async () => (await read()).length).toBeGreaterThan(0);
    return read();
  }

  /** Sign-ins are recorded after the answer. */
  async function recorded(subject: string): Promise<{ readonly action: string; readonly user_id: string | null; readonly reason: string | null }> {
    const read = async (): Promise<Array<{ action: string; user_id: string | null; reason: string | null }>> => (await mods.pool.query<{ action: string; user_id: string | null; reason: string | null }>(
      `SELECT action, user_id, attributes->>'reason' AS reason FROM audit_log WHERE attributes->>'subject' = $1 AND action LIKE 'USER_LOGIN%' AND attributes->>'method' = 'oidc' ORDER BY id DESC`, [subject])).rows;
    await expect.poll(async () => (await read()).length).toBeGreaterThan(0);
    return (await read())[0]!;
  }

  beforeAll(async () => {
    process.env['API_RATE_LIMIT_MAX'] = '1000000';
    mods = await loadServerModules();
    provider = await startProvider();
    ({ server, base } = await listen((await import('../../src/app.js')).default));
    admin = await person('admin');
  });

  beforeEach(async () => {
    for (const key of Object.keys(provider.wrong) as Array<keyof typeof provider.wrong>) delete provider.wrong[key];
    const saved = await save();
    expect(saved.json.error).toBeUndefined();
  });

  afterEach(async () => { await held.endAll(); });

  afterAll(async () => {
    await closeServer(server);
    await provider.close();
    await mods.pool.query('DELETE FROM single_sign_on_settings');
    await mods.pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [users]);
    await mods.pool.end();
  });

  it('signs the linked person in, with a refresh cookie that works, and records it', async () => {
    const user = await linked();

    const finished = await signIn({ sub: user.sub });

    expect(finished.location).toBe(SIGNED_IN);
    expect(finished.cookies.get('sso-checks')).toBe('');
    const refreshed = await fetch(`${base}/api/v1/auth/refresh`, { method: 'POST', headers: { cookie: `refreshToken=${finished.cookies.get('refreshToken') ?? ''}` } });
    expect((await refreshed.json() as { data: { user: { id: string } } }).data.user.id).toBe(user.id);
    expect(await recorded(user.sub)).toEqual({ action: 'USER_LOGIN', user_id: user.id, reason: null });
  });

  it('counts as a recent check from the time the provider asked the person, and not at all when it does not say or its clock is far ahead', async () => {
    const user = await linked();
    const asked = Math.floor(Date.now() / 1000) - 120;

    for (const claims of [{}, { auth_time: asked + 240 }]) {
      await signIn({ sub: user.sub, ...claims });
      expect(await sessionsOf(user.id)).toEqual([{ checked_at: null }]);
      await mods.pool.query('DELETE FROM sessions WHERE user_id = $1', [user.id]);
    }
    await signIn({ sub: user.sub, auth_time: asked });
    expect(await sessionsOf(user.id)).toEqual([{ checked_at: new Date(asked * 1000) }]);
  });

  it('refuses an identity that is not linked, also with the email and name of an account, and tells the person their id', async () => {
    const user = await person();
    const { rows } = await mods.pool.query<{ email: string; username: string }>('SELECT email, username FROM users WHERE id = $1', [user.id]);
    const sub = `sub-${randomUUID()}`;

    const finished = await signIn({ sub, email: rows[0]!.email, email_verified: true, preferred_username: rows[0]!.username });

    expect(finished.location).toBe(refusedAs('unknown'));
    expect(finished.cookies.has('refreshToken')).toBe(false);
    expect(await recorded(sub)).toMatchObject({ action: 'USER_LOGIN_FAILED', reason: 'unknown_identity' });
    const shown = await fetch(`${base}/api/v1/auth/oidc/identity`, { headers: { cookie: `sso-unknown=${finished.cookies.get('sso-unknown') ?? ''}` } });
    expect(await shown.json()).toEqual({ success: true, data: { issuer: provider.issuer, subject: sub } });
    const altered = await fetch(`${base}/api/v1/auth/oidc/identity`, { headers: { cookie: `sso-unknown=x${finished.cookies.get('sso-unknown') ?? ''}` } });
    expect(await altered.json()).toEqual({ success: true, data: null });
  });

  it('refuses a disabled account', async () => {
    const user = await linked();
    await mods.pool.query('UPDATE users SET enabled = false WHERE id = $1', [user.id]);

    expect((await signIn({ sub: user.sub })).location).toBe(refusedAs('refused'));
    expect(await sessionsOf(user.id)).toEqual([]);
    expect(await recorded(user.sub)).toEqual({ action: 'USER_LOGIN_FAILED', user_id: user.id, reason: 'account_disabled' });
  });

  it('lets a person in whose password is locked, and leaves the lock', async () => {
    const user = await linked();
    await mods.pool.query(`UPDATE users SET failed_login_attempts = 5, locked_until = now() + interval '10 minutes' WHERE id = $1`, [user.id]);

    expect((await signIn({ sub: user.sub })).location).toBe(SIGNED_IN);
    const { rows } = await mods.pool.query<{ attempts: number; locked: boolean }>('SELECT failed_login_attempts AS attempts, locked_until > now() AS locked FROM users WHERE id = $1', [user.id]);
    expect(rows[0]).toEqual({ attempts: 5, locked: true });
  });

  const past = Math.floor(Date.now() / 1000) - 3600;
  it.each([
    ['is signed with a key the provider does not publish', { otherKey: true }],
    ['is of another issuer', { claims: { iss: 'http://127.0.0.1:1' } }],
    ['is meant for another application', { claims: { aud: 'another-application' } }],
    ['has expired', { claims: { iat: past, exp: past + 60 } }],
    ['is for another sign-in', { claims: { nonce: 'of-another-sign-in' } }],
  ])('refuses an answer that %s', async (_what, wrong) => {
    const user = await linked();
    Object.assign(provider.wrong, wrong);

    expect((await signIn({ sub: user.sub })).location).toBe(refusedAs('failed'));
    expect(await sessionsOf(user.id)).toEqual([]);
  });

  it('refuses an answer in a browser that did not start the sign-in, or started another, and one that was used', async () => {
    const user = await linked();
    const theirs = await start();
    const other = await start();
    const answer = provider.signIn(theirs.url, { sub: user.sub });

    expect((await comeBack(answer, null)).location).toBe(refusedAs('failed'));
    expect((await comeBack(answer, other.checks)).location).toBe(refusedAs('failed'));
    expect(await sessionsOf(user.id)).toEqual([]);
    expect((await comeBack(answer, theirs.checks)).location).toBe(SIGNED_IN);
    expect((await comeBack(answer, theirs.checks)).location).toBe(refusedAs('failed'));
    expect(await sessionsOf(user.id)).toHaveLength(1);
  });

  it.each([
    ['of a listed domain, whatever its case', { email: 'pat@HOSPITAL.example' }, 'in'],
    ['of another domain that ends in it', { email: 'pat@not-hospital.example' }, 'refused'],
    ['that the provider did not verify', { email: 'pat@hospital.example', email_verified: false }, 'refused'],
    ['that is missing', {}, 'refused'],
  ])('with a list of domains, looks at an email address %s', async (_what, claims, outcome) => {
    await save({ allowedDomains: ['hospital.example'] });
    const user = await linked();

    expect((await signIn({ sub: user.sub, ...claims })).location).toBe(outcome === 'in' ? SIGNED_IN : refusedAs(outcome));
    expect(await sessionsOf(user.id)).toHaveLength(outcome === 'in' ? 1 : 0);
  });

  it('gives no session through a link that is removed while the person signs in', async () => {
    const user = await linked();
    const removing = await held.hold('SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE', [user.id]);
    await removing.query('DELETE FROM user_identities WHERE user_id = $1', [user.id]);

    const signingIn = signIn({ sub: user.sub });
    await waitForBlocked(mods.pool, 'select "id", "enabled"');
    await held.end(removing, 'COMMIT');

    expect((await signingIn).location).toBe(refusedAs('unknown'));
    expect(await sessionsOf(user.id)).toEqual([]);
  });

  const PASSWORD = 'Correct-horse-1';

  const resetPassword = async (id: string): Promise<void> => { expect((await call(admin, 'POST', `/users/${id}/password`, { newPassword: 'Reset-horse-2' })).status).toBe(204); };

  it.each([
    ['their password was reset', ({ id }: TestUser) => resetPassword(id), 0],
    ['they changed their password in another session, which stays', async ({ id }: TestUser) => {
      const answer = await call(await signInByPassword(mods.pool, base, id, PASSWORD), 'POST', '/users/me/password', { currentPassword: PASSWORD, newPassword: 'Another-horse-3' });
      expect(answer.json.error).toBeUndefined();
    }, 1],
    ['their account was disabled and enabled again', async ({ id }: TestUser) => {
      for (const enabled of [false, true]) expect((await call(admin, 'PUT', `/users/${id}`, { enabled })).status).toBe(200);
    }, 0],
    ['their link was removed and made again', async ({ id, sub }: TestUser & { readonly sub: string }) => {
      const { rows } = await mods.pool.query<{ id: string }>('SELECT id FROM user_identities WHERE user_id = $1', [id]);
      expect((await call(admin, 'DELETE', `/users/${id}/identities/${rows[0]!.id}`)).status).toBe(204);
      expect((await call(admin, 'POST', `/users/${id}/identities`, { issuer: provider.issuer, subject: sub })).status).toBe(204);
    }, 0],
  ])('AUTH-CUT-12: refuses a sign-in that began before %s, and takes one that begins right after', async (_what, endSessions, kept) => {
    const user = await linked();
    const { url, checks } = await start();

    await endSessions(user);
    const after = await start();

    expect((await comeBack(provider.signIn(url, { sub: user.sub }), checks)).location).toBe(refusedAs('ended'));
    expect(await sessionsOf(user.id)).toHaveLength(kept);
    expect(await recorded(user.sub)).toEqual({ action: 'USER_LOGIN_FAILED', user_id: user.id, reason: 'sessions_ended' });
    expect((await comeBack(provider.signIn(after.url, { sub: user.sub }), after.checks)).location).toBe(SIGNED_IN);
    expect(await sessionsOf(user.id)).toHaveLength(kept + 1);
  });

  it('AUTH-CUT-12: refuses a sign-in that is being finished while their sessions are ended', async () => {
    const user = await linked();
    const { url, checks } = await start();
    const ending = await held.hold('SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE', [user.id]);
    await ending.query(`UPDATE users SET sessions_ended_mark = nextval('sign_in_marks') WHERE id = $1`, [user.id]);

    const signingIn = comeBack(provider.signIn(url, { sub: user.sub }), checks);
    await waitForBlocked(mods.pool, 'select "id", "enabled"');
    await held.end(ending, 'COMMIT');

    expect((await signingIn).location).toBe(refusedAs('ended'));
    expect(await sessionsOf(user.id)).toEqual([]);
  });

  it('goes on with a sign-in when the person signs out elsewhere, or someone else\'s sessions are ended', async () => {
    const user = await linked();
    const elsewhere = await signInByPassword(mods.pool, base, user.id, PASSWORD);
    const { url, checks } = await start();

    expect((await call(elsewhere, 'POST', '/auth/logout')).status).toBe(200);
    await resetPassword((await person()).id);

    expect((await comeBack(provider.signIn(url, { sub: user.sub }), checks)).location).toBe(SIGNED_IN);
  });

  it('says so when the provider is away, and when single sign-on is off', async () => {
    const user = await linked();
    const { url, checks } = await start();
    const answer = provider.signIn(url, { sub: user.sub });
    provider.wrong.away = true;
    expect((await comeBack(answer, checks)).location).toBe(refusedAs('unavailable'));

    expect((await save({ enabled: false, clientSecret: undefined })).status).toBe(200);
    expect((await fetch(`${base}/api/v1/auth/oidc/start`, { method: 'POST' })).status).toBe(404);
    expect(await (await fetch(`${base}/api/v1/auth/methods`)).json()).toEqual({ success: true, data: { singleSignOn: null } });
    expect((await comeBack(answer, checks)).location).toBe(refusedAs('failed'));
  });

  it('lets someone who confirms at the provider make a change that needs it, and opens no session for that', async () => {
    const user = await unchecked();
    const target = await person();
    const promote = (): Promise<ApiAnswer<unknown>> => call(user, 'PUT', `/users/${target.id}`, { role: 'developer' });
    expect((await promote()).json.error?.code).toBe('REAUTH_REQUIRED');
    const { id, url, checks } = await startCheck(user);
    expect(new URL(url).searchParams.get('max_age')).toBe('0');
    const asked = now() - 20;
    const answer = provider.signIn(url, { sub: user.sub, auth_time: asked });

    const finished = await comeBack(answer, checks);

    expect(told(finished)).toEqual({ outcome: 'confirmed', check: id });
    expect(finished.cookies.has('refreshToken')).toBe(false);
    expect(await sessionsOf(user.id)).toEqual([{ checked_at: new Date(asked * 1000) }]);
    expect((await promote()).status).toBe(200);
    expect(await checksRecorded(user)).toEqual([{ action: 'REAUTHENTICATED', reason: null }]);
    expect(told(await comeBack(answer, checks)).outcome).toBe('failed');
  });

  it('tells the page of a check, and not the sign-in page, when it comes back without its cookie or with that of a sign-in', async () => {
    const user = await unchecked();
    const unstarted = async (): Promise<number> => (await mods.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM audit_log WHERE action = 'REAUTHENTICATION_FAILED' AND attributes->>'reason' = 'not_started_here'`)).rows[0]!.n;
    const before = await unstarted();
    const { id, url } = await startCheck(user);
    const other = await start();

    for (const cookie of [null, other.checks]) {
      expect(told(await comeBack(provider.signIn(url, { sub: user.sub, auth_time: now() }), cookie))).toEqual({ outcome: 'failed', check: id });
    }

    await expect.poll(unstarted).toBe(before + 2);
    expect(await sessionsOf(user.id)).toEqual([{ checked_at: null }]);
  });

  it('opens no session for a sign-in that comes back with the cookie of a check', async () => {
    const user = await unchecked();
    const { url } = await start();
    const { checks } = await startCheck(user);
    expect((await comeBack(provider.signIn(url, { sub: user.sub, auth_time: now() }), checks)).location).toBe(refusedAs('failed'));
    expect(await sessionsOf(user.id)).toEqual([{ checked_at: null }]);
  });

  it('does not take it when the person needed more than 5 minutes there', async () => {
    const user = await unchecked();
    const { url, checks } = await startCheck(user);
    const answer = provider.signIn(url, { sub: user.sub, auth_time: now() });
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 5.5 * 60 * 1000 });
    try {
      expect(told(await comeBack(answer, checks)).outcome).toBe('failed');
    } finally {
      vi.useRealTimers();
    }
    expect(await checksRecorded(user)).toEqual([{ action: 'REAUTHENTICATION_FAILED', reason: 'took_too_long' }]);
    expect(await sessionsOf(user.id)).toEqual([{ checked_at: null }]);
  });

  it('keeps a later confirmation by password that was made meanwhile', async () => {
    const user = await unchecked();
    const { url, checks } = await startCheck(user);
    await mods.pool.query(`UPDATE sessions SET checked_at = now() + interval '10 seconds' WHERE user_id = $1`, [user.id]);
    const later = await sessionsOf(user.id);
    expect(told(await comeBack(provider.signIn(url, { sub: user.sub, auth_time: now() }), checks)).outcome).toBe('confirmed');
    expect(await sessionsOf(user.id)).toEqual(later);
  });

  it.each([
    ['as someone else, who has an account too', async () => ({ sub: (await linked()).sub, auth_time: now() }), 'other_person', 'other_person'],
    ['and the provider does not say when it asked them', () => Promise.resolve({}), 'not_asked', 'no_auth_time'],
    ['and the provider answers from before', () => Promise.resolve({ auth_time: now() - 120 }), 'not_asked', 'not_asked_now'],
    ['and the clock of the provider is far ahead', () => Promise.resolve({ auth_time: now() + 120 }), 'not_asked', 'auth_time_ahead'],
    ['and the provider sends milliseconds', () => Promise.resolve({ auth_time: Date.now() }), 'not_asked', 'auth_time_ahead'],
  ])('does not take it when they sign in there %s', async (_how, claims, outcome, reason) => {
    const user = await unchecked();

    expect(told(await check(user, { sub: user.sub, ...await claims() })).outcome).toBe(outcome);

    expect(await sessionsOf(user.id)).toEqual([{ checked_at: null }]);
    expect(await checksRecorded(user)).toEqual([{ action: 'REAUTHENTICATION_FAILED', reason }]);
  });

  it.each([
    ['their session was renewed', 'UPDATE sessions SET id = gen_random_uuid() WHERE user_id = $1', 'session_ended'],
    ['their account was disabled', 'UPDATE users SET enabled = false WHERE id = $1', 'refused'],
    ['their link was removed', 'DELETE FROM user_identities WHERE user_id = $1', 'other_person'],
  ])('does not take it when %s meanwhile', async (_what, change, outcome) => {
    const user = await unchecked();
    const { url, checks } = await startCheck(user);
    await mods.pool.query(change, [user.id]);

    expect(told(await comeBack(provider.signIn(url, { sub: user.sub, auth_time: now() }), checks)).outcome).toBe(outcome);
    expect(await sessionsOf(user.id)).toEqual([{ checked_at: null }]);
  });

  it('starts a check only for someone who is linked, and not for an API key', async () => {
    const user = await person('admin');
    expect((await call(user, 'POST', '/auth/oidc/check')).json.error).toMatchObject({ code: 'CONFLICT' });
    const key = await issueKey(base, user, ['channels:read']);
    try {
      expect((await call({ token: key.token }, 'POST', '/auth/oidc/check')).status).toBe(403);
    } finally {
      await mods.pool.query('DELETE FROM users WHERE id IN (SELECT user_id FROM api_keys WHERE issued_by = $1)', [user.id]);
      await mods.pool.query('DELETE FROM roles WHERE key_role AND NOT EXISTS (SELECT 1 FROM assignments a WHERE a.role_id = roles.id)');
    }
    await save({ enabled: false });
    expect((await call(user, 'POST', '/auth/oidc/check')).status).toBe(404);
  });

  it('makes an account without a password, which signs in and confirms at the provider only', async () => {
    const name = `itest-user-${randomUUID().slice(0, 8)}`;
    const sub = `sub-${randomUUID()}`;
    const wanted = { username: name, email: `${name}@example.test`, role: 'admin' };
    const made = await call<{ id: string; hasPassword: boolean }>(admin, 'POST', '/users', { ...wanted, link: { issuer: provider.issuer, subject: sub } });
    expect(made.json.error).toBeUndefined();
    const { id, hasPassword } = made.json.data!;
    users.push(id);
    expect(hasPassword).toBe(false);

    const login = (password: string): Promise<Response> => fetch(`${base}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: name, password }) });
    for (const guess of ['!', 'Admin123!', 'a', 'b', 'c', 'd']) expect((await login(guess)).status).toBe(401);
    const { rows } = await mods.pool.query('SELECT failed_login_attempts AS attempts, locked_until AS locked FROM users WHERE id = $1', [id]);
    expect(rows).toEqual([{ attempts: 0, locked: null }]);

    const finished = await signIn({ sub });
    expect(finished.location).toBe(SIGNED_IN);
    const refreshed = await fetch(`${base}/api/v1/auth/refresh`, { method: 'POST', headers: { cookie: `refreshToken=${finished.cookies.get('refreshToken') ?? ''}` } });
    const who = { id, token: (await refreshed.json() as { data: { accessToken: string } }).data.accessToken };
    expect((await call(who, 'GET', '/auth/reauthenticate')).json.data).toEqual({ password: false, singleSignOn: { label: 'Hospital account' } });
    expect((await call(who, 'POST', '/auth/reauthenticate', { password: '!' })).json.error).toMatchObject({ code: 'CONFLICT' });
    expect((await call(who, 'POST', '/users/me/password', { currentPassword: '!', newPassword: 'Another-horse-7' })).status).toBe(409);
    expect(told(await check(who, { sub, auth_time: now() })).outcome).toBe('confirmed');
    expect((await call(who, 'POST', `/users/${admin.id}/identities`, { issuer: 'https://nowhere.example', subject: 'a-sub' })).json.error?.code).toBe('CONFLICT');

    expect((await call(admin, 'POST', `/users/${id}/password`, { newPassword: 'Given-horse-7' })).json.error).toBeUndefined();
    expect((await login('Given-horse-7')).status).toBe(200);
    expect((await signIn({ sub })).location).toBe(SIGNED_IN);
  });

  it('leaves no account behind when its link cannot be made', async () => {
    const user = await linked();
    const name = `itest-user-${randomUUID().slice(0, 8)}`;

    const refused = await call(admin, 'POST', '/users', { username: name, email: `${name}@example.test`, role: 'viewer', link: { issuer: provider.issuer, subject: user.sub } });

    expect(refused.json.error).toMatchObject({ code: 'CONFLICT', message: expect.stringContaining('another account') as unknown });
    expect((await mods.pool.query('SELECT 1 FROM users WHERE username = $1', [name])).rows).toEqual([]);
  });

  it('stores the client secret encrypted, shows it to nobody, and keeps it only for its own issuer', async () => {
    const read = await call<SingleSignOnView>(admin, 'GET', '/single-sign-on');
    const { rows: [row] } = await mods.pool.query<{ client_secret: string }>('SELECT client_secret FROM single_sign_on_settings');
    const { rows: [audit] } = await mods.pool.query<{ attributes: unknown }>(`SELECT attributes FROM audit_log WHERE action = 'SINGLE_SIGN_ON_CHANGED' ORDER BY id DESC LIMIT 1`);

    expect(read.json.data).toMatchObject({ hasClientSecret: true, redirectUri: 'http://localhost:5173/api/v1/auth/oidc/callback' });
    for (const shown of [read.json, row, audit]) expect(JSON.stringify(shown)).not.toContain(provider.clientSecret);
    expect(audit?.attributes).toMatchObject({ clientSecret: 'replaced', after: { issuer: provider.issuer } });

    const other = await startProvider();
    try {
      expect((await save({ issuer: other.issuer, clientSecret: undefined })).json.error?.message).toContain('none is stored for this issuer');
      expect((await save({ issuer: other.issuer, clientSecret: undefined, enabled: false })).json.data).toMatchObject({ hasClientSecret: false });
    } finally {
      await other.close();
    }
  });

  it('takes settings only from a person who confirmed lately who they are, and only for a provider that is there', async () => {
    const late = await person('admin');
    await mods.pool.query(`UPDATE sessions SET checked_at = now() - interval '6 minutes' WHERE user_id = $1`, [late.id]);
    expect((await save({}, late)).json.error?.code).toBe('REAUTH_REQUIRED');

    provider.wrong.issuer = 'http://127.0.0.1:1';
    expect((await save()).json.error).toMatchObject({ code: 'INVALID_INPUT' });
    provider.wrong.away = true;
    expect((await save()).json.error).toMatchObject({ code: 'UNAVAILABLE' });
    expect((await call<SingleSignOnView>(admin, 'GET', '/single-sign-on')).json.data).toMatchObject({ enabled: true, issuer: provider.issuer });
  });

  it('makes a link only for an identity and an account that have none, never one\'s own, and not for someone with more access', async () => {
    const user = await linked();
    const other = await person();
    const link = (who: TestUser, id: string, subject: string): Promise<ApiAnswer<unknown>> => call(who, 'POST', `/users/${id}/identities`, { issuer: provider.issuer, subject });

    expect((await link(admin, other.id, user.sub)).json.error).toMatchObject({ code: 'CONFLICT', message: expect.stringContaining('another account') as unknown });
    expect((await link(admin, user.id, 'another-sub')).json.error).toMatchObject({ code: 'CONFLICT', message: expect.stringContaining('already') as unknown });
    expect((await link(admin, admin.id, 'my-own-sub')).json.error?.code).toBe('SELF_ACTION');
    expect((await link(other, user.id, 'a-sub')).status).toBe(403);
    const forAnHour = await person('admin');
    await mods.pool.query(`UPDATE assignments SET expires_at = now() + interval '1 hour' WHERE user_id = $1`, [forAnHour.id]);
    expect((await link(forAnHour, other.id, 'a-sub')).json.error).toMatchObject({ code: 'FORBIDDEN', message: expect.stringContaining('link a single sign-on') as unknown });

    const { rows: [role] } = await mods.pool.query<{ id: string }>(`INSERT INTO roles (name) VALUES ($1) RETURNING id`, [`itest-helpdesk-${randomUUID().slice(0, 8)}`]);
    try {
      await mods.pool.query(`INSERT INTO role_permissions (role_id, permission) VALUES ($1, 'users:read'), ($1, 'users:write')`, [role!.id]);
      const helper = await person(null);
      await mods.pool.query('INSERT INTO assignments (user_id, role_id, all_channels) VALUES ($1, $2, true)', [helper.id, role!.id]);
      const second = await person('admin');
      expect((await link(helper, second.id, 'a-sub')).status).toBe(403);
      await mods.pool.query('DELETE FROM assignments WHERE role_id = $1', [role!.id]);
    } finally {
      await mods.pool.query('DELETE FROM roles WHERE id = $1', [role!.id]);
    }
  });

  it('makes a link only at the provider that its maker was shown', async () => {
    const user = await person();
    const path = `/users/${user.id}/identities`;
    expect((await call<LinkedIdentities>(admin, 'GET', path)).json.data).toEqual({ issuer: provider.issuer, links: [] });
    const other = await startProvider();
    try {
      expect((await save({ issuer: other.issuer })).status).toBe(200);
      expect((await call(admin, 'POST', path, { issuer: provider.issuer, subject: 'a-sub' })).json.error).toMatchObject({ code: 'CONFLICT', message: expect.stringContaining(other.issuer) as unknown });
      expect((await call<LinkedIdentities>(admin, 'GET', path)).json.data).toEqual({ issuer: other.issuer, links: [] });
    } finally {
      await other.close();
    }
    expect((await save({ enabled: false })).status).toBe(200);
    expect((await call<LinkedIdentities>(admin, 'GET', path)).json.data).toEqual({ issuer: null, links: [] });
  });

  it('records an answer that comes to a browser which did not start the sign-in', async () => {
    const read = async (): Promise<number> => (await mods.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM audit_log WHERE action = 'USER_LOGIN_FAILED' AND attributes->>'reason' = 'not_started_here'`)).rows[0]!.n;
    const before = await read();
    const { url } = await start();
    await comeBack(provider.signIn(url, { sub: 'a-sub' }), null);
    await expect.poll(read).toBeGreaterThan(before);
  });

  it('can be turned off with an issuer that is not taken any more', async () => {
    await mods.pool.query(`UPDATE single_sign_on_settings SET issuer = 'ftp://old.example'`);
    expect((await save({ issuer: 'ftp://old.example', clientSecret: undefined, enabled: false })).status).toBe(200);
    expect((await save({ issuer: 'ftp://old.example' })).json.error?.code).toBe('INVALID_INPUT');
  });

  it('ends the person\'s sessions with the link, and records who made and removed it', async () => {
    const user = await linked();
    await signIn({ sub: user.sub });
    const links = await call<LinkedIdentities>(admin, 'GET', `/users/${user.id}/identities`);
    const [link] = links.json.data?.links ?? [];
    expect(link).toMatchObject({ issuer: provider.issuer, subject: user.sub, linkedBy: expect.stringContaining('itest-user-') as unknown });

    expect((await call(admin, 'DELETE', `/users/${user.id}/identities/${link!.id}`)).status).toBe(204);

    expect(await sessionsOf(user.id)).toEqual([]);
    expect((await signIn({ sub: user.sub })).location).toBe(refusedAs('unknown'));
    const { rows } = await mods.pool.query<{ action: string; user_id: string }>(`SELECT action, user_id FROM audit_log WHERE attributes->>'targetUserId' = $1 AND action LIKE 'IDENTITY%' ORDER BY id`, [user.id]);
    expect(rows).toEqual([{ action: 'IDENTITY_LINKED', user_id: admin.id }, { action: 'IDENTITY_UNLINKED', user_id: admin.id }]);
  });
});
