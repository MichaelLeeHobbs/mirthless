// A value that a browser keeps in a cookie and brings back, and that nobody else can have made (D-633).

import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import { z } from 'zod/v4';
import { config } from '../config/index.js';

const envelopeSchema = z.object({ value: z.unknown(), expiresAt: z.number() });

/** A key for each purpose, so that no value passes for one of another kind, or for a JWT. */
function mac(purpose: string, payload: string): Buffer {
  const key = Buffer.from(hkdfSync('sha256', config.JWT_SECRET, '', `galvanigraph signed value: ${purpose}`, 32));
  return createHmac('sha256', key).update(payload).digest();
}

/** Whoever holds it can read it. */
export function signValue(purpose: string, value: unknown, lifetimeMs: number): string {
  const payload = Buffer.from(JSON.stringify({ value, expiresAt: Date.now() + lifetimeMs })).toString('base64url');
  return `${payload}.${mac(purpose, payload).toString('base64url')}`;
}

/** Null when it is altered, expired, for another purpose, of another form (as from before an upgrade), or missing. `text`: cookie-parser makes an object of a cookie that begins with `j:`. */
export function readSignedValue<T>(purpose: string, text: unknown, schema: z.ZodType<T>): T | null {
  const [payload, signature, ...more] = (typeof text === 'string' ? text : '').split('.');
  if (!payload || !signature || more.length > 0) return null;
  const given = Buffer.from(signature, 'base64url');
  const expected = mac(purpose, payload);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  const { value, expiresAt } = envelopeSchema.parse(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')));
  return expiresAt > Date.now() ? schema.safeParse(value).data ?? null : null;
}
