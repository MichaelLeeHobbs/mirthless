import { NO_PASSWORD, verifyPassword } from '../lib/password.js';
import { checkOwnPassword, type CheckedPassword } from '../lib/own-password.js';
import { endedSince } from '../lib/revoke-sessions.js';
import { hashToken } from '../lib/token-hash.js';
import { tryCatch, type Result } from 'stderr-lib';
import { ServiceError } from '../lib/service-error.js';
import { db, type DbTransaction } from '../lib/db.js';
import { users, sessions, userIdentities } from '../db/schema/index.js';
import { queryUserStanding, roleLabel } from '../lib/principal.js';
import { changedSince, lockedOutError, FAILED_ATTEMPT_REASON, recordFailedAttempt, stillAsChecked, type ChangedSince } from '../lib/account-lock.js';
import { and, eq, or, sql, type SQL } from 'drizzle-orm';
import { signAccessToken, signRefreshToken, tokenExpiresAt, verifyRefreshToken } from '../lib/jwt.js';
import { emitAuditEvent } from '../lib/event-emitter.js';
import { AUDIT_ACTION, USER_KIND, serializeGrants, type GrantEntry } from '@galvanigraph/core-models';

/**
 * A bcrypt hash (cost 12, like real ones) of a random value nobody knows. A
 * login for a username that does not exist is compared against it so that it
 * takes as long as a login for one that does.
 */
const UNKNOWN_USER_HASH = '$2b$12$HhlOWRMeDl0myMDRClZP7e/jD1W8DQWGrtRSTDJK5m6T22C3vyJLG';

/** users.username is varchar(100). */
const MAX_USERNAME_LENGTH = 100;

function auditLoginFailure(
  username: string,
  userId: string | null,
  reason: string,
  metadata: SessionMetadata | undefined,
): void {
  emitAuditEvent({
    action: AUDIT_ACTION.USER_LOGIN_FAILED, outcome: 'FAILURE', userId,
    ipAddress: metadata?.ipAddress ?? null,
    // The audit log keeps this for years and nothing can remove it: never more
    // than a username can be, whatever was typed.
    attributes: { username: username.slice(0, MAX_USERNAME_LENGTH), reason },
  });
}

export interface SessionMetadata {
  userAgent?: string;
  ipAddress?: string;
}

export interface AuthTokens {
  accessToken: string;
  refreshToken: string;
}

export interface UserResponse {
  id: string;
  username: string;
  email: string;
  /** The held role names joined. */
  role: string;
  /** The permissions held anywhere, sorted: what the web gates its controls on. */
  permissions: readonly string[];
  /** Each held permission with the scope it covers (D-310). */
  grants: readonly GrantEntry[];
  /** When the first live assignment with an end time ends (ISO). */
  nextExpiryAt: string | null;
  mustChangePassword: boolean;
}

export interface LoginResult {
  user: UserResponse;
  accessToken: string;
  refreshToken: string;
}

/** Resolved live from assignments, so each login and refresh carries current access (D-298). */
async function currentUserResponse(tx: DbTransaction, userId: string): Promise<UserResponse | null> {
  const standing = await queryUserStanding(tx, userId);
  if (!standing || !standing.enabled) return null;
  return {
    id: standing.id,
    username: standing.username,
    email: standing.email,
    role: roleLabel(standing.roles),
    permissions: standing.permissions,
    grants: serializeGrants(standing.grants),
    nextExpiryAt: standing.nextExpiry?.toISOString() ?? null,
    mustChangePassword: standing.mustChangePassword,
  };
}

/**
 * Records the sign-in and opens its session in one transaction, which holds the
 * user's row. A reset, a disable or a lock that was committed first refuses the
 * sign-in and leaves it no trace on the account. A reset or a disable that comes
 * later waits, and then ends this session with the others.
 */
async function openSession(
  tx: DbTransaction,
  user: { readonly id: string; readonly passwordHash: string },
  metadata: SessionMetadata | undefined,
): Promise<LoginResult | ChangedSince> {
  const now = new Date();
  const recorded = await tx
    .update(users)
    .set({ failedLoginAttempts: 0, lockedUntil: null, lastLoginAt: now, updatedAt: now })
    .where(stillAsChecked(user, now))
    .returning({ id: users.id });
  if (recorded.length === 0) return changedSince(tx, user.id, now);

  const response = await currentUserResponse(tx, user.id);
  if (!response) throw new ServiceError('INTERNAL', 'The user could not be read');
  return { user: response, ...(await createTokens(tx, user.id, metadata, now)) };
}

