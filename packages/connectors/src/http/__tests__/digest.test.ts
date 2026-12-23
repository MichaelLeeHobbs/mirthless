// The arithmetic and the header of Digest sign-in (D-652). The expected values are those of the standards.

import { describe, expect, it } from 'vitest';
import { digestResponse, quotedParam, readAuthHeader, type DigestTerms } from '../digest.js';

/** RFC 7616, 3.9.1. */
const MUFASA = { username: 'Mufasa', password: 'Circle of Life' };
const TERMS: DigestTerms = {
  algorithm: 'MD5', realm: 'http-auth@example.org', nonce: '7ypf/xlj9XXwfDPEoM4URrv/xwf94BcCAzFZH4GiTo0v', uri: '/dir/index.html',
  qop: 'auth', count: '00000001', clientNonce: 'f2/wE4q74E6zIJEtWaHKaf5wv/H5QzzpXusqGemxURZJ',
};

describe('digestResponse', () => {
  it.each([
    ['MD5', '8ca523f5e9506fed4657c9700eebdbec'],
    ['sha-256', '753927fa0e85d155564e2e272a28d1802ca10daf4496794697cf8db5856cb6c1'],
  ])('is that of RFC 7616 for %s', (algorithm, response) => {
    expect(digestResponse(MUFASA, 'GET', { ...TERMS, algorithm })).toBe(response);
  });

  it('is that of RFC 2069, as corrected, for a server without qop', () => {
    const terms: DigestTerms = { ...TERMS, realm: 'testrealm@host.com', nonce: 'dcd98b7102dd2f0e8b11d0f600bfb0c093', qop: undefined };
    expect(digestResponse({ username: 'Mufasa', password: 'CircleOfLife' }, 'GET', terms)).toBe('1949323746fe6a43ef61f9606e7febea');
  });

  // By hand from the formulas of RFC 7616, 3.4.2 and 3.4.3; it has no example of either.
  it.each([
    ['MD5-sess', 'auth', '', '9e3465d402d672d7b3c6a659201e5672'],
    ['SHA-256-sess', 'auth', '', '0e658dc13b25b342e9281bdff874ea276afc02b18423b0b6e6d4db12ef338586'],
    ['MD5', 'auth-int', 'body', 'a1abf5c7fa9ae74478eb9ffa265bf546'],
    ['SHA-512-256', 'auth-int', 'body', 'a8f9ae711a3b028453152590875d127c99d02c4f347f6de891afaf69366f926c'],
  ] as const)('is worked out for %s with qop %s', (algorithm, qop, body, response) => {
    expect(digestResponse(MUFASA, 'POST', { ...TERMS, algorithm, qop }, body)).toBe(response);
  });

  it('is nothing for an algorithm that is not known', () => {
    expect(digestResponse(MUFASA, 'GET', { ...TERMS, algorithm: 'SHA-1' })).toBeUndefined();
  });
});

describe('readAuthHeader', () => {
  const read = (header: string): unknown => readAuthHeader(header).map(({ scheme, params }) => [scheme, Object.fromEntries(params)]);

  it('reads each scheme with its parameters, quoted or not', () => {
    expect(read('Basic realm="a, b=c", DIGEST Realm = "x\\"y\\\\z" , nonce=abc,qop="auth,auth-int",stale=, Negotiate')).toEqual([
      ['basic', { realm: 'a, b=c' }], ['digest', { realm: 'x"y\\z', nonce: 'abc', qop: 'auth,auth-int', stale: '' }], ['negotiate', {}],
    ]);
  });

  it('keeps the first of two parameters of one name, and no parameter that has no scheme', () => {
    expect(read('a=b, Digest nonce=1, NONCE=2')).toEqual([['digest', { nonce: '1' }]]);
  });

  it.each([['blanks', ' '], ['commas', ','], ['quotes', '"'], ['open quotes', 'a="'], ['escapes', 'a="\\"'], ['tokens', 'a']])('reads a million %s at once', (_what, piece) => {
    const from = performance.now();
    readAuthHeader(piece.repeat(1_000_000 / piece.length));
    expect(performance.now() - from).toBeLessThan(2_000);
  });

  it('is what quotedParam writes', () => {
    expect(readAuthHeader(`Digest ${quotedParam('username', 'a"\\b')}`)[0]?.params.get('username')).toBe('a"\\b');
  });
});
