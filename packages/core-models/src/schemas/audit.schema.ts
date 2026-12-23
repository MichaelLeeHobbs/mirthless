// The protected audit log (D-312). Operational events stay in the events table (event.schema.ts).

import { z } from 'zod/v4';
import { idSchema } from './id.schema.js';

/** Written to audit_log only, never to events. */
export const AUDIT_ACTION = {
  USER_LOGIN: 'USER_LOGIN',
  USER_LOGIN_FAILED: 'USER_LOGIN_FAILED',
  USER_LOGOUT: 'USER_LOGOUT',
  /** Changing one's own password was refused: a wrong current password, or the account locked, disabled or given another password. */
  PASSWORD_CHANGE_FAILED: 'PASSWORD_CHANGE_FAILED',
  /** A signed-in person proved again who they are, before a change that gives access (D-631). */
  REAUTHENTICATED: 'REAUTHENTICATED',
  REAUTHENTICATION_FAILED: 'REAUTHENTICATION_FAILED',
  /** A guard refused a request, once a minute per caller, route and reason (D-314). */
  ACCESS_DENIED: 'ACCESS_DENIED',
  /** Written before the purge runs. */
  EVENTS_PURGED: 'EVENTS_PURGED',
  /** All messages of a deleted channel were removed: how many, how many of them undelivered, and why. Written in the purge's transaction. */
  MESSAGES_PURGED: 'MESSAGES_PURGED',
  /** Written by drop_expired_audit_partitions() before it drops months (migration 0017). */
  AUDIT_PARTITIONS_DROPPED: 'AUDIT_PARTITIONS_DROPPED',
  // PHI reads, written fail-closed before the content is sent (lib/audited-read.ts).
  MESSAGE_SEARCHED: 'MESSAGE_SEARCHED',
  MESSAGE_CONTENT_VIEWED: 'MESSAGE_CONTENT_VIEWED',
  MESSAGES_EXPORTED: 'MESSAGES_EXPORTED',
  ATTACHMENT_DOWNLOADED: 'ATTACHMENT_DOWNLOADED',
  /** A reprocess job, with the filter as it was typed: its event leaves out the text (D-680). In the job's transaction. */
  MESSAGES_REPROCESS_STARTED: 'MESSAGES_REPROCESS_STARTED',
  MESSAGES_SEARCHED_ALL_CHANNELS: 'MESSAGES_SEARCHED_ALL_CHANNELS',
  /** The response of a message sent into a channel from the UI. Fail-closed. */
  MESSAGE_SENT: 'MESSAGE_SENT',
  /** A server backup download, with the file's SHA-256. Fail-closed. */
  SERVER_BACKUP_EXPORTED: 'SERVER_BACKUP_EXPORTED',
  /** A script run against a sample; fail-closed when it returned a result. */
  SCRIPT_TEST_RUN: 'SCRIPT_TEST_RUN',
  /** A message through a whole channel, with nothing sent. Fail-closed. */
  CHANNEL_TEST_RUN: 'CHANNEL_TEST_RUN',
  /** Stored messages went through the deployed and the saved version of a channel, with nothing sent. A read of them. Fail-closed. */
  MESSAGES_REPLAYED: 'MESSAGES_REPLAYED',
  /** A test case was saved with a channel, by someone who confirmed that it holds no patient data. Written in the change's transaction. */
  CHANNEL_TEST_CASE_SAVED: 'CHANNEL_TEST_CASE_SAVED',
  CHANNEL_TEST_CASE_DELETED: 'CHANNEL_TEST_CASE_DELETED',
  // Best-effort reads: a lost record does not refuse the request, and is counted.
  CONFIG_MAP_READ: 'CONFIG_MAP_READ',
  GLOBAL_MAP_READ: 'GLOBAL_MAP_READ',
  COLLECTION_RECORDS_READ: 'COLLECTION_RECORDS_READ',
  SERVER_LOG_READ: 'SERVER_LOG_READ',
  /** A channel or revision read with connector secrets unmasked (channels:write). */
  CHANNEL_SECRETS_READ: 'CHANNEL_SECRETS_READ',
  EVENTS_SEARCHED: 'EVENTS_SEARCHED',
  EVENTS_EXPORTED: 'EVENTS_EXPORTED',
  /** An alert email or webhook was sent or given up: who or which host to, never what it said. */
  ALERT_SENT: 'ALERT_SENT',
  /** A user's assignments changed, with the role names before and after; written in the change's transaction. */
  ASSIGNMENTS_CHANGED: 'ASSIGNMENTS_CHANGED',
  /** A role was created (with the role it was cloned from), changed, or deleted; written in the change's transaction. */
  ROLE_CREATED: 'ROLE_CREATED',
  ROLE_UPDATED: 'ROLE_UPDATED',
  ROLE_DELETED: 'ROLE_DELETED',
  /** A channel's group memberships changed: who can reach it changed (D-310). Written in the change's transaction. */
  CHANNEL_GROUPS_CHANGED: 'CHANNEL_GROUPS_CHANGED',
  /** A script that the Mirth import made as a draft was accepted or replaced, and may run (D-532). Written in the transaction of the save or import. */
  MIRTH_DRAFT_ACCEPTED: 'MIRTH_DRAFT_ACCEPTED',
  /** An API key was issued, with its permissions, scope and end (D-313); its role and assignment rows follow the usual grant actions. */
  API_KEY_ISSUED: 'API_KEY_ISSUED',
  /** An API key's read was refused at its daily row ceiling; recorded once a day per key (D-313). */
  API_KEY_ROW_CEILING_REACHED: 'API_KEY_ROW_CEILING_REACHED',
  /** An API key's secret was replaced, by whom (now its issuer), and whether the old one still works for a while. */
  API_KEY_REPLACED: 'API_KEY_REPLACED',
  /** A user who issued API keys was disabled or deleted: every key they still issued was disabled, after any taken over (D-322). */
  API_KEYS_OFFBOARDED: 'API_KEYS_OFFBOARDED',
  /** An API key was revoked, with the reason. Revoking also disables the key's user (USER_ENABLED_CHANGED). */
  API_KEY_REVOKED: 'API_KEY_REVOKED',
  /** A user was enabled or disabled (deleting one disables it); written in the change's transaction. */
  USER_ENABLED_CHANGED: 'USER_ENABLED_CHANGED',
  /** Someone with the server's shell let a named administrator back in (D-632); nobody was signed in, so it has no user. Written in the change's transaction. */
  ADMIN_RECOVERED: 'ADMIN_RECOVERED',
  /** The single sign-on settings changed, with what they were and are now, and whether the client secret was replaced: never the secret (D-633). Written in the change's transaction. */
  SINGLE_SIGN_ON_CHANGED: 'SINGLE_SIGN_ON_CHANGED',
  /** An identity at the sign-in provider may, or may no longer, sign in as a user (D-633); written in the change's transaction. */
  IDENTITY_LINKED: 'IDENTITY_LINKED',
  IDENTITY_UNLINKED: 'IDENTITY_UNLINKED',
  /** A user's email or name changed, with what it was and is now (D-379); written in the change's transaction. */
  USER_DETAILS_CHANGED: 'USER_DETAILS_CHANGED',
  /** Every role, assignment, membership and disabled user, from record_grant_baseline() (migration 0022, the seed): where the access replay starts. */
  GRANT_BASELINE: 'GRANT_BASELINE',
} as const;

