// Whether people may sign in at an OpenID Connect provider, at which one, and the sign-in itself (D-633).

import { tryCatch, type Result } from 'stderr-lib';
import { AUDIT_ACTION, IDENTITY_CHECK_OUTCOME, PERMISSIONS, SINGLE_SIGN_ON_REFUSAL, type IdentityCheckOutcome, type IdentityProofs, type SingleSignOnRefusal, type SingleSignOnView, type UpdateSingleSignOnInput } from '@galvanigraph/core-models';
import { and, eq } from 'drizzle-orm';
import { config } from '../config/index.js';
import { singleSignOnSettings, userIdentities, users } from '../db/schema/index.js';
import { decryptContent, encryptContent, isContentEncryptionConfigured } from '../lib/content-crypto.js';
import { db } from '../lib/db.js';
import { emitAuditEvent } from '../lib/event-emitter.js';
import logger from '../lib/logger.js';
import { beginSignIn, finishSignIn, issuerNameOf, issuerProblem, providerErrorInfo, providerFailure, type Provider, type VerifiedIdentity } from '../lib/oidc.js';
import { NO_PASSWORD } from '../lib/password.js';
import { isRecent } from '../lib/recent-check.js';
import { markSignIn } from '../lib/revoke-sessions.js';
import { ServiceError } from '../lib/service-error.js';
import type { CheckedSession, Checks } from '../lib/single-sign-on-cookies.js';
import { AuditService } from './audit.service.js';
import { AuthService, type Identity, type LoginResult, type OpenSession, type SessionMetadata, type UnconfirmedBecause } from './auth.service.js';
import { lockAccessFor, type GrantActor } from './grant.service.js';

type Stored = typeof singleSignOnSettings.$inferSelect;
type Settings = Omit<Stored, 'id' | 'clientSecret' | 'updatedAt'>;

const NOT_SET: Settings = { enabled: false, label: 'Single sign-on', issuer: '', clientId: '', allowedDomains: [], askEachTime: true };

/** Built from FRONTEND_URL and never from the request, whose Host header the caller chooses. */
function redirectUri(): string {
  return new URL('/api/v1/auth/oidc/callback', config.FRONTEND_URL).href;
}

function settingsOf({ enabled, label, issuer, clientId, allowedDomains, askEachTime }: Settings): Settings {
  return { enabled, label, issuer, clientId, allowedDomains, askEachTime };
}

function viewOf(stored: Stored | undefined): SingleSignOnView {
  return { ...settingsOf(stored ?? NOT_SET), hasClientSecret: stored !== undefined && stored.clientSecret !== null, redirectUri: redirectUri() };
}

function invalid(message: string): ServiceError {
  return new ServiceError('INVALID_INPUT', message);
}

function refuseWithoutServerSettings(input: UpdateSingleSignOnInput): void {
  if ((input.enabled || input.clientSecret !== undefined) && !isContentEncryptionConfigured()) {
    throw invalid('Set CONTENT_ENCRYPTION_KEY on the server first: the client secret is stored encrypted');
  }
  if (input.enabled && config.NODE_ENV === 'production' && new URL(config.FRONTEND_URL).protocol !== 'https:') {
    throw invalid('Set FRONTEND_URL on the server to the https:// address of this console first: the provider sends people back to it');
  }
}

function sealed(secret: string): string {
  const result = encryptContent(secret);
  if (!result.ok) throw new ServiceError('CONFIG_ERROR', 'The client secret could not be encrypted', undefined, { cause: result.error });
  return result.value;
}

/** Another issuer is another server: what was meant for the old one is never sent to it. */
function secretToStore(input: UpdateSingleSignOnInput, issuer: string, stored: Stored | undefined): string | null {
  if (input.clientSecret !== undefined) return sealed(input.clientSecret);
  const kept = stored?.issuer === issuer ? stored.clientSecret : null;
  if (!input.enabled) return kept;
  if (kept === null) throw invalid('Enter the client secret: none is stored for this issuer');
  if (!decryptContent(kept).ok) throw invalid('Enter the client secret again: the stored one cannot be decrypted with the CONTENT_ENCRYPTION_KEY of this server');
  return kept;
}

async function readStored(): Promise<Stored | undefined> {
  const [row] = await db.select().from(singleSignOnSettings);
  return row;
}

interface InUse extends Provider, Pick<Settings, 'label' | 'askEachTime' | 'allowedDomains'> {}

