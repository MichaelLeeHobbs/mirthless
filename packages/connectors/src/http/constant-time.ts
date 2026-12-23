import { createHash, timingSafeEqual } from 'node:crypto';

/** Hashing first keeps the length from leaking and meets timingSafeEqual's equal-length rule. */
export function constantTimeEqual(a: string, b: string): boolean {
  const da = createHash('sha256').update(a).digest();
  const db = createHash('sha256').update(b).digest();
  return timingSafeEqual(da, db);
}
