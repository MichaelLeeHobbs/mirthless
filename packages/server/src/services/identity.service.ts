// Which identity at the sign-in provider signs in as which account (D-633). Nothing else writes user_identities.

import { and, asc, eq } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { tryCatch, type Result } from 'stderr-lib';
import { AUDIT_ACTION, PERMISSIONS, USER_KIND, type AuditAction, type LinkIdentityInput, type LinkedIdentities, type LinkedIdentity } from '@galvanigraph/core-models';
import { singleSignOnSettings, userIdentities, users } from '../db/schema/index.js';
import { db, type DbReader, type DbTransaction } from '../lib/db.js';
import { uniqueConstraint } from '../lib/pg-error.js';
import { revokeSessions } from '../lib/revoke-sessions.js';
import { ServiceError } from '../lib/service-error.js';
import { AuditService } from './audit.service.js';
import { GrantService, lockAccessFor, type GrantActor } from './grant.service.js';

type Actor = GrantActor & { readonly userId: string };

const linker = alias(users, 'linker');

function linksOf(reader: DbReader, userId: string): Promise<ReadonlyArray<Omit<LinkedIdentity, 'createdAt'> & { readonly createdAt: Date }>> {
  return reader.select({ id: userIdentities.id, issuer: userIdentities.issuer, subject: userIdentities.subject, linkedBy: linker.username, createdAt: userIdentities.createdAt })
    .from(userIdentities).leftJoin(linker, eq(linker.id, userIdentities.linkedBy))
    .where(eq(userIdentities.userId, userId)).orderBy(asc(userIdentities.createdAt), asc(userIdentities.id));
}

/** The user's row, after the access lock and before the links, as a sign-in takes them. */
async function lockPerson(tx: DbTransaction, id: string): Promise<void> {
  const [row] = await tx.select({ id: users.id }).from(users).where(and(eq(users.id, id), eq(users.kind, USER_KIND.PERSON))).for('no key update');
  if (!row) throw new ServiceError('NOT_FOUND', `User not found: ${id}`);
}

function refuseSelf(userId: string, actor: Actor): void {
  if (userId === actor.userId) throw new ServiceError('SELF_ACTION', 'Cannot change how you sign in yourself. Another administrator can');
}

function asTaken(err: unknown): unknown {
  const constraint = uniqueConstraint(err);
  if (constraint === 'user_identities_identity_unique') return new ServiceError('CONFLICT', 'This ID is linked to another account already. A disabled account keeps its link too');
  if (constraint === 'user_identities_user_issuer_unique') return new ServiceError('CONFLICT', 'This account is linked at this provider already. Remove that link first');
  return err;
}

/** For a caller that has checked that the actor may let someone in to the account, and holds its row. */
export async function addLink(tx: DbTransaction, userId: string, { issuer, subject }: LinkIdentityInput, actor: GrantActor): Promise<void> {
  const [provider] = await tx.select({ issuer: singleSignOnSettings.issuer }).from(singleSignOnSettings);
  if (!provider) throw new ServiceError('CONFLICT', 'Set up single sign-on first: a link is made at its provider');
  if (provider.issuer !== issuer) throw new ServiceError('CONFLICT', `Single sign-on is set to ${provider.issuer} now, and not to ${issuer}. Check the ID with that provider`);
  await tx.insert(userIdentities).values({ userId, issuer, subject, linkedBy: actor.userId }).catch((err: unknown) => { throw asTaken(err); });
  await record(tx, AUDIT_ACTION.IDENTITY_LINKED, actor, { targetUserId: userId, issuer, subject });
}

/** For a caller that holds the user's row and ends their sessions. */
export async function removeLinks(tx: DbTransaction, userId: string): Promise<number> {
  return (await tx.delete(userIdentities).where(eq(userIdentities.userId, userId)).returning({ id: userIdentities.id })).length;
}

function record(tx: DbTransaction, action: AuditAction, actor: GrantActor, attributes: Readonly<Record<string, string>>): Promise<unknown> {
  return AuditService.recordInTx(tx, { action, outcome: 'SUCCESS', userId: actor.userId, ipAddress: actor.ipAddress ?? null, attributes: { ...attributes } });
}

export class IdentityService {
  static async list(userId: string): Promise<Result<LinkedIdentities>> {
    return tryCatch(async () => {
      const [user] = await db.select({ id: users.id }).from(users).where(and(eq(users.id, userId), eq(users.kind, USER_KIND.PERSON)));
      if (!user) throw new ServiceError('NOT_FOUND', `User not found: ${userId}`);
      const [provider] = await db.select({ issuer: singleSignOnSettings.issuer }).from(singleSignOnSettings).where(eq(singleSignOnSettings.enabled, true));
      const links = (await linksOf(db, userId)).map((link) => ({ ...link, createdAt: link.createdAt.toISOString() }));
      return { issuer: provider?.issuer ?? null, links };
    });
  }

  /** Whoever makes one could sign in as the account, so the rule is that of a password reset. */
  static async link(userId: string, input: LinkIdentityInput, actor: Actor): Promise<Result<void>> {
    return tryCatch(() => db.transaction(async (tx) => {
      await lockAccessFor(tx, actor.userId, PERMISSIONS.USERS_WRITE);
      refuseSelf(userId, actor);
      await GrantService.assertCanManageToTheEnd(tx, actor.userId, userId);
      await lockPerson(tx, userId);
      await addLink(tx, userId, input, actor);
    }));
  }

  /** Ends the user's sessions: any of them may have been opened through the link. */
  static async unlink(userId: string, identityId: string, actor: Actor): Promise<Result<void>> {
    return tryCatch(() => db.transaction(async (tx) => {
      await lockAccessFor(tx, actor.userId, PERMISSIONS.USERS_WRITE);
      refuseSelf(userId, actor);
      await GrantService.assertCanManage(tx, actor.userId, userId);
      await lockPerson(tx, userId);
      const [removed] = await tx.delete(userIdentities).where(and(eq(userIdentities.id, identityId), eq(userIdentities.userId, userId)))
        .returning({ issuer: userIdentities.issuer, subject: userIdentities.subject });
      if (!removed) throw new ServiceError('NOT_FOUND', 'The link was not found: it may have been removed already');
      await revokeSessions(tx, userId);
      await record(tx, AUDIT_ACTION.IDENTITY_UNLINKED, actor, { targetUserId: userId, ...removed });
    }));
  }
}