/** Null while it is off. */
async function readInUse(): Promise<InUse | null> {
  const stored = await readStored();
  if (!stored?.enabled || stored.clientSecret === null) return null;
  const secret = decryptContent(stored.clientSecret);
  // Anyone may start a sign-in, so what is wrong with the server is only in its log.
  if (!secret.ok) throw new ServiceError('CONFIG_ERROR', 'Single sign-on does not work right now', undefined, { cause: new Error('Its client secret cannot be decrypted with the CONTENT_ENCRYPTION_KEY of this server', { cause: secret.error }) });
  const { issuer, clientId, label, askEachTime, allowedDomains } = stored;
  return { issuer, clientId, clientSecret: secret.value, label, askEachTime, allowedDomains };
}

/** This only narrows who gets in: an address is never who someone is. */
function domainAllowed({ email }: VerifiedIdentity, allowed: readonly string[]): boolean {
  if (allowed.length === 0) return true;
  if (email === null) return false;
  const domain = email.slice(email.lastIndexOf('@') + 1).toLowerCase();
  return email.includes('@') && allowed.some((each) => each.toLowerCase() === domain);
}

export interface StartedSignIn {
  /** Where the browser goes. */
  readonly url: string;
  readonly checks: Checks;
}

export interface RefusedSignIn {
  readonly refused: SingleSignOnRefusal;
  /** Verified, for the person to be told their own id. */
  readonly identity?: Identity;
}

interface About {
  readonly userId?: string | null;
  readonly identity?: Identity;
  readonly providerCode?: string | null;
}

/** Records why. */
type Refuse = (reason: string, about?: About) => void;

type RefusedAction = typeof AUDIT_ACTION.USER_LOGIN_FAILED | typeof AUDIT_ACTION.REAUTHENTICATION_FAILED;

/** `checked`: whose person was to be checked, where that is known. */
function refusals(action: RefusedAction, { ipAddress }: SessionMetadata, checked: OpenSession | null = null): Refuse {
  return (reason, { userId = null, identity, providerCode } = {}) => {
    emitAuditEvent({
      action, outcome: 'FAILURE', userId: checked?.userId ?? userId, ipAddress: ipAddress ?? null,
      attributes: {
        method: 'oidc', reason,
        ...(identity ? { issuer: identity.issuer, subject: identity.subject } : {}),
        ...(providerCode ? { providerCode } : {}),
      },
    });
  };
}

type Unverified = Exclude<SingleSignOnRefusal, 'unknown' | 'ended'>;

async function verifiedBy(provider: Provider, search: string, checks: Checks, refuse: Refuse): Promise<VerifiedIdentity | Unverified> {
  const address = new URL(redirectUri());
  address.search = search;
  try {
    return await finishSignIn(provider, address, checks);
  } catch (err) {
    const { unavailable, code } = providerFailure(err);
    logger.warn({ ...providerErrorInfo(err), issuer: provider.issuer, providerCode: code }, 'An answer of the sign-in provider could not be used');
    refuse(unavailable ? 'provider_unavailable' : 'provider_answer_refused', { providerCode: code });
    return unavailable ? SINGLE_SIGN_ON_REFUSAL.UNAVAILABLE : SINGLE_SIGN_ON_REFUSAL.FAILED;
  }
}

/** Who came back from the provider, if that is someone whom the settings of now let in. */
async function personBack(search: string, checks: Checks, refuse: Refuse): Promise<VerifiedIdentity | Unverified> {
  const provider = await readInUse();
  // The code of one provider is never sent to another.
  if (provider?.issuer !== checks.issuer) {
    refuse('settings_changed');
    return SINGLE_SIGN_ON_REFUSAL.FAILED;
  }
  const verified = await verifiedBy(provider, search, checks, refuse);
  if (typeof verified === 'string' || domainAllowed(verified, provider.allowedDomains)) return verified;
  refuse('email_domain', { identity: identityOf(verified) });
  return SINGLE_SIGN_ON_REFUSAL.REFUSED;
}

const identityOf = ({ issuer, subject }: VerifiedIdentity): Identity => ({ issuer, subject });

/**
 * The state of a check. It says which page is told, also when the answer comes without its cookie,
 * and it is what that page waits for. It is from an address, so it proves nothing.
 */
const CHECK_PREFIX = 'check.';
const CHECK_ID = /^check\.[\w-]{1,100}$/;

async function begin(provider: InUse, session: CheckedSession | null): Promise<StartedSignIn> {
  const mark = await markSignIn();
  const [askEachTime, prefix] = session === null ? [provider.askEachTime, ''] : [true, CHECK_PREFIX];
  const { url, checks } = await beginSignIn(provider, redirectUri(), askEachTime, prefix)
    .catch((err: unknown) => { throw new ServiceError('UNAVAILABLE', 'The sign-in provider cannot be used right now', undefined, { cause: err }); });
  return { url, checks: { ...checks, issuer: provider.issuer, mark, session } };
}

/** What the clock of a provider may be off. */
const CLOCKS_DIFFER_MS = 60 * 1000;