export type AuditAction = (typeof AUDIT_ACTION)[keyof typeof AUDIT_ACTION];

/** Recorded in the audit log and the file's header (D-312); one line, so it cannot break out of a CSV header comment. */
function reasonSchema(missing: string): z.ZodString {
  return z.string().trim().min(3, missing).max(500).refine((v) => !/[\r\n]/.test(v), 'The reason must be one line.');
}

export const exportReasonSchema = reasonSchema('Say why you are exporting this (at least 3 characters).');

export const purgeDeletedChannelSchema = z.object({ reason: reasonSchema('Say why you are removing the messages (at least 3 characters).') });

export type PurgeDeletedChannelInput = z.infer<typeof purgeDeletedChannelSchema>;

export const backupExportQuerySchema = z.object({ reason: exportReasonSchema });

export type BackupExportQuery = z.infer<typeof backupExportQuerySchema>;

/** `action` is a comma-separated list. */
export const auditListQuerySchema = z.object({
  // A deeper page is a huge OFFSET; filter by date instead.
  page: z.coerce.number().int().positive().max(10_000).default(1),
  pageSize: z.coerce.number().int().positive().max(100).default(25),
  action: z.string().optional(),
  outcome: z.enum(['SUCCESS', 'FAILURE']).optional(),
  userId: idSchema.optional(),
  channelId: idSchema.optional(),
  startDate: z.string().datetime({ offset: true }).optional(),
  endDate: z.string().datetime({ offset: true }).optional(),
});

export type AuditListQuery = z.infer<typeof auditListQuerySchema>;

/** Audit rows are keyed by id and the time they occurred (the partition key). */
export const auditIdParamSchema = z.object({
  id: z.coerce.number().int().positive(),
});

export type AuditIdParam = z.infer<typeof auditIdParamSchema>;
