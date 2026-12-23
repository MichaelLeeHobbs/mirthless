// The check of a signed-in person's own password, for every prompt that asks for it again.

import { eq } from 'drizzle-orm';
import { users } from '../db/schema/index.js';
import { FAILED_ATTEMPT_REASON, lockedOutError, recordFailedAttempt } from './account-lock.js';
import { db } from './db.js';
import { NO_PASSWORD, verifyPassword } from './password.js';
import { ServiceError } from './service-error.js';

export interface CheckedPassword {
  readonly id: string;
  readonly passwordHash: string;
}

/**
 * Throws when it is wrong, which counts towards the account's lock as at sign-in,
 * and while the account is locked. `refused` gets the reason for the audit log.
 * What acts on the answer needs `stillAsChecked`.
 */
export async function checkOwnPassword(userId: string, password: string, refused: (reason: string) => void): Promise<CheckedPassword> {
  const [user] = await db
    .select({ id: users.id, passwordHash: users.passwordHash, lockedUntil: users.lockedUntil })
    .from(users)
    .where(eq(users.id, userId));
  if (!user) throw new ServiceError('NOT_FOUND', `User not found: ${userId}`);

  if (user.passwordHash === NO_PASSWORD) {
    refused('no_password');
    throw new ServiceError('CONFLICT', 'Your account has no password: you sign in with single sign-on');
  }

  if (user.lockedUntil && user.lockedUntil > new Date()) {
    refused('account_locked');
    throw lockedOutError();
  }

  if (!(await verifyPassword(password, user.passwordHash))) {
    const outcome = await recordFailedAttempt(userId, new Date());
    refused(FAILED_ATTEMPT_REASON[outcome]);
    if (outcome !== 'counted') throw lockedOutError();
    throw new ServiceError('INVALID_CREDENTIALS', 'Current password is incorrect');
  }
  return user;
}
