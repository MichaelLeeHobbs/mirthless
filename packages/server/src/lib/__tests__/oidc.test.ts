import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { exchange as Exchange } from '@galvanigraph/connectors';
import { startProvider, type ProviderPerson, type TestProvider } from '../../../test/oidc-provider.js';
import { config } from '../../config/index.js';
import { beginSignIn, finishSignIn, issuerNameOf, issuerProblem, providerErrorInfo, providerFailure, type VerifiedIdentity } from '../oidc.js';

const TENANT = '11111111-2222-3333-4444-555555555555';
const ENTRA = `https://login.microsoftonline.com/${TENANT}/v2.0`;
const REDIRECT = 'https://console.example.test/api/v1/auth/oidc/callback';

/** The network: a request to any host arrives at the provider of the test, when there is one. */
const network = vi.hoisted(() => ({ address: null as string | null, sent: [] as Array<{ readonly host: string; readonly guarded: boolean }> }));
vi.mock('@galvanigraph/connectors', async (original) => {
  const real = await original<{ exchange: typeof Exchange }>();
  return {
    ...real,
    exchange: ((request, ...rest) => {
      network.sent.push({ host: request.url.host, guarded: request.lookup !== undefined });
      if (network.address === null) return Promise.reject(new Error('connect ECONNREFUSED'));
      return real.exchange({ ...request, url: new URL(request.url.pathname, network.address) }, ...rest);
    }) satisfies typeof Exchange,
  };
});

function production(): void {
  vi.spyOn(config, 'NODE_ENV', 'get').mockReturnValue('production');
}

