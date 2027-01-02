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
import { AuditService, type AuditTransaction } from './audit.service.js';
import { GrantService, type AdminAccount } from './grant.service.js';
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

/** A name written down long ago may not be an administrator's any more, and nobody can sign in to look. */
function whoHoldsIt(admins: readonly AdminAccount[]): string {
  if (admins.length === 0) return 'Nobody holds the admin role';
  return `These hold the admin role:\n${admins.map((a) => `    ${a.username}${a.enabled ? '' : ' (disabled)'}`).join('\n')}`;
}

interface Recovery {
  readonly targetUserId: string;
  readonly username: string;
  readonly wasEnabled: boolean;
  readonly wasLocked: boolean;
  readonly linksRemoved: number;
}

async function recordRecovery(tx: AuditTransaction, recovery: Recovery): Promise<void> {
  const recorded = await tryCatch(async () => {
    if (!recovery.wasEnabled) await GrantService.recordEnabledChange(tx, recovery.targetUserId, true, { userId: null }, 'admin recovery on the server');
    await AuditService.recordInTx(tx, { action: AUDIT_ACTION.ADMIN_RECOVERED, outcome: 'SUCCESS', attributes: { ...recovery } });
  });
  if (recorded.ok) return;
  throw new ServiceError(
    'AUDIT_UNAVAILABLE', `The audit log could not record this, and no account is changed without a record. It will fail again until the audit log can be written: ${recorded.error.message}`,
    undefined, { cause: recorded.error },
  );
}

/**
 * Enables and unlocks one named administrator, removes their single sign-on links, ends their sessions
 * and gives them the password it returns, which their next sign-in must change. The change and its audit record are one transaction.
 * After a ServiceError nothing was changed. After any other error the change may have been made.
 */
export async function recoverAdmin(username: string): Promise<Result<string>> {
  return tryCatch(async () => {
    const password = oneTimePassword();
    const passwordHash = await hashPassword(password);
    await db.transaction(async (tx) => {
      const admins = await GrantService.lockAdmins(tx);
      const [user] = await tx.select({ id: users.id, enabled: users.enabled, lockedUntil: users.lockedUntil }).from(users)
        .where(and(eq(users.username, username), eq(users.kind, USER_KIND.PERSON))).for('no key update');
      if (!user) throw new ServiceError('NOT_FOUND', `There is no user named ${username}. ${whoHoldsIt(admins)}`);
      if (!admins.some((admin) => admin.id === user.id)) throw new ServiceError('FORBIDDEN', `${username} does not hold the admin role, so this does not change their account. ${whoHoldsIt(admins)}`);

      const now = new Date();
      await tx.update(users)
        .set({ passwordHash, mustChangePassword: true, enabled: true, failedLoginAttempts: 0, lockedUntil: null, updatedAt: now })
        .where(eq(users.id, user.id));
      const linksRemoved = await removeLinks(tx, user.id);
      await revokeSessions(tx, user.id);
      await recordRecovery(tx, { targetUserId: user.id, username, wasEnabled: user.enabled, wasLocked: user.lockedUntil !== null && user.lockedUntil > now, linksRemoved });
    });
    return password;
  });
}
