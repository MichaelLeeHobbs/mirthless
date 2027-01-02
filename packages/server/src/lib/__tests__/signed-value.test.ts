import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { readSignedValue, signValue } from '../signed-value.js';

const schema = z.object({ who: z.string() });

describe('a signed value', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); });
  afterEach(() => { vi.useRealTimers(); });

  it('comes back as it was, until it expires', () => {
    const text = signValue('a-purpose', { who: 'pat' }, 1_000);
    expect(readSignedValue('a-purpose', text, schema)).toEqual({ who: 'pat' });
    vi.setSystemTime(Date.now() + 1_000);
    expect(readSignedValue('a-purpose', text, schema)).toBeNull();
  });

  it('is refused for another purpose', () => {
    expect(readSignedValue('another-purpose', signValue('a-purpose', { who: 'pat' }, 1_000), schema)).toBeNull();
  });

  it('is refused when it has another form, as one from before an upgrade may', () => {
    expect(readSignedValue('a-purpose', signValue('a-purpose', { name: 'pat' }, 1_000), schema)).toBeNull();
  });

  it('is refused when it is altered, not signed, or missing', () => {
    const text = signValue('a-purpose', { who: 'pat' }, 1_000);
    const [payload = '', signature = ''] = text.split('.');
    const other = Buffer.from(JSON.stringify({ value: { who: 'admin' }, expiresAt: Date.now() + 1_000 })).toString('base64url');
    for (const bad of [`${other}.${signature}`, `${payload}.`, payload, `${text}.x`, `${payload}.AAAA`, '', undefined, { cookie: 'as JSON' }]) {
      expect(readSignedValue('a-purpose', bad, schema)).toBeNull();
    }
  });
});
