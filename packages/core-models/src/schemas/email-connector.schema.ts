// Defaults live here only (D-274).

import { z } from 'zod/v4';
import {
  connectorPortSchema,
  mailTlsSchema,
  requiredTextSchema,
  trimmedTextSchema,
  pollingIntervalSchema,
  withoutKeys,
  sourceCommonProperties,
} from './connector-property-fields.js';

export const EMAIL_PROTOCOLS = ['IMAP', 'POP3'] as const;
export const EMAIL_POST_ACTIONS = ['DELETE', 'MARK_READ', 'MOVE'] as const;

/** The source's keys; the docs guard compares them with the connector reference. */
export const emailSourceObjectSchema = z.strictObject({
  host: trimmedTextSchema,
  /** 995 with POP3. */
  port: connectorPortSchema.default(993),
  /** Implicit TLS. */
  secure: z.boolean().default(true),
  /** Refuse to sign in unless the server offers STARTTLS. Means nothing with `secure`. */
  requireTLS: z.boolean().default(false),
  tls: mailTlsSchema,
  username: requiredTextSchema,
  password: requiredTextSchema,
  protocol: z.enum(EMAIL_PROTOCOLS).default('IMAP'),
  folder: requiredTextSchema.default('INBOX'),
  /** The receiver refuses to poll more often than every second. */
  pollingIntervalMs: pollingIntervalSchema(1_000, 60_000),
  postAction: z.enum(EMAIL_POST_ACTIONS).default('MARK_READ'),
  moveToFolder: z.string().default(''),
  /** Only mail whose subject contains this text is read. */
  subjectFilter: z.string().default(''),
  ...sourceCommonProperties,
});
export type EmailSourceProperties = z.infer<typeof emailSourceObjectSchema>;

/** Saved by this app's editor until #154; the receiver never read it. */
const SOURCE_LEGACY_KEYS: ReadonlySet<string> = new Set(['includeAttachments']);

const POP3_TLS_PORT = 995;

function withPop3Port(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || !('protocol' in value) || value.protocol !== 'POP3') return value;
  return 'port' in value && value.port !== undefined ? value : { ...value, port: POP3_TLS_PORT };
}

export const emailSourcePropertiesSchema = z.preprocess(
  (value) => withPop3Port(withoutKeys(value, SOURCE_LEGACY_KEYS)),
  emailSourceObjectSchema.superRefine((props, ctx) => {
    // POP3 has one folder, and no way to mark or move an email (D-615).
    if (props.protocol === 'POP3' && props.postAction !== 'DELETE') {
      ctx.addIssue({ code: 'custom', path: ['postAction'], message: 'must be DELETE with POP3, which cannot mark or move an email' });
    }
    if (props.protocol === 'POP3' && props.folder.toUpperCase() !== 'INBOX') {
      ctx.addIssue({ code: 'custom', path: ['folder'], message: 'must be INBOX with POP3, which has no other folder' });
    }
    if (props.postAction === 'MOVE' && props.moveToFolder.trim() === '') {
      ctx.addIssue({ code: 'custom', path: ['moveToFolder'], message: 'required when postAction is MOVE' });
    }
  }),
);