/** Then the time says nothing: an old sign-in would look like one of now. */
const isAhead = (askedAt: Date): boolean => askedAt.getTime() > Date.now() + CLOCKS_DIFFER_MS;

/** Why an answer does not show that the person was there just now, or null. The provider may answer from an old session of its own, whatever it was asked. */
function notJustNow(askedAt: Date, startedAt: number): 'auth_time_ahead' | 'not_asked_now' | 'took_too_long' | null {
  if (isAhead(askedAt)) return 'auth_time_ahead';
  if (askedAt.getTime() < startedAt - CLOCKS_DIFFER_MS) return 'not_asked_now';
  return isRecent(askedAt) ? null : 'took_too_long';
}

const OUTCOME: Readonly<Record<UnconfirmedBecause, IdentityCheckOutcome>> = {
  account_disabled: IDENTITY_CHECK_OUTCOME.REFUSED,
  other_person: IDENTITY_CHECK_OUTCOME.OTHER_PERSON,
  session_ended: IDENTITY_CHECK_OUTCOME.SESSION_ENDED,
};

async function confirm(verified: VerifiedIdentity, session: CheckedSession, refuse: Refuse, metadata: SessionMetadata): Promise<IdentityCheckOutcome> {
  const identity = identityOf(verified);
  const askedAt = verified.authenticatedAt;
  const doubt = askedAt === null ? 'no_auth_time' : notJustNow(askedAt, session.startedAt);
  if (askedAt === null || doubt !== null) {
    refuse(doubt ?? 'no_auth_time', { identity });
    return doubt === 'took_too_long' ? IDENTITY_CHECK_OUTCOME.FAILED : IDENTITY_CHECK_OUTCOME.NOT_ASKED;
  }
  const confirmed = await AuthService.confirmLinked(identity, askedAt, session);
  if (!confirmed.ok) throw confirmed.error;
  if (confirmed.value !== null) {
    refuse(confirmed.value, { identity });
    return OUTCOME[confirmed.value];
  }
  emitAuditEvent({
    action: AUDIT_ACTION.REAUTHENTICATED, outcome: 'SUCCESS', userId: session.userId, ipAddress: metadata.ipAddress ?? null,
    attributes: { method: 'oidc', ...identity },
  });
  return IDENTITY_CHECK_OUTCOME.CONFIRMED;
}

async function isLinked(userId: string, issuer: string): Promise<boolean> {
  const [link] = await db.select({ id: userIdentities.id }).from(userIdentities).where(and(eq(userIdentities.userId, userId), eq(userIdentities.issuer, issuer)));
  return link !== undefined;
}

const NOT_OPENED = {
  account_disabled: SINGLE_SIGN_ON_REFUSAL.REFUSED,
  sessions_ended: SINGLE_SIGN_ON_REFUSAL.ENDED,
} as const;

async function openFor(verified: VerifiedIdentity, mark: number, refuse: Refuse, metadata: SessionMetadata): Promise<LoginResult | RefusedSignIn> {
  const identity = identityOf(verified);
  const askedAt = verified.authenticatedAt;
  const opened = await AuthService.signInLinked({ identity, checkedAt: askedAt !== null && isAhead(askedAt) ? null : askedAt, mark }, metadata);
  if (!opened.ok) throw opened.error;
  if ('refused' in opened.value) {
    const { refused, userId } = opened.value;
    refuse(refused, { userId, identity });
    return refused === 'unknown_identity' ? { refused: SINGLE_SIGN_ON_REFUSAL.UNKNOWN, identity } : { refused: NOT_OPENED[refused] };
  }
  const { user } = opened.value;
  emitAuditEvent({
    action: AUDIT_ACTION.USER_LOGIN, outcome: 'SUCCESS', userId: user.id, ipAddress: metadata.ipAddress ?? null,
    attributes: { username: user.username, method: 'oidc', ...identity },
  });
  return opened.value;
}

export class SingleSignOnService {
  static async get(): Promise<Result<SingleSignOnView>> {
    return tryCatch(async () => viewOf(await readStored()));
  }

  /** The text of its button on the sign-in page, or null while it is off. */
  static async label(): Promise<Result<string | null>> {
    return tryCatch(async () => {
      const stored = await readStored();
      return stored?.enabled ? stored.label : null;
    });
  }

