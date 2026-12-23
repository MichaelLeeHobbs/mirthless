import { z } from 'zod/v4';
import { exportReasonSchema } from './audit.schema.js';

/** What the message list and its export are filtered by (#835). */
const messageFilterSchema = z.object({
  status: z
    .union([
      z.enum(['RECEIVED', 'FILTERED', 'TRANSFORMED', 'SENT', 'QUEUED', 'ERROR', 'PENDING']),
      z.array(z.enum(['RECEIVED', 'FILTERED', 'TRANSFORMED', 'SENT', 'QUEUED', 'ERROR', 'PENDING'])),
    ])
    .optional()
    .transform((val) => {
      if (val === undefined) return undefined;
      return Array.isArray(val) ? val : [val];
    }),
  receivedFrom: z.coerce.date().optional(),
  receivedTo: z.coerce.date().optional(),
  metaDataId: z.coerce.number().int().nonnegative().optional(),
  messageId: z.coerce.number().int().positive().optional(),
  contentSearch: z.string().max(500).optional(),
  /** A custom metadata column: with metaDataValue, messages whose column equals it; alone, messages that have the column. */
  metaDataColumn: z.string().min(1).max(255).optional(),
  metaDataValue: z.string().max(500).optional(),
});

export type MessageFilter = z.infer<typeof messageFilterSchema>;

const valueHasColumn = (filter: { readonly metaDataColumn?: string | undefined; readonly metaDataValue?: string | undefined }): boolean =>
  filter.metaDataValue === undefined || filter.metaDataColumn !== undefined;
const VALUE_HAS_COLUMN = { path: ['metaDataColumn'], message: 'Say which metadata column has the value' };

export const messageSearchQuerySchema = messageFilterSchema.extend({
  limit: z.coerce.number().int().positive().max(100).default(25),
  offset: z.coerce.number().int().nonnegative().default(0),
  sort: z.enum(['receivedAt', 'messageId', 'status']).default('receivedAt'),
  sortDir: z.enum(['asc', 'desc']).default('desc'),
}).refine(valueHasColumn, VALUE_HAS_COLUMN);

export type MessageSearchQuery = z.infer<typeof messageSearchQuerySchema>;

/** Refuses a filter it does not know: an export without it would hold other patients' messages (#835). */
export const messageExportQuerySchema = messageFilterSchema.extend({
  format: z.enum(['csv', 'json']).default('csv'),
  // Hard cap of 10k rows keeps a metadata export bounded and memory-safe.
  limit: z.coerce.number().int().positive().max(10_000).default(10_000),
  // Decrypted raw content (PHI), audited. Parsed explicitly so the query string "false" is not coerced to true.
  includeContent: z
    .preprocess((v) => v === 'true' || v === true || v === '1', z.boolean())
    .default(false),
  reason: exportReasonSchema,
}).strict().refine(valueHasColumn, VALUE_HAS_COLUMN);

export type MessageExportQuery = z.infer<typeof messageExportQuerySchema>;
