// Scripts read and write collections through getCollection(); see docs/design/10-collections.md.

import { sql } from 'drizzle-orm';
import { pgTable, uuid, varchar, text, timestamp, integer, jsonb, index } from 'drizzle-orm/pg-core';

export const collections = pgTable('collections', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: varchar('name', { length: 255 }).notNull().unique(),
  description: text('description').notNull().default(''),
  indexedFields: jsonb('indexed_fields').notNull().$type<readonly string[]>(),
  /** Null: never expire. */
  defaultTtlSeconds: integer('default_ttl_seconds'),
  revision: integer('revision').notNull().default(1),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export type Collection = typeof collections.$inferSelect;
export type NewCollection = typeof collections.$inferInsert;

/** Append-only: many records may share the same field values. */
export const collectionRecords = pgTable('collection_records', {
  id: uuid('id').primaryKey().defaultRandom(),
  collectionId: uuid('collection_id')
    .notNull()
    .references(() => collections.id, { onDelete: 'cascade' }),
  fields: jsonb('fields').notNull().$type<Record<string, string | number | boolean>>(),
  /** Opaque stored value — scripts parse it. */
  payload: text('payload'),
  /** From then on scripts do not find the record, and the daily cleanup deletes it; null = never. */
  expireAt: timestamp('expire_at', { withTimezone: true }),
  /** A script's write raises it too, so that no person saves over that unseen (D-442). */
  revision: integer('revision').notNull().default(1),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  // GIN over fields for @> containment (equality match on any subset).
  index('collection_records_fields_idx').using('gin', table.fields),
  // Newest-wins hot path: exact key group then newest first.
  index('collection_records_created_idx').on(table.collectionId, table.createdAt.desc()),
  // For the daily cleanup: expiring rows only.
  index('collection_records_expire_idx').on(table.expireAt).where(sql`expire_at is not null`),
]);

export type CollectionRecord = typeof collectionRecords.$inferSelect;
export type NewCollectionRecord = typeof collectionRecords.$inferInsert;
