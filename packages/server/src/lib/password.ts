// Native bcrypt hashes on libuv's thread pool, off the event loop (#257, D-324).
// It reads the `$2a$` and `$2b$` hashes bcryptjs wrote.

import { createHmac } from 'node:crypto';
import bcrypt from 'bcrypt';
import { createSlots, loneSurrogate } from '@galvanigraph/core-util';
import { ServiceError } from './service-error.js';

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

const readToItsEnd = (password: string): boolean => Buffer.byteLength(password, 'utf8') < BCRYPT_MAX_BYTES;

/**
 * A password bcrypt would not read to its end is hashed by its digest, so that
 * every character counts. Any other stays plain bcrypt, which an earlier version
 * of the server can read after a downgrade. Half of a surrogate pair is refused:
 * in UTF-8 each of them is the same U+FFFD.
 */
export async function hashPassword(password: string): Promise<string> {
  if (loneSurrogate(password) !== null) throw new ServiceError('INVALID_INPUT', 'The password has half of a character in it, such as a part of an emoji. Enter it again');
  if (readToItsEnd(password)) return withHashSlot(() => bcrypt.hash(password, PASSWORD_HASH_COST));
  return withHashSlot(async () => DIGEST_PREFIX + (await bcrypt.hash(digest(password), PASSWORD_HASH_COST)));
}

/** What `hashPassword` would not store this way never matches, after the same work as any other wrong password. */
export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  const digested = hash.startsWith(DIGEST_PREFIX);
  const matches = await withHashSlot(() => (digested ? bcrypt.compare(digest(password), hash.slice(DIGEST_PREFIX.length)) : bcrypt.compare(password, hash)));
  return matches && digested !== readToItsEnd(password) && loneSurrogate(password) === null;
}