  static async set(input: UpdateSingleSignOnInput, actor: GrantActor & { readonly userId: string }): Promise<Result<SingleSignOnView>> {
    return tryCatch(async () => {
      refuseWithoutServerSettings(input);
      // Turning it off never needs the provider, nor an issuer that would be taken today.
      const turnsOff = !input.enabled && (await readStored())?.issuer === input.issuer;
      const problem = turnsOff ? null : issuerProblem(input.issuer);
      if (problem !== null) throw invalid(problem);
      // Not under the lock: the provider may take its time.
      const issuer = turnsOff ? input.issuer : await issuerNameOf(input.issuer, input.clientId);

      return db.transaction(async (tx) => {
        await lockAccessFor(tx, actor.userId, PERMISSIONS.SETTINGS_WRITE);
        const [before] = await tx.select().from(singleSignOnSettings).for('no key update');
        const values = { ...settingsOf({ ...input, issuer }), clientSecret: secretToStore(input, issuer, before), updatedAt: new Date() };
        const [stored] = await tx.insert(singleSignOnSettings).values({ id: 1, ...values })
          .onConflictDoUpdate({ target: singleSignOnSettings.id, set: values }).returning();
        await AuditService.recordInTx(tx, {
          action: AUDIT_ACTION.SINGLE_SIGN_ON_CHANGED, outcome: 'SUCCESS', userId: actor.userId, ipAddress: actor.ipAddress ?? null,
          attributes: {
            before: before ? settingsOf(before) : null, after: settingsOf({ ...input, issuer }),
            clientSecret: input.clientSecret !== undefined ? 'replaced' : values.clientSecret === null ? 'none' : 'kept',
          },
        });
        return viewOf(stored);
      });
    });
  }

  /** NOT_FOUND while it is off, UNAVAILABLE when the provider does not answer. */
  static async start(): Promise<Result<StartedSignIn>> {
    return tryCatch(async () => {
      const provider = await readInUse();
      if (provider === null) throw new ServiceError('NOT_FOUND', 'Single sign-on is off');
      return begin(provider, null);
    });
  }

  static async proofsOf(userId: string): Promise<Result<IdentityProofs>> {
    return tryCatch(async () => {
      const [user] = await db.select({ passwordHash: users.passwordHash }).from(users).where(eq(users.id, userId));
      const stored = await readStored();
      return {
        password: user !== undefined && user.passwordHash !== NO_PASSWORD,
        singleSignOn: stored?.enabled && await isLinked(userId, stored.issuer) ? { label: stored.label } : null,
      };
    });
  }

  /** For the person of a session to show again who they are. NOT_FOUND while single sign-on is off, CONFLICT without a link. */
  static async startCheck({ userId, sessionId }: OpenSession): Promise<Result<StartedSignIn>> {
    return tryCatch(async () => {
      const provider = await readInUse();
      if (provider === null) throw new ServiceError('NOT_FOUND', 'Single sign-on is off');
      if (!(await isLinked(userId, provider.issuer))) throw new ServiceError('CONFLICT', 'Your account is not linked for single sign-on');
      return begin(provider, { userId, sessionId, startedAt: Date.now() });
    });
  }

  /** Which check an answer of the provider is for, or null when it is for a sign-in. */
  static checkIn(search: string): string | null {
    const state = new URLSearchParams(search).get('state');
    return state !== null && CHECK_ID.test(state) ? state : null;
  }

  /** `checks`: null in a browser that did not start one, or started it too long ago. */
  static async finishCheck(search: string, checks: Checks | null, metadata: SessionMetadata): Promise<Result<IdentityCheckOutcome>> {
    const session = checks?.session ?? null;
    const refuse = refusals(AUDIT_ACTION.REAUTHENTICATION_FAILED, metadata, session);
    const finished = await tryCatch(async () => {
      if (checks === null || session === null) {
        refuse('not_started_here');
        return IDENTITY_CHECK_OUTCOME.FAILED;
      }
      const person = await personBack(search, checks, refuse);
      return typeof person === 'string' ? person : confirm(person, session, refuse, metadata);
    });
    if (!finished.ok) refuse('server_error');
    return finished;
  }

  /** For an answer in a browser that did not start the sign-in, or started it too long ago. */
  static refuseUnstarted(metadata: SessionMetadata): RefusedSignIn {
    refusals(AUDIT_ACTION.USER_LOGIN_FAILED, metadata)('not_started_here');
    return { refused: SINGLE_SIGN_ON_REFUSAL.FAILED };
  }

  /** `search`: the query the browser came back with. `checks`: from its own cookie, which says which provider it was sent to. */
  static async finish(search: string, checks: Checks, metadata: SessionMetadata): Promise<Result<LoginResult | RefusedSignIn>> {
    const refuse = refusals(AUDIT_ACTION.USER_LOGIN_FAILED, metadata);
    const finished = await tryCatch(async (): Promise<LoginResult | RefusedSignIn> => {
      const person = await personBack(search, checks, refuse);
      return typeof person === 'string' ? { refused: person } : openFor(person, checks.mark, refuse, metadata);
    });
    if (!finished.ok) refuse('server_error');
    return finished;
  }
}