export interface Identity {
  readonly issuer: string;
  readonly subject: string;
}

const isIdentity = ({ issuer, subject }: Identity): SQL | undefined => and(eq(userIdentities.issuer, issuer), eq(userIdentities.subject, subject));

export type LinkedSignIn = LoginResult | { readonly refused: 'unknown_identity' | 'account_disabled' | 'sessions_ended'; readonly userId: string | null };

export interface ProviderSignIn {
  readonly identity: Identity;
  /** When the provider asked the person, if it said so. */
  readonly checkedAt: Date | null;
  /** What `markSignIn` gave when it began. */
  readonly mark: number;
}

/** The clock of a provider may be ahead. */
const notAfter = (at: Date, now: Date): Date => (at > now ? now : at);

/** The link is read again under the user's row: whoever removes one takes that row first, and then ends the sessions. */
async function openLinkedSession(tx: DbTransaction, { identity, checkedAt, mark }: ProviderSignIn, metadata: SessionMetadata | undefined): Promise<LinkedSignIn> {
  const isTheirs = isIdentity(identity);
  const [linked] = await tx.select({ userId: userIdentities.userId }).from(userIdentities).where(isTheirs);
  if (!linked) return { refused: 'unknown_identity', userId: null };
  const [user] = await tx.select({ id: users.id, enabled: users.enabled, endedMark: users.sessionsEndedMark }).from(users)
    .where(and(eq(users.id, linked.userId), eq(users.kind, USER_KIND.PERSON))).for('no key update');
  const [still] = await tx.select({ id: userIdentities.id }).from(userIdentities).where(and(isTheirs, eq(userIdentities.userId, linked.userId)));
  if (!user || !still) return { refused: 'unknown_identity', userId: null };
  if (!user.enabled) return { refused: 'account_disabled', userId: user.id };
  if (endedSince(user.endedMark, mark)) return { refused: 'sessions_ended', userId: user.id };

  const now = new Date();
  // The count of wrong passwords and the lock stay: they are about the password.
  await tx.update(users).set({ lastLoginAt: now, updatedAt: now }).where(eq(users.id, user.id));
  const response = await currentUserResponse(tx, user.id);
  if (!response) throw new ServiceError('INTERNAL', 'The user could not be read');
  return { user: response, ...(await createTokens(tx, user.id, metadata, checkedAt === null ? null : notAfter(checkedAt, now))) };
}

const REFUSED_SINCE: Readonly<Record<ChangedSince, () => ServiceError>> = {
  account_locked: lockedOutError,
  account_disabled: () => new ServiceError('ACCOUNT_DEACTIVATED', 'Account is deactivated'),
  password_changed: () => new ServiceError('INVALID_CREDENTIALS', 'Invalid credentials'),
};

async function createTokens(tx: DbTransaction, userId: string, metadata: SessionMetadata | undefined, checkedAt: Date | null): Promise<AuthTokens> {
  const refreshToken = signRefreshToken({ userId });

  // The session ends when the token does, so JWT_REFRESH_EXPIRES_IN sets both.
  const expiresAt = tokenExpiresAt(refreshToken);

  const [session] = await tx
    .insert(sessions)
    .values({
      userId,
      refreshToken: hashToken(refreshToken),
      userAgent: metadata?.userAgent,
      ipAddress: metadata?.ipAddress,
      lastUsedAt: new Date(),
      checkedAt,
      expiresAt,
    })
    .returning({ id: sessions.id });

  const accessToken = signAccessToken({ userId, sessionId: session!.id });

  return { accessToken, refreshToken };
}

/**
 * Null when the token renews nothing. The user's row is taken before the session,
 * in the order a reset and a disable take them, so either one ends this session
 * before it is renewed or waits and ends the new one.
 */
