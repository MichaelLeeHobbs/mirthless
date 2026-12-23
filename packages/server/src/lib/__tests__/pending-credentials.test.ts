import { describe, it, expect } from 'vitest';
import { changedCredentials, lostCredentials, maskedProperties, pendingCredentials, type Connector } from '../pending-credentials.js';
import { REDACTED, redactConnectorProperties, stripRedactedProperties } from '../secret-redaction.js';

type Properties = Readonly<Record<string, unknown>>;

const http = (properties: Properties): Connector => ({ connectorType: 'HTTP', properties });

describe('credentials that an import could not fill in', () => {
  it.each<[string, Properties]>([
    ['a password', { host: 'db', password: REDACTED }],
    ['one in an object', { auth: { type: 'basic', username: 'u', password: REDACTED } }],
    ['a URL', { url: `https://${REDACTED}@lab.example.org/x`, method: 'POST' }],
    ['a header line', { headers: `X-Lab: 1\nAuthorization: ${REDACTED}` }],
    ['a header line before others', { headers: `Authorization: ${REDACTED}\nX-Lab: 1` }],
    ['a header line that cannot be read', { headers: `X-Lab: 1\n${REDACTED}` }],
    ['header lines only', { headers: `${REDACTED}\nCookie: ${REDACTED}` }],
    ['one of a map of headers', { headers: { 'X-Lab': '1', Authorization: REDACTED } }],
    ['one in a list', { brokers: [{ host: 'a', token: REDACTED }] }],
  ])('writes %s as the file had it, until somebody enters it', (_what, file) => {
    const stored = stripRedactedProperties(file);
    const pending = pendingCredentials(http(file), stored);
    expect(pending).not.toBeNull();
    expect(maskedProperties(http(stored), pending)).toEqual(file);
  });

  it('are none when the stored ones were kept', () => {
    expect(pendingCredentials(http({ host: 'db', password: REDACTED }), { host: 'db', password: 'kept' })).toBeNull();
    expect(pendingCredentials(http({ host: 'db' }), { host: 'db' })).toBeNull();
  });

  it('are the missing ones when some were kept', () => {
    const stored = { auth: { password: 'kept' } };
    const file = { auth: { password: REDACTED, token: REDACTED } };
    expect(maskedProperties(http(stored), pendingCredentials(http(file), stored))).toEqual(file);
  });

  it.each<[string, Properties, Properties, Properties]>([
    ['another setting changed', { host: 'a', password: REDACTED }, { host: 'b' }, { host: 'b', password: REDACTED }],
    ['the user changed', { basicAuth: { username: 'a', password: REDACTED } }, { basicAuth: { username: 'b' } }, { basicAuth: { username: 'b', password: REDACTED } }],
    ['another header changed', { headers: { Authorization: REDACTED, 'X-Env': 'a' } }, { headers: { 'X-Env': 'b' } }, { headers: { Authorization: REDACTED, 'X-Env': 'b' } }],
    ['another header line changed', { headers: `Authorization: ${REDACTED}\nX-Env: a` }, { headers: 'X-Env: b' }, { headers: `Authorization: ${REDACTED}\nX-Env: b` }],
    ['a header line was added', { headers: `Authorization: ${REDACTED}\nX-Env: a` }, { headers: 'X-Env: a\nX-Lab: 1' }, { headers: `X-Env: a\nX-Lab: 1\nAuthorization: ${REDACTED}` }],
    ['the editor made the header lines a map', { headers: `Authorization: ${REDACTED}\nCookie: ${REDACTED}\n${REDACTED}` }, { headers: { cookie: 'new' } }, { headers: { cookie: REDACTED, Authorization: REDACTED } }],
  ])('stay missing when %s', (_what, file, now, exported) => {
    const pending = pendingCredentials(http(file), stripRedactedProperties(file));
    expect(maskedProperties(http(now), pending)).toEqual(exported);
  });

  it.each<[string, Properties, Properties]>([
    ['was entered', { password: REDACTED }, { password: 'new' }],
    ['was entered as empty', { password: REDACTED }, { password: '' }],
    ['was entered under a header name in other letters', { headers: { Authorization: REDACTED } }, { headers: { authorization: 'new' } }],
    ['was in a URL that has another now', { url: `https://${REDACTED}@a.example.org` }, { url: 'https://b.example.org' }],
    ['was in an object that is gone', { auth: { type: 'basic', password: REDACTED } }, { host: 'a' }],
    ['was among headers that are gone', { headers: { Authorization: REDACTED } }, { headers: null }],
    ['was in a list that changed', { brokers: [{ host: 'a', token: REDACTED }] }, { brokers: [{ host: 'b' }] }],
  ])('is not missing when it %s', (_what, file, now) => {
    const pending = pendingCredentials(http(file), stripRedactedProperties(file));
    expect(maskedProperties(http(now), pending)).toEqual(redactConnectorProperties(now));
  });

  it.each<[string, Properties, Properties, Properties]>([
    ['a map', { headers: { Authorization: REDACTED, Cookie: REDACTED } }, { headers: { Cookie: 'kept' } }, { headers: {} }],
    ['text', { headers: `Cookie: ${REDACTED}\nAuthorization: ${REDACTED}` }, { headers: 'Cookie: kept' }, { headers: '' }],
  ])('do not include one that was there and was deleted since, in headers as %s', (_what, file, stored, now) => {
    const pending = pendingCredentials(http(file), stored);
    expect(JSON.stringify(pending)).toContain('Authorization');
    const exported = JSON.stringify(maskedProperties(http(now), pending));
    expect(exported).toContain('Authorization');
    expect(exported).not.toContain('Cookie');
  });

  it('are those of the connector type that the file had', () => {
    const file = { host: 'db', password: REDACTED };
    const pending = pendingCredentials(http(file), { host: 'db' });
    expect(maskedProperties({ connectorType: 'SFTP', properties: { host: 'db' } }, pending)).toEqual({ host: 'db' });
  });

  it.each<[string, Properties, Properties]>([
    ['an object', { auth: { password: 'in-clear', token: REDACTED } }, { auth: { password: REDACTED, token: REDACTED } }],
    ['header text', { headers: `Authorization: ${REDACTED}\nX-API-Key: in-clear` }, { headers: `Authorization: ${REDACTED}\nX-API-Key: ${REDACTED}` }],
    ['a list', { brokers: [{ password: 'in-clear', token: REDACTED }] }, { brokers: [{ password: REDACTED, token: REDACTED }] }],
  ])('never keep one that the file has in clear, in %s', (_what, file, exported) => {
    const stored = stripRedactedProperties(file);
    const pending = pendingCredentials(http(file), stored);
    expect(JSON.stringify(pending)).not.toContain('in-clear');
    expect(maskedProperties(http(stored), pending)).toEqual(exported);
  });
});

