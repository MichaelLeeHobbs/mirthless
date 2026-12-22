import { pgTable, varchar, text, timestamp, integer } from 'drizzle-orm/pg-core';

export const globalScripts = pgTable('global_scripts', {
  scriptType: varchar('script_type', { length: 30 }).primaryKey(),
  script: text('script').notNull().default(''),
  /** JAVASCRIPT or TYPESCRIPT. */
  language: varchar('language', { length: 20 }).notNull().default('JAVASCRIPT'),
  revision: integer('revision').notNull().default(1),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export type GlobalScript = typeof globalScripts.$inferSelect;
export type NewGlobalScript = typeof globalScripts.$inferInsert;
