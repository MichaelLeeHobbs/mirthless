import { z } from 'zod/v4';
import { idSchema } from './id.schema.js';
import { trimmedTextSchema } from './connector-property-fields.js';

const DOMAIN = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i;

export const updateSingleSignOnSchema = z.object({
  enabled: z.boolean(),
  /** The text of the button on the sign-in page. */
  label: trimmedTextSchema.max(60),
  issuer: trimmedTextSchema.max(500),
  clientId: trimmedTextSchema.max(255),
  /** Left out: the stored one stays, but only for the same issuer. */
  clientSecret: trimmedTextSchema.max(1000).optional(),
  /** Empty: an email address of any domain, or none. */
  allowedDomains: z.array(trimmedTextSchema.regex(DOMAIN, 'must be a domain such as hospital.example')).max(50),
  /** Whether the provider asks for a sign-in each time, also of someone it still knows. */
  askEachTime: z.boolean(),
});

export type UpdateSingleSignOnInput = z.infer<typeof updateSingleSignOnSchema>;

export interface SingleSignOnView extends Omit<UpdateSingleSignOnInput, 'clientSecret'> {
  readonly hasClientSecret: boolean;
  /** To be registered at the provider. */
  readonly redirectUri: string;
}

/** What names a person at the provider: `sub`, or for Microsoft Entra ID the object id. */
export const identitySubjectSchema = trimmedTextSchema.max(255);

export const linkIdentitySchema = z.object({
  /** The provider that its maker saw: another person may have set another one meanwhile. */
  issuer: trimmedTextSchema.max(500),
  subject: identitySubjectSchema,
});

export type LinkIdentityInput = z.infer<typeof linkIdentitySchema>;

export const identityParamsSchema = z.object({ id: idSchema, identityId: idSchema });

export interface LinkedIdentity {
  readonly id: string;
  readonly issuer: string;
  readonly subject: string;
  readonly linkedBy: string | null;
  readonly createdAt: string;
}

export interface LinkedIdentities {
  /** Where a new link would be made, or null while single sign-on is off. */
  readonly issuer: string | null;
  readonly links: readonly LinkedIdentity[];
}

/** Why a single sign-on ended at the sign-in page. Nothing else about it is in an address. */
export const SINGLE_SIGN_ON_REFUSAL = {
  /** The provider's answer could not be used, or the person cancelled there. */
  FAILED: 'failed',
  /** Verified, but no account is linked; the page can show the person their id. */
  UNKNOWN: 'unknown',
  /** Verified, but may not sign in here: a disabled account, or an email address of another domain. */
  REFUSED: 'refused',
  /** Verified, but the sessions of the account were ended after this sign-in began: with a new one they get in. */
  ENDED: 'ended',
  UNAVAILABLE: 'unavailable',
} as const;

export type SingleSignOnRefusal = (typeof SINGLE_SIGN_ON_REFUSAL)[keyof typeof SINGLE_SIGN_ON_REFUSAL];

/** The page of the web that turns the cookie of a finished single sign-on into a sign-in. */
export const SIGNED_IN_PATH = '/signed-in';

/** The ways in which a signed-in person can show again who they are (D-634). */
export interface IdentityProofs {
  readonly password: boolean;
  /** Null when it is off, or their account has no link at the provider. */
  readonly singleSignOn: { readonly label: string } | null;
}

export interface StartedIdentityCheck {
  /** Where its window goes. */
  readonly url: string;
  /** Comes back with the outcome: another window of the browser may be at a check too. */
  readonly id: string;
}

/** What came of the check of a signed-in person at the provider. */
export const IDENTITY_CHECK_OUTCOME = {
  CONFIRMED: 'confirmed',
  FAILED: 'failed',
  /** Somebody else signed in at the provider. */
  OTHER_PERSON: 'other_person',
  /** The provider does not say that it asked the person just now. */
  NOT_ASKED: 'not_asked',
  /** The session was renewed or ended meanwhile. */
  SESSION_ENDED: 'session_ended',
  /** The account may not sign in this way any more. */
  REFUSED: 'refused',
  UNAVAILABLE: 'unavailable',
} as const;

export type IdentityCheckOutcome = (typeof IDENTITY_CHECK_OUTCOME)[keyof typeof IDENTITY_CHECK_OUTCOME];

/** The page of the web, in a window of its own, that tells the others what came of a check. */
export const IDENTITY_CHECKED_PATH = '/identity-checked';
