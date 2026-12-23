// Whether people may sign in at an OpenID Connect provider, at which one, and the sign-in itself (D-633).

import { tryCatch, type Result } from 'stderr-lib';
import { AUDIT_ACTION, PERMISSIONS, SINGLE_SIGN_ON_REFUSAL, type SingleSignOnRefusal, type SingleSignOnView, type UpdateSingleSignOnInput } from '@galvanigraph/core-models';
import { config } from '../config/index.js';
import { singleSignOnSettings } from '../db/schema/index.js';
import { decryptContent, encryptContent, isContentEncryptionConfigured } from '../lib/content-crypto.js';
import { db } from '../lib/db.js';
import { emitAuditEvent } from '../lib/event-emitter.js';
import logger from '../lib/logger.js';
import { beginSignIn, finishSignIn, issuerNameOf, issuerProblem, providerErrorInfo, providerFailure, type Provider, type SignInChecks, type VerifiedIdentity } from '../lib/oidc.js';
import { ServiceError } from '../lib/service-error.js';
import { AuditService } from './audit.service.js';
import { AuthService, type Identity, type LoginResult, type SessionMetadata } from './auth.service.js';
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
  readonly checks: SignInChecks & Pick<Identity, 'issuer'>;
}

export interface RefusedSignIn {
  readonly refused: SingleSignOnRefusal;
  /** Verified, for the person to be told their own id. */
  readonly identity?: Identity;
}

function auditRefusal(reason: string, metadata: SessionMetadata, about: { readonly userId?: string | null; readonly identity?: Identity; readonly providerCode?: string | null } = {}): void {
  emitAuditEvent({
    action: AUDIT_ACTION.USER_LOGIN_FAILED, outcome: 'FAILURE', userId: about.userId ?? null, ipAddress: metadata.ipAddress ?? null,
    attributes: {
      method: 'oidc', reason,
      ...(about.identity ? { issuer: about.identity.issuer, subject: about.identity.subject } : {}),
      ...(about.providerCode ? { providerCode: about.providerCode } : {}),
    },
  });
}

async function verifiedBy(provider: Provider, search: string, checks: SignInChecks, metadata: SessionMetadata): Promise<VerifiedIdentity | RefusedSignIn> {
  const address = new URL(redirectUri());
  address.search = search;
  try {
    return await finishSignIn(provider, address, checks);
  } catch (err) {
    const { unavailable, code } = providerFailure(err);
    logger.warn({ ...providerErrorInfo(err), issuer: provider.issuer, providerCode: code }, 'A single sign-on could not be finished');
    auditRefusal(unavailable ? 'provider_unavailable' : 'provider_answer_refused', metadata, { providerCode: code });
    return { refused: unavailable ? SINGLE_SIGN_ON_REFUSAL.UNAVAILABLE : SINGLE_SIGN_ON_REFUSAL.FAILED };
  }
}

async function openFor(verified: VerifiedIdentity, allowedDomains: readonly string[], metadata: SessionMetadata): Promise<LoginResult | RefusedSignIn> {
  const identity = { issuer: verified.issuer, subject: verified.subject };
  if (!domainAllowed(verified, allowedDomains)) {
    auditRefusal('email_domain', metadata, { identity });
    return { refused: SINGLE_SIGN_ON_REFUSAL.REFUSED };
  }
  const opened = await AuthService.signInLinked(identity, verified.authenticatedAt, metadata);
  if (!opened.ok) throw opened.error;
  if ('refused' in opened.value) {
    const { refused, userId } = opened.value;
    auditRefusal(refused, metadata, { userId, identity });
    return refused === 'unknown_identity' ? { refused: SINGLE_SIGN_ON_REFUSAL.UNKNOWN, identity } : { refused: SINGLE_SIGN_ON_REFUSAL.REFUSED };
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
      const { url, checks } = await beginSignIn(provider, redirectUri(), provider.askEachTime)
        .catch((err: unknown) => { throw new ServiceError('UNAVAILABLE', 'The sign-in provider cannot be used right now', undefined, { cause: err }); });
      return { url, checks: { ...checks, issuer: provider.issuer } };
    });
  }

  /** For an answer in a browser that did not start the sign-in, or started it too long ago. */
  static refuseUnstarted(metadata: SessionMetadata): RefusedSignIn {
    auditRefusal('not_started_here', metadata);
    return { refused: SINGLE_SIGN_ON_REFUSAL.FAILED };
  }

  /** `search`: the query the browser came back with. `checks`: from its own cookie, which says which provider it was sent to. */
  static async finish(search: string, checks: StartedSignIn['checks'], metadata: SessionMetadata): Promise<Result<LoginResult | RefusedSignIn>> {
    const finished = await tryCatch(async (): Promise<LoginResult | RefusedSignIn> => {
      const provider = await readInUse();
      // The code of one provider is never sent to another.
      if (provider?.issuer !== checks.issuer) {
        auditRefusal('settings_changed', metadata);
        return { refused: SINGLE_SIGN_ON_REFUSAL.FAILED };
      }
      const verified = await verifiedBy(provider, search, checks, metadata);
      return 'refused' in verified ? verified : openFor(verified, provider.allowedDomains, metadata);
    });
    if (!finished.ok) auditRefusal('server_error', metadata);
    return finished;
  }
}
