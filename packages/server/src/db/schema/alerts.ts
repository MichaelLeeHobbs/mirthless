import { pgTable, uuid, varchar, text, timestamp, boolean, integer, jsonb, primaryKey, index } from 'drizzle-orm/pg-core';
import { certificates } from './certificates.js';
import { channels } from './channels.js';

export const alerts = pgTable('alerts', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: varchar('name', { length: 255 }).notNull().unique(),
  description: text('description').default(''),
  enabled: boolean('enabled').notNull().default(true),
  revision: integer('revision').notNull().default(1),
  triggerType: varchar('trigger_type', { length: 30 }).notNull(),
  triggerScript: text('trigger_script'),
  subjectTemplate: text('subject_template'),
  bodyTemplate: text('body_template'),
  reAlertIntervalMs: integer('re_alert_interval_ms'),
  maxAlerts: integer('max_alerts'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const alertChannels = pgTable('alert_channels', {
  alertId: uuid('alert_id')
    .notNull()
    .references(() => alerts.id, { onDelete: 'cascade' }),
  channelId: uuid('channel_id')
    .notNull()
    .references(() => channels.id, { onDelete: 'cascade' }),
}, (table) => [
  primaryKey({ columns: [table.alertId, table.channelId] }),
]);

export const alertActions = pgTable('alert_actions', {
  id: uuid('id').primaryKey().defaultRandom(),
  alertId: uuid('alert_id')
    .notNull()
    .references(() => alerts.id, { onDelete: 'cascade' }),
  actionType: varchar('action_type', { length: 30 }).notNull(),
  recipients: jsonb('recipients').notNull().$type<ReadonlyArray<string>>(),
  properties: jsonb('properties').$type<Record<string, unknown>>(),
  /** The URL and the secrets of a webhook, encrypted. Only the engine reads it (D-528). */
  sealed: text('sealed'),
  /** Its place in the editor's list. */
  position: integer('position').notNull().default(0),
});

/** Those under way, and of each action the last that failed. Never the text of the alert, which can hold PHI (D-527). */
export const alertDeliveries = pgTable('alert_deliveries', {
  id: uuid('id').primaryKey(),
  alertId: uuid('alert_id')
    .notNull()
    .references(() => alerts.id, { onDelete: 'cascade' }),
  actionId: uuid('action_id')
    .notNull()
    .references(() => alertActions.id, { onDelete: 'cascade' }),
  /** What the alert is about. Null: a certificate. */
  channelId: uuid('channel_id'),
  attempts: integer('attempts').notNull().default(0),
  lastError: text('last_error'),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
  /** Null while it is under way. */
  failedAt: timestamp('failed_at', { withTimezone: true }),
}, (table) => [
  index('alert_deliveries_alert_id_idx').on(table.alertId),
  index('alert_deliveries_action_id_idx').on(table.actionId),
]);

/** What each action of an alert last said of a certificate, so that no check and no restart says it again (D-661). */
export const alertCertificateNotices = pgTable('alert_certificate_notices', {
  actionId: uuid('action_id')
    .notNull()
    .references(() => alertActions.id, { onDelete: 'cascade' }),
  certificateId: uuid('certificate_id')
    .notNull()
    .references(() => certificates.id, { onDelete: 'cascade' }),
  /** An alert that was changed begins again, as every other does. */
  alertRevision: integer('alert_revision').notNull(),
  /** A certificate that was replaced under the same id begins again. */
  fingerprint: varchar('fingerprint', { length: 95 }).notNull(),
  /** One of CERTIFICATE_NOTICE_DAYS. */
  days: integer('days').notNull(),
  /** When a check gave it out to be sent. */
  takenAt: timestamp('taken_at', { withTimezone: true }).notNull(),
  /** Null: it is not known to have arrived, so a later check gives it out again. */
  deliveredAt: timestamp('delivered_at', { withTimezone: true }),
}, (table) => [
  primaryKey({ columns: [table.actionId, table.certificateId] }),
]);

export type Alert = typeof alerts.$inferSelect;
export type NewAlert = typeof alerts.$inferInsert;
export type AlertChannel = typeof alertChannels.$inferSelect;
export type NewAlertChannel = typeof alertChannels.$inferInsert;
export type AlertAction = typeof alertActions.$inferSelect;
export type NewAlertAction = typeof alertActions.$inferInsert;
