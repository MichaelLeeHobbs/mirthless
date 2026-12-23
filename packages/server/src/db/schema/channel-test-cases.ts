import { integer, json, pgTable, text, timestamp, uniqueIndex, uuid, varchar } from 'drizzle-orm/pg-core';
import type { ChannelTestCase, ExpectedTestResult } from '@galvanigraph/core-models';
import { channels } from './channels.js';

export const channelTestCases = pgTable('channel_test_cases', {
  id: uuid('id').primaryKey().defaultRandom(),
  channelId: uuid('channel_id')
    .notNull()
    .references(() => channels.id, { onDelete: 'cascade' }),
  name: varchar('name', { length: 255 }).notNull(),
  description: text('description').notNull(),
  // Not jsonb, which refuses U+0000 and half of a surrogate pair. A message can hold both.
  case: json('test_case').$type<ChannelTestCase>().notNull(),
  expected: json('expected').$type<ExpectedTestResult>().notNull(),
  revision: integer('revision').notNull().default(1),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex('channel_test_cases_channel_name').on(table.channelId, table.name),
]);