describe('credentials that an import took away', () => {
  it.each<[string, Properties, Properties, readonly string[]]>([
    ['a password', { host: 'a', password: 'x' }, { host: 'a' }, ['password']],
    ['one of two headers', { headers: { Authorization: 'x', Cookie: 'y' } }, { headers: { Cookie: 'y' } }, ['headers']],
    ['one in an object that is gone', { auth: { type: 'basic', password: 'x' } }, {}, ['auth']],
    ['the user info of a URL', { url: 'https://u:p@a.example.org' }, { url: 'https://a.example.org' }, ['url']],
    ['none', { password: 'x', headers: { Accept: 'a' } }, { password: 'y' }, []],
  ])('names the setting of %s', (_what, before, after, lost) => {
    expect(lostCredentials(before, after)).toEqual(lost);
  });

  it.each<[string, Properties, Properties, readonly string[]]>([
    ['a password', { host: 'db', password: 'x' }, { host: 'db', password: 'y' }, ['password']],
    ['one in a header', { headers: { Authorization: 'x', Accept: 'a' } }, { headers: { Authorization: 'y', Accept: 'a' } }, ['headers']],
    ['none, where an export shows the difference', { host: 'a', password: 'x' }, { host: 'b', password: 'x' }, []],
    ['none, where one is new or gone', { password: 'x' }, { apiKey: 'y' }, []],
  ])('names the setting where only a credential differs: %s', (_what, before, after, changed) => {
    expect(changedCredentials(before, after)).toEqual(changed);
  });
});
