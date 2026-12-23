// Native bcrypt hashes on libuv's thread pool, off the event loop (#257, D-324).
// It reads the `$2a$` and `$2b$` hashes bcryptjs wrote.

import { createHmac } from 'node:crypto';
import bcrypt from 'bcrypt';
import { createSlots } from '@galvanigraph/core-util';

export const PASSWORD_HASH_COST = 12;

/**
 * The thread pool (4 threads by default) also serves file system calls and
 * `dns.lookup`, which connectors and the database driver need (D-324).
 */
export const MAX_CONCURRENT_HASHES = 2;

/** Stored for an account that has none. No password matches it. */
export const NO_PASSWORD = '!';

const withHashSlot = createSlots(MAX_CONCURRENT_HASHES);

/** bcrypt reads no further. */
const BCRYPT_MAX_BYTES = 72;

/** Marks a stored hash as the bcrypt hash of the password's digest. */
const DIGEST_PREFIX = 'hmac-sha384$';

/** 64 characters whatever the password's length. Stored hashes depend on it: never change it, add another prefix. */
function digest(password: string): string {
  return createHmac('sha384', 'galvanigraph-password').update(password, 'utf8').digest('base64');
}

/**
 * A password bcrypt would not read to its end is hashed by its digest, so that
 * every character counts. Any other stays plain bcrypt, which an earlier version
 * of the server can read after a downgrade.
 */
export function hashPassword(password: string): Promise<string> {
  if (Buffer.byteLength(password, 'utf8') < BCRYPT_MAX_BYTES) return withHashSlot(() => bcrypt.hash(password, PASSWORD_HASH_COST));
  return withHashSlot(async () => DIGEST_PREFIX + (await bcrypt.hash(digest(password), PASSWORD_HASH_COST)));
}

/**
 * A hash without the prefix may be of a longer password, stored before there was
 * one. It is not replaced after a match: the characters bcrypt did not read could
 * be mistyped, and would then lock the person out.
 */
export function verifyPassword(password: string, hash: string): Promise<boolean> {
  if (!hash.startsWith(DIGEST_PREFIX)) return withHashSlot(() => bcrypt.compare(password, hash));
  return withHashSlot(() => bcrypt.compare(digest(password), hash.slice(DIGEST_PREFIX.length)));
}
