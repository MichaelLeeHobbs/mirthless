// The way back in when no administrator can sign in: run on the server by whoever has its shell
// (commands/recover-admin.ts, D-632). No route may ever call this.

import { randomInt } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { tryCatch, type Result } from 'stderr-lib';
import { AUDIT_ACTION, passwordSchema, USER_KIND } from '@galvanigraph/core-models';
import { users } from '../db/schema/index.js';
import { db } from '../lib/db.js';
import { hashPassword } from '../lib/password.js';
import { revokeSessions } from '../lib/revoke-sessions.js';
import { ServiceError } from '../lib/service-error.js';
import { AuditService } from './audit.service.js';
import { GrantService } from './grant.service.js';
import { removeLinks } from './identity.service.js';

/** It is read off a screen and typed, so no character looks like another. */
const TYPED = 'abcdefghjkmnpqrstuvwxyz23456789';

function oneTimePassword(): string {
  for (;;) {
    const groups = Array.from({ length: 4 }, () => Array.from({ length: 5 }, () => TYPED[randomInt(TYPED.length)]).join(''));
    const made = groups.join('-');
    if (passwordSchema.safeParse(made).success) return made;
  }
}

/**
 * Enables and unlocks one named administrator, removes their single sign-on links, ends their sessions
 * and gives them the password it returns, which their next sign-in must change. The change and its audit record are one transaction.
 */
export async function recoverAdmin(username: string): Promise<Result<string>> {
  return tryCatch(async () => {
    const password = oneTimePassword();
    const passwordHash = await hashPassword(password);
    await db.transaction(async (tx) => {
      const isAdmin = await GrantService.adminCheck(tx);
      const [user] = await tx.select({ id: users.id, enabled: users.enabled, lockedUntil: users.lockedUntil }).from(users)
        .where(and(eq(users.username, username), eq(users.kind, USER_KIND.PERSON))).for('no key update');
      if (!user) throw new ServiceError('NOT_FOUND', `There is no user named ${username}`);
      if (!(await isAdmin(user.id))) throw new ServiceError('FORBIDDEN', `${username} does not hold the admin role, so this does not change their account. An administrator can reset their password`);

      const now = new Date();
      await tx.update(users)
        .set({ passwordHash, mustChangePassword: true, enabled: true, failedLoginAttempts: 0, lockedUntil: null, updatedAt: now })
        .where(eq(users.id, user.id));
      const linksRemoved = await removeLinks(tx, user.id);
      await revokeSessions(tx, user.id);
      if (!user.enabled) await GrantService.recordEnabledChange(tx, user.id, true, { userId: null }, 'admin recovery on the server');
      await AuditService.recordInTx(tx, {
        action: AUDIT_ACTION.ADMIN_RECOVERED, outcome: 'SUCCESS',
        attributes: { targetUserId: user.id, username, wasEnabled: user.enabled, wasLocked: user.lockedUntil !== null && user.lockedUntil > now, linksRemoved },
      });
    });
    return password;
  });
}
