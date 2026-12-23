import { describe, it, expect } from 'vitest';
import { maskedProperties, pendingCredentials, type Connector } from '../pending-credentials.js';
import { REDACTED, stripRedactedProperties } from '../secret-redaction.js';

type Properties = Readonly<Record<string, unknown>>;

const http = (properties: Properties): Connector => ({ connectorType: 'HTTP', properties });

describe('credentials that an import could not fill in', () => {
  it.each<[string, Properties]>([
    ['a password', { host: 'db', password: REDACTED }],
    ['one in an object', { auth: { type: 'basic', username: 'u', password: REDACTED } }],
    ['a URL', { url: `https://${REDACTED}@lab.example.org/x`, method: 'POST' }],
    ['a header line', { headers: `X-Lab: 1\nAuthorization: ${REDACTED}` }],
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

  it('leave a setting that was changed since as it is now', () => {
    const file = { auth: { type: 'basic', password: REDACTED }, password: REDACTED };
    const pending = pendingCredentials(http(file), stripRedactedProperties(file));
    expect(maskedProperties(http({ auth: { type: 'none' }, password: '' }), pending)).toEqual({ auth: { type: 'none' }, password: '' });
    expect(maskedProperties(http({ auth: { type: 'basic', password: 'new' }, password: 'new' }), pending)).toEqual(file);
  });

  it('are those of the connector type that the file had', () => {
    const file = { host: 'db', password: REDACTED };
    const pending = pendingCredentials(http(file), { host: 'db' });
    expect(maskedProperties({ connectorType: 'SFTP', properties: { host: 'db' } }, pending)).toEqual({ host: 'db' });
  });

  it('never keep one that the file has in clear', () => {
    const file = { auth: { password: 'in-clear', token: REDACTED } };
    const stored = stripRedactedProperties(file);
    const pending = pendingCredentials(http(file), stored);
    expect(JSON.stringify(pending)).not.toContain('in-clear');
    expect(maskedProperties(http(stored), pending)).toEqual({ auth: { password: REDACTED, token: REDACTED } });
  });
});