describe('the sign-in provider', () => {
  let provider: TestProvider | null = null;

  async function at(issuer: string): Promise<TestProvider> {
    provider = await startProvider(issuer);
    network.address = provider.address;
    return provider;
  }

  async function signedIn(there: TestProvider, person: ProviderPerson): Promise<VerifiedIdentity> {
    const { url, checks } = await beginSignIn(there, REDIRECT, true);
    return finishSignIn(there, new URL(there.signIn(url, person)), checks);
  }

  beforeEach(() => {
    let mode = config.NODE_ENV;
    Object.defineProperty(config, 'NODE_ENV', { configurable: true, get: () => mode, set: (next: typeof mode) => { mode = next; } });
    network.sent.length = 0;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    network.address = null;
    await provider?.close();
    provider = null;
  });

  it.each([
    ['login.example.org', 'an address such as'],
    ['ftp://login.example.org', 'https://'],
    ['https://user:secret@login.example.org', 'cannot hold'],
    ['https://login.example.org/?tenant=1', 'cannot hold'],
    ['https://login.example.org/.well-known/openid-configuration', 'without /.well-known'],
    ['https://login.microsoftonline.com/common/v2.0', 'other organizations'],
    ['https://login.microsoftonline.com/Organizations/v2.0', 'other organizations'],
    ['https://login.microsoftonline.com/consumers/v2.0', 'other organizations'],
    ['https://login.microsoftonline.com/9188040d-6c67-4c5b-b112-36a304b66dad/v2.0', 'other organizations'],
    ['https://login.microsoftonline.com/{tenantid}/v2.0', 'other organizations'],
    ['https://login.microsoftonline.us/', 'other organizations'],
  ])('is not taken from the issuer %s', (issuer, why) => {
    expect(issuerProblem(issuer)).toContain(why);
  });

  it('is taken by https, and in development also by http', () => {
    expect(issuerProblem(ENTRA)).toBeNull();
    expect(issuerProblem('http://127.0.0.1:9000')).toBeNull();
    production();
    expect(issuerProblem(ENTRA)).toBeNull();
    expect(issuerProblem('http://login.example.org')).toContain('https://');
    expect(issuerProblem('https://127.0.0.1')).toContain('loopback');
  });

  it('of Entra names a person by the object id, and a sign-in without one is refused', async () => {
    const entra = await at(ENTRA);

    expect(await signedIn(entra, { sub: 'pairwise', oid: 'the-object-id' })).toMatchObject({ issuer: ENTRA, subject: 'the-object-id' });
    await expect(signedIn(entra, { sub: 'pairwise' })).rejects.toThrow('no usable id');
  });

  it('elsewhere names a person by sub, whatever oid says', async () => {
    const there = await at('https://login.example.org');

    expect(await signedIn(there, { sub: 'the-sub', oid: 'something-else' })).toMatchObject({ subject: 'the-sub', email: null, authenticatedAt: null });
  });

  it('of Entra may be given by a domain of the tenant, and is stored by the name it gives itself', async () => {
    await at(ENTRA);

    expect(await issuerNameOf('https://login.microsoftonline.com/hospital.example/v2.0', 'a-client')).toBe(ENTRA);
  });

  it('of Entra is refused when it names another server, where other people are linked', async () => {
    await at('https://login.example.org');

    await expect(issuerNameOf(ENTRA, 'a-client')).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('is asked in production only by addresses that are looked up and checked', async () => {
    production();
    const there = await at('https://login.example.org');

    await signedIn(there, { sub: 'the-sub' });

    expect(network.sent.length).toBeGreaterThan(2);
    expect(network.sent.every(({ guarded }) => guarded)).toBe(true);
  });

  it('is asked to ask the person each time, unless told not to', async () => {
    const there = await at('https://login.example.org');

    const eachTime = new URL((await beginSignIn(there, REDIRECT, true)).url).searchParams;
    expect([eachTime.get('prompt'), eachTime.get('max_age')]).toEqual(['login', '0']);
    expect(new URL((await beginSignIn(there, REDIRECT, false)).url).searchParams.has('prompt')).toBe(false);
  });

  it('is asked once for what it is, also while it is away', async () => {
    const away = { issuer: 'https://away.example.org', clientId: 'a-client', clientSecret: 'a-secret' };

    for (let i = 0; i < 3; i += 1) {
      const failure = await beginSignIn(away, REDIRECT, true).then(() => null, (err: unknown) => err);
      expect(providerFailure(failure)).toEqual({ unavailable: true, code: null });
    }

    expect(network.sent).toHaveLength(1);
  });

  it('that lists no way to send the client secret gets it in the header, as the standard says', async () => {
    const there = await at('https://login.example.org');
    there.wrong.basicOnly = true;

    expect(await signedIn(there, { sub: 'the-sub' })).toMatchObject({ subject: 'the-sub' });
  });

  it('that cannot be reached is logged, and at the settings shown, with why', async () => {
    const failure = await issuerNameOf('https://away.example.org', 'a-client').then(() => null, (err: unknown) => err);

    expect(failure).toMatchObject({ code: 'UNAVAILABLE', message: expect.stringContaining('connect ECONNREFUSED') as unknown });
    expect(providerErrorInfo(failure)['causes']).toContain('connect ECONNREFUSED');
  });

  it('whose answer is no JSON is logged without a word of it', async () => {
    const there = await at('https://login.example.org');
    there.wrong.text = '{"id_token":"a-token"';

    const failure = await issuerNameOf(there.issuer, 'a-client').then(() => null, (err: unknown) => err);

    expect(JSON.stringify([failure instanceof Error ? failure.message : '', providerErrorInfo(failure)])).toMatch(/^(?!.*a-token).*is not JSON/);
  });

  it('that refuses the client secret is told apart by its code', async () => {
    const there = await at('https://login.example.org');
    const wrong = { issuer: there.issuer, clientId: there.clientId, clientSecret: 'expired' };
    const { url, checks } = await beginSignIn(wrong, REDIRECT, true);

    const failure = await finishSignIn(wrong, new URL(there.signIn(url, { sub: 'the-sub' })), checks).then(() => null, (err: unknown) => err);

    expect(providerFailure(failure)).toEqual({ unavailable: false, code: 'invalid_client' });
  });
});
