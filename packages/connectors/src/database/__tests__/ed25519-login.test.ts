// database-mysql.itest.ts logs in to a real MariaDB with it.

import { createPublicKey, randomBytes, verify } from 'node:crypto';
import { inspect } from 'node:util';
import type { AuthPlugin } from 'mysql2';
import { describe, it, expect } from 'vitest';
import { ed25519Login } from '../ed25519-login.js';

/** What MariaDB 11.4 stored for each: SHOW CREATE USER after IDENTIFIED VIA ed25519 USING PASSWORD('...'). */
const STORED = [
  ['secret', 'ZIgUREUg5PVgQ6LskhXmO+eZLS0nC8be6HPjYWR4YJY'],
  ['a pässword of more than 32 bytes, €', 'emTUWCbmwoiJ88aO9AZ7rrZdyXAG2+74GqP1rpTlzwE'],
] as const;

const asked = (password: string): ReturnType<AuthPlugin> => ed25519Login(password)({} as Parameters<AuthPlugin>[0]);

function isSignedFor(stored: string, nonce: Buffer, signature: Buffer): boolean {
  const key = createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(stored, 'base64').toString('base64url') } });
  return verify(null, nonce, key, signature);
}

describe('ed25519Login', () => {
  it.each(STORED)('signs what the server sent so that the key it stored for %j accepts it', async (password, stored) => {
    for (const nonce of [Buffer.alloc(32), Buffer.alloc(32, 0xff), ...Array.from({ length: 20 }, () => randomBytes(32))]) {
      const signature = await asked(password)(nonce) as Buffer;

      expect(signature).toHaveLength(64);
      expect(isSignedFor(stored, nonce, signature)).toBe(true);
    }
  });

  it('gives a signature that the key of another password refuses', async () => {
    const nonce = randomBytes(32);

    expect(isSignedFor(STORED[0][1], nonce, await asked('Secret')(nonce) as Buffer)).toBe(false);
  });

  it.each([0, 20, 31, 33, 64])('signs nothing for a request of %i bytes, which MariaDB does not send', async (length) => {
    await expect(asked('secret')(randomBytes(length))).rejects.toThrow('asked for a login with client_ed25519 in a way that MariaDB does not');
  });

  it('answers one request of a login, and its error holds neither the password nor the signature', async () => {
    const password = 'Xq7correcthorse';
    const answer = asked(password);
    const signature = await answer(randomBytes(32)) as Buffer;
    const error: unknown = await Promise.resolve(answer(randomBytes(32))).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(Error);
    const shown = inspect(error, { depth: null, showHidden: true });
    expect(shown).not.toContain(password);
    expect(shown).not.toContain(signature.toString('hex'));
    expect(shown).not.toContain(signature.toString('base64'));
  });
});
