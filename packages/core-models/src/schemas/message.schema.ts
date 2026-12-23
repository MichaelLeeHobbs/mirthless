import { z } from 'zod/v4';
import { exportReasonSchema } from './audit.schema.js';

export const MESSAGE_FILTER_TEXT_MAX = 500;
export const METADATA_COLUMN_NAME_MAX = 255;
export const MESSAGE_PAGE_DEFAULT = 25;
export const MESSAGE_PAGE_MAX = 100;
/** An export is read into memory whole. */
export const MESSAGE_EXPORT_MAX = 10_000;
/** Of stored content, twice the largest message that a source takes by default. The file is built from several copies of it. */
export const MESSAGE_EXPORT_CONTENT_MAX_MB = 100;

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
  contentSearch: z.string().max(MESSAGE_FILTER_TEXT_MAX).optional(),
  /** A custom metadata column: with metaDataValue, messages whose column equals it; alone, messages that have the column. */
  metaDataColumn: z.string().min(1).max(METADATA_COLUMN_NAME_MAX).optional(),
  metaDataValue: z.string().max(MESSAGE_FILTER_TEXT_MAX).optional(),
});

export type MessageFilter = z.infer<typeof messageFilterSchema>;

const valueHasColumn = (filter: { readonly metaDataColumn?: string | undefined; readonly metaDataValue?: string | undefined }): boolean =>
  filter.metaDataValue === undefined || filter.metaDataColumn !== undefined;
const VALUE_HAS_COLUMN = { path: ['metaDataColumn'], message: 'Say which metadata column has the value' };

export const messageSearchQuerySchema = messageFilterSchema.extend({
  limit: z.coerce.number().int().positive().max(MESSAGE_PAGE_MAX).default(MESSAGE_PAGE_DEFAULT),
  offset: z.coerce.number().int().nonnegative().default(0),
  sort: z.enum(['receivedAt', 'messageId']).default('receivedAt'),
  /** A custom metadata column, in the place of `sort`. */
  sortMetaDataColumn: z.string().min(1).max(METADATA_COLUMN_NAME_MAX).optional(),
  sortDir: z.enum(['asc', 'desc']).default('desc'),
}).refine(valueHasColumn, VALUE_HAS_COLUMN);

export type MessageSearchQuery = z.infer<typeof messageSearchQuerySchema>;

/** Refuses a filter it does not know: an export without it would hold other patients' messages (#835). */
export const messageExportQuerySchema = messageFilterSchema.extend({
  format: z.enum(['csv', 'json']).default('csv'),
  limit: z.coerce.number().int().positive().max(MESSAGE_EXPORT_MAX).default(MESSAGE_EXPORT_MAX),
  // Decrypted raw content and attachments (PHI), audited. Parsed explicitly so the query string "false" is not coerced to true.
  includeContent: z
    .preprocess((v) => v === 'true' || v === true || v === '1', z.boolean())
    .default(false),
  reason: exportReasonSchema,
}).strict().refine(valueHasColumn, VALUE_HAS_COLUMN);

export type MessageExportQuery = z.infer<typeof messageExportQuerySchema>;