async function renewSession(tx: DbTransaction, refreshToken: string, metadata: SessionMetadata | undefined): Promise<LoginResult | null> {
  const isThisSession = eq(sessions.refreshToken, hashToken(refreshToken));
  const [found] = await tx.select({ userId: sessions.userId }).from(sessions).where(isThisSession);
  if (!found) return null;
  await tx.select({ id: users.id }).from(users).where(eq(users.id, found.userId)).for('no key update');

  // Of two concurrent refreshes with the same token, only one gets the row
  // back, so a token works once (#174).
  const [session] = await tx.delete(sessions).where(isThisSession).returning({ expiresAt: sessions.expiresAt, checkedAt: sessions.checkedAt });
  if (!session || session.expiresAt < new Date()) return null;

  // A disabled or deleted user must not be able to keep rotating tokens.
  const user = await currentUserResponse(tx, found.userId);
  return user === null ? null : { user, ...(await createTokens(tx, found.userId, metadata, session.checkedAt)) };
}

/** Null once the session has it. The user's row comes first, as in a reset, which then either ends the session or waits. */
async function confirmSession(tx: DbTransaction, user: CheckedPassword, sessionId: string): Promise<ChangedSince | 'session_ended' | null> {
  const now = new Date();
  const [same] = await tx.select({ id: users.id }).from(users).where(stillAsChecked(user, now)).for('no key update');
  if (!same) return changedSince(tx, user.id, now);
  return (await markChecked(tx, { userId: user.id, sessionId }, now)) ? null : 'session_ended';
}

export interface OpenSession {
  readonly userId: string;
  readonly sessionId: string;
}

/** False when the session is no longer there. A later check that it has already stays. */
async function markChecked(tx: DbTransaction, { userId, sessionId }: OpenSession, at: Date): Promise<boolean> {
  const marked = await tx.update(sessions).set({ checkedAt: sql`GREATEST(${sessions.checkedAt}, ${at}::timestamptz)` })
    .where(and(eq(sessions.id, sessionId), eq(sessions.userId, userId))).returning({ id: sessions.id });
  return marked.length > 0;
}

export type UnconfirmedBecause = 'account_disabled' | 'other_person' | 'session_ended';

/** The user's row first and then the link, as in a sign-in. */
async function confirmLinkedSession(tx: DbTransaction, identity: Identity, checkedAt: Date, session: OpenSession): Promise<UnconfirmedBecause | null> {
  const [user] = await tx.select({ id: users.id }).from(users)
    .where(and(eq(users.id, session.userId), eq(users.kind, USER_KIND.PERSON), eq(users.enabled, true))).for('no key update');
  if (!user) return 'account_disabled';
  const [linked] = await tx.select({ id: userIdentities.id }).from(userIdentities).where(and(isIdentity(identity), eq(userIdentities.userId, user.id)));
  if (!linked) return 'other_person';
  return (await markChecked(tx, session, notAfter(checkedAt, new Date()))) ? null : 'session_ended';
}

export class AuthService {
  static async login(
    username: string,
    password: string,
    metadata?: SessionMetadata
  ): Promise<Result<LoginResult>> {
    return tryCatch(async () => {
      const [user] = await db
        .select()
        .from(users)
        // An API key's principal never signs in with a password (D-313).
        .where(and(eq(users.username, username), eq(users.kind, USER_KIND.PERSON)));

      // Before anything else is looked at: every refusal costs the same check (AUTH-LOG-11).
      const hasPassword = user !== undefined && user.passwordHash !== NO_PASSWORD;
      const valid = await verifyPassword(password, hasPassword ? user.passwordHash : UNKNOWN_USER_HASH);

      if (!user) {
        auditLoginFailure(username, null, 'unknown_user', metadata);
        throw new ServiceError('INVALID_CREDENTIALS', 'Invalid credentials');
      }

      if (user.lockedUntil && user.lockedUntil > new Date()) {
        auditLoginFailure(username, user.id, 'account_locked', metadata);
        throw lockedOutError();
      }

      if (!user.enabled) {
        auditLoginFailure(username, user.id, 'account_disabled', metadata);
        throw new ServiceError('ACCOUNT_DEACTIVATED', 'Account is deactivated');
      }

      if (!hasPassword) {
        auditLoginFailure(username, user.id, 'no_password', metadata);
        throw new ServiceError('INVALID_CREDENTIALS', 'Invalid credentials');
      }

      if (!valid) {
        const outcome = await recordFailedAttempt(user.id, new Date());
        auditLoginFailure(username, user.id, FAILED_ATTEMPT_REASON[outcome], metadata);
        throw outcome === 'counted' ? new ServiceError('INVALID_CREDENTIALS', 'Invalid credentials') : lockedOutError();
      }

      const signedIn = await db.transaction((tx) => openSession(tx, user, metadata));
      if (typeof signedIn === 'string') {
        auditLoginFailure(username, user.id, signedIn, metadata);
        throw REFUSED_SINCE[signedIn]();
      }

      emitAuditEvent({
        action: AUDIT_ACTION.USER_LOGIN, outcome: 'SUCCESS', userId: user.id,
        ipAddress: metadata?.ipAddress ?? null,
        attributes: { username: user.username },
      });

      return signedIn;
    });
  }

