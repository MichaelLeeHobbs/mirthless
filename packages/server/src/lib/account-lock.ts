// The failed-password count and lock of an account, for every prompt that asks
// for its password, and whether the account is still the one a password was
// checked against.

import { and, eq, isNull, lte, or, sql, type SQL } from 'drizzle-orm';
import { users } from '../db/schema/index.js';
import { db } from './db.js';
import { ServiceError } from './service-error.js';

const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_DURATION_MS = 15 * 60 * 1000;

function notLockedAt(now: Date): SQL | undefined {
  return or(isNull(users.lockedUntil), lte(users.lockedUntil, now));
}

export function lockedOutError(): ServiceError {
  return new ServiceError(
    'ACCOUNT_LOCKED',
    'Too many failed attempts. Account has been temporarily locked.',
    { lockedNow: true }
  );
}

type FailedAttemptOutcome = 'counted' | 'locked_now' | 'already_locked';

/** What the audit record of the attempt says. */
export const FAILED_ATTEMPT_REASON: Readonly<Record<FailedAttemptOutcome, string>> = {
  counted: 'invalid_password',
  locked_now: 'invalid_password_locked',
  already_locked: 'account_locked',
};

/**
 * One UPDATE, so concurrent wrong guesses each count and a late write cannot
 * clear a lock another request set (#174). An expired lock restarts the count
 * at one. No row updated means a concurrent request locked the account first.
 */
export async function recordFailedAttempt(userId: string, now: Date): Promise<FailedAttemptOutcome> {
  const lockExpired = sql`(${users.lockedUntil} IS NOT NULL AND ${users.lockedUntil} <= ${now}::timestamptz)`;
  const attempts = sql`(CASE WHEN ${lockExpired} THEN 1 ELSE ${users.failedLoginAttempts} + 1 END)`;
  const lockUntil = new Date(now.getTime() + LOCKOUT_DURATION_MS);
  const [row] = await db
    .update(users)
    .set({
      failedLoginAttempts: attempts,
      lockedUntil: sql`CASE WHEN ${attempts} >= ${MAX_FAILED_ATTEMPTS} THEN ${lockUntil}::timestamptz WHEN ${lockExpired} THEN NULL ELSE ${users.lockedUntil} END`,
      updatedAt: now,
    })
    .where(and(eq(users.id, userId), notLockedAt(now)))
    .returning({ failedLoginAttempts: users.failedLoginAttempts });
  if (!row) return 'already_locked';
  return row.failedLoginAttempts >= MAX_FAILED_ATTEMPTS ? 'locked_now' : 'counted';
}

/**
 * For the WHERE of the UPDATE that acts on a checked password. The check takes
 * long enough for a reset, a disable or a lock to be committed meanwhile.
 */
export function stillAsChecked(user: { readonly id: string; readonly passwordHash: string }, now: Date): SQL | undefined {
  return and(eq(users.id, user.id), eq(users.passwordHash, user.passwordHash), eq(users.enabled, true), notLockedAt(now));
}

export type ChangedSince = 'account_locked' | 'account_disabled' | 'password_changed';

/** Which of them it was, when that UPDATE found no row. */
export async function changedSince(tx: Pick<typeof db, 'select'>, userId: string, now: Date): Promise<ChangedSince> {
  const [user] = await tx.select({ enabled: users.enabled, lockedUntil: users.lockedUntil }).from(users).where(eq(users.id, userId));
  if (user?.lockedUntil && user.lockedUntil > now) return 'account_locked';
  return user?.enabled ? 'password_changed' : 'account_disabled';
}
