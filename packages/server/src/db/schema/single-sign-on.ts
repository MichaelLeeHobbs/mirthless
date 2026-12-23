import { sql } from 'drizzle-orm';
import { boolean, check, pgTable, smallint, text, timestamp, unique, uuid, varchar } from 'drizzle-orm/pg-core';
import { users } from './users.js';

/**
 * One row, or none before it is first set. Not rows of system_settings: a restore, an API key and
 * the generic settings routes write those (D-633).
 */
export const singleSignOnSettings = pgTable('single_sign_on_settings', {
  id: smallint('id').primaryKey().default(1),
  enabled: boolean('enabled').notNull(),
  label: varchar('label', { length: 60 }).notNull(),
  issuer: varchar('issuer', { length: 500 }).notNull(),
  clientId: varchar('client_id', { length: 255 }).notNull(),
  /** Encrypted (lib/content-crypto.ts). Null after a change of the issuer without a new one. */
  clientSecret: text('client_secret'),
  allowedDomains: text('allowed_domains').array().notNull(),
  askEachTime: boolean('ask_each_time').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  check('single_sign_on_settings_one_row', sql`${table.id} = 1`),
]);

/** The identity at a provider that signs in as an account. Written only by services/identity.service.ts. */
export const userIdentities = pgTable('user_identities', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  issuer: varchar('issuer', { length: 500 }).notNull(),
  subject: varchar('subject', { length: 255 }).notNull(),
  linkedBy: uuid('linked_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique('user_identities_identity_unique').on(table.issuer, table.subject),
  unique('user_identities_user_issuer_unique').on(table.userId, table.issuer),
]);