  /** For an identity that the provider verified, never for anything a browser says. */
  static async signInLinked(signIn: ProviderSignIn, metadata: SessionMetadata): Promise<Result<LinkedSignIn>> {
    return tryCatch(() => db.transaction((tx) => openLinkedSession(tx, signIn, metadata)));
  }

  /**
   * The new session records the client details of the request doing the
   * rotation. Returns the user as they are now, so the web picks up a role
   * change (#219).
   */
  static async refreshSession(refreshToken: string, metadata?: SessionMetadata): Promise<Result<LoginResult>> {
    return tryCatch(async () => {
      // Only these refusals are UNAUTHORIZED: anything else is a failure to read,
      // and the controller keeps the cookie for it (#473). We rely on the DB
      // session + a fresh user check below rather than the token's own claims.
      try {
        verifyRefreshToken(refreshToken);
      } catch {
        throw new ServiceError('UNAUTHORIZED', 'Invalid refresh token');
      }

      const renewed = await db.transaction((tx) => renewSession(tx, refreshToken, metadata));
      if (renewed === null) throw new ServiceError('UNAUTHORIZED', 'Invalid refresh token');
      return renewed;
    });
  }

  /**
   * The person of a session proves again who they are (D-631). UNAUTHORIZED when
   * the session is no longer there: a refresh sent at the same time replaced it.
   */
  static async reauthenticate(userId: string, sessionId: string, password: string, ipAddress: string | null): Promise<Result<void>> {
    return tryCatch(async () => {
      const refused = (reason: string): void => {
        emitAuditEvent({ action: AUDIT_ACTION.REAUTHENTICATION_FAILED, outcome: 'FAILURE', userId, ipAddress, attributes: { reason } });
      };
      const user = await checkOwnPassword(userId, password, refused);
      const why = await db.transaction((tx) => confirmSession(tx, user, sessionId));
      if (why !== null) {
        refused(why);
        throw why === 'account_locked' ? lockedOutError() : new ServiceError('UNAUTHORIZED', 'Session expired or revoked');
      }
      emitAuditEvent({ action: AUDIT_ACTION.REAUTHENTICATED, outcome: 'SUCCESS', userId, ipAddress, attributes: { method: 'password' } });
    });
  }

  /** The same by an identity that the provider verified, which asked the person at `checkedAt`. Null once the session has it. */
  static async confirmLinked(identity: Identity, checkedAt: Date, session: OpenSession): Promise<Result<UnconfirmedBecause | null>> {
    return tryCatch(() => db.transaction((tx) => confirmLinkedSession(tx, identity, checkedAt, session)));
  }

  /**
   * Ends the session and, when the browser sent a refresh token, the session of
   * that one too: another tab may have renewed or signed in since. UNAUTHORIZED
   * when neither was there: a refresh sent at the same time replaced the session,
   * and what replaced it still works.
   */
  static async logout(sessionId: string, refreshToken: string | undefined, ipAddress: string | null): Promise<Result<void>> {
    return tryCatch(async () => {
      const bySession = eq(sessions.id, sessionId);
      const ended = await db
        .delete(sessions)
        .where(refreshToken === undefined ? bySession : or(bySession, eq(sessions.refreshToken, hashToken(refreshToken))))
        .returning({ userId: sessions.userId });
      if (ended.length === 0) throw new ServiceError('UNAUTHORIZED', 'Session expired or revoked');
      for (const userId of new Set(ended.map((s) => s.userId))) {
        emitAuditEvent({ action: AUDIT_ACTION.USER_LOGOUT, outcome: 'SUCCESS', userId, ipAddress, attributes: {} });
      }
    });
  }
}
