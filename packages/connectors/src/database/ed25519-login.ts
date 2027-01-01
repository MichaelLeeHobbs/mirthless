import { createHash } from 'node:crypto';
import { ed25519 } from '@noble/curves/ed25519.js';
import { bytesToNumberLE } from '@noble/curves/utils.js';
import type { AuthPlugin } from 'mysql2';

/** What a MariaDB server calls the client's part of its `ed25519` plugin. */
export const ED25519_PLUGIN = 'client_ed25519';
const NONCE_BYTES = 32;

const sha512 = (...parts: readonly Uint8Array[]): Buffer => parts.reduce((hash, part) => hash.update(part), createHash('sha512')).digest();

/**
 * An Ed25519 signature as in RFC 8032 (5.1.6), but that MariaDB hashes the whole password where the RFC has a key of 32
 * bytes. So neither node:crypto nor the library's own `sign` can make it. Anyone can check it with the stored public key.
 */
function signWithPassword(nonce: Uint8Array, password: string): Buffer {
  const { BASE, Fn } = ed25519.Point;
  const scalarOf = (bytes: Uint8Array): bigint => Fn.create(bytesToNumberLE(bytes));
  const hashed = sha512(Buffer.from(password, 'utf8'));
  const head = Buffer.from(hashed.subarray(0, 32));
  head.writeUInt8(head.readUInt8(0) & 0xf8, 0);
  head.writeUInt8((head.readUInt8(31) & 0x7f) | 0x40, 31);
  const secret = scalarOf(head);
  const once = scalarOf(sha512(hashed.subarray(32), nonce));
  const commitment = BASE.multiply(once).toBytes();
  const challenge = scalarOf(sha512(commitment, BASE.multiply(secret).toBytes(), nonce));
  return Buffer.concat([commitment, Fn.toBytes(Fn.add(once, Fn.mul(challenge, secret)))]);
}

/** Answers the one request of a login. The password does not leave it, and its errors hold neither that nor a signature. */
export function ed25519Login(password: string): AuthPlugin {
  return () => {
    let answered = false;
    return async (nonce) => {
      if (answered || nonce.length !== NONCE_BYTES) {
        throw new Error(`The database server asked for a login with ${ED25519_PLUGIN} in a way that MariaDB does not, so it got no answer`);
      }
      answered = true;
      return signWithPassword(nonce, password);
    };
  };
}
