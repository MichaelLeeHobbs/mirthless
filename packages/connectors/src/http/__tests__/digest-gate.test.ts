// Whether an HTTP source lets a request with Digest sign-in in (D-652).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { digestResponse, readAuthHeader } from '../digest.js';
import { DigestGate, type DigestGateConfig } from '../digest-gate.js';

const CONFIG: DigestGateConfig = { username: 'lab', password: 's3cret', realm: 'LIS', algorithm: 'MD5' };

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

function nonceOf(gate: DigestGate): string {
  return readAuthHeader(gate.challenge(false))[0]?.params.get('nonce') ?? '';
}

interface Signed {
  readonly login?: { readonly username: string; readonly password: string };
  readonly count?: string;
  readonly qop?: 'auth' | 'auth-int' | undefined;
  readonly signs?: Readonly<{ method?: string; uri?: string; realm?: string; algorithm?: string }>;
  /** Written over what was signed. */
  readonly says?: Readonly<Record<string, string>>;
}

function authorization(nonce: string, { login = CONFIG, count = '00000001', signs = {}, says = {}, ...rest }: Signed = {}): string {
  const qop = 'qop' in rest ? rest.qop : 'auth';
  const { method = 'POST', uri = '/in?a=1', realm = 'LIS', algorithm = 'MD5' } = signs;
  const response = digestResponse(login, method, { algorithm, realm, nonce, uri, qop, count, clientNonce: 'c' }) ?? '';
  const params = { username: login.username, realm, nonce, uri, response, ...(qop && { qop, nc: count, cnonce: 'c' }), ...says };
  return `Digest ${Object.entries(params).map(([name, value]) => `${name}="${value}"`).join(', ')}`;
}

const check = (gate: DigestGate, header: string | undefined): string => gate.check({ method: 'POST', target: '/in?a=1', authorization: header });

describe('DigestGate', () => {
  it('asks for a sign-in with a nonce that nobody can foresee or make', () => {
    const gate = new DigestGate(CONFIG);
    expect(gate.challenge(false)).toMatch(/^Digest realm="LIS", qop="auth", algorithm=MD5, nonce="[\w-]+\.[\w-]{16}\.[\w-]{43}"$/);
    expect(gate.challenge(true)).toMatch(/", stale=true$/);
    expect(nonceOf(gate)).not.toBe(nonceOf(gate));
    expect(check(gate, authorization('made.up.nonce'))).toBe('stale');
    expect(check(gate, authorization(nonceOf(new DigestGate(CONFIG))))).toBe('stale');
  });

  it('takes a signed request once, whatever the order of the counts', () => {
    const gate = new DigestGate(CONFIG);
    const nonce = nonceOf(gate);
    const verdicts = ['00000002', '00000001', '0000000a', '00000002', '0000000A'].map((count) => check(gate, authorization(nonce, { count })));
    expect(verdicts).toEqual(['accepted', 'accepted', 'accepted', 'stale', 'stale']);
  });

  it('takes SHA-256 when it asks for that, also from a client that does not name it', () => {
    const gate = new DigestGate({ ...CONFIG, algorithm: 'SHA-256' });
    expect(gate.challenge(false)).toContain('algorithm=SHA-256');
    const signs = { algorithm: 'SHA-256' };
    expect(check(gate, authorization(nonceOf(gate), { signs, says: { algorithm: 'sha-256' } }))).toBe('accepted');
    expect(check(gate, authorization(nonceOf(gate), { signs }))).toBe('accepted');
    expect(check(gate, authorization(nonceOf(gate), { says: { algorithm: 'MD5' } }))).toBe('refused');
  });

  it('takes a client of RFC 2069, which has no count, once for each nonce', () => {
    const gate = new DigestGate(CONFIG);
    const header = authorization(nonceOf(gate), { qop: undefined });
    expect([check(gate, header), check(gate, header)]).toEqual(['accepted', 'stale']);
    // Nothing signs a count there, so one that somebody adds to a recorded request makes no new one of it.
    expect(check(gate, `${header}, nc=00000002`)).toBe('stale');
  });

  it('takes a login in any characters, as UTF-8', () => {
    const login = { username: 'j\u00fcrgen', password: 'gr\u00fcn' };
    const gate = new DigestGate({ ...CONFIG, ...login });
    const says = { username: Buffer.from(login.username).toString('latin1') };
    expect(check(gate, authorization(nonceOf(gate), { login, says }))).toBe('accepted');
  });

  it.each<[string, Signed]>([
    ['another password', { login: { username: 'lab', password: 'S3cret' } }],
    ['another user', { login: { username: 'ward', password: 's3cret' } }],
    ['the name of another user', { says: { username: 'ward' } }],
    ['another method', { signs: { method: 'GET' } }],
    ['another address', { signs: { uri: '/in?a=2' } }],
    ['another realm', { signs: { realm: 'RIS' } }],
    ['no response', { says: { response: '' } }],
    ['a protection that was not offered', { qop: 'auth-int' }],
    ['a count that is not one', { count: '1' }],
    ['no client nonce', { says: { cnonce: '' } }],
  ])('refuses a request signed with %s', (_what, signed) => {
    const gate = new DigestGate(CONFIG);
    expect(check(gate, authorization(nonceOf(gate), signed))).toBe('refused');
    expect(check(gate, authorization(nonceOf(gate)))).toBe('accepted');
  });

  it.each([[undefined], [''], ['Digest'], [`Basic ${Buffer.from('lab:s3cret').toString('base64')}`], ['Bearer s3cret']])('refuses %j', (header) => {
    expect(check(new DigestGate(CONFIG), header)).toBe('refused');
  });

  it('wants a new nonce after five minutes, and still knows then what it took', () => {
    const gate = new DigestGate(CONFIG);
    const old = nonceOf(gate);
    vi.advanceTimersByTime(299_000);
    const nonce = nonceOf(gate);
    expect([check(gate, authorization(old)), check(gate, authorization(nonce))]).toEqual(['accepted', 'accepted']);
    vi.advanceTimersByTime(1_000);
    expect(check(gate, authorization(old, { count: '00000002' }))).toBe('stale');
    vi.advanceTimersByTime(298_000);
    expect([check(gate, authorization(nonce)), check(gate, authorization(nonce, { count: '00000002' }))]).toEqual(['stale', 'accepted']);
  });

  it('wants a new nonce after 1,024 requests with one', () => {
    const gate = new DigestGate(CONFIG);
    const nonce = nonceOf(gate);
    const verdicts = Array.from({ length: 1_025 }, (_, at) => check(gate, authorization(nonce, { count: (at + 1).toString(16).padStart(8, '0') })));
    expect([verdicts.lastIndexOf('accepted'), verdicts.indexOf('stale')]).toEqual([1_023, 1_024]);
  });
});
