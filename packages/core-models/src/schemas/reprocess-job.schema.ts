import { z } from 'zod';
import { idSchema } from './id.schema.js';
import { messageFilterSchema, valueHasColumn, VALUE_HAS_COLUMN } from './message.schema.js';

/** Rows of a job: a message, or a message and a destination. */
export const REPROCESS_JOB_MAX_ITEMS = 100_000;
/** Of more messages than this the person types the number before the job starts. */
export const REPROCESS_CONFIRM_OVER = 100;
export const REPROCESS_MAX_PER_MINUTE = 6_000;
export const REPROCESS_MAX_IDS = 1_000;
export const REPROCESS_MAX_DESTINATIONS = 100;

export const REPROCESS_JOB_STATE = {
  /** Also while it waits for its channel. */
  RUNNING: 'RUNNING',
  /** Every message is done or has failed. */
  DONE: 'DONE',
  CANCELLED: 'CANCELLED',
  /** Before its last message, by itself: `REPROCESS_END` says why. */
  ENDED: 'ENDED',
} as const;
export type ReprocessJobState = typeof REPROCESS_JOB_STATE[keyof typeof REPROCESS_JOB_STATE];

export const REPROCESS_END = {
  DEPLOYED_ANEW: 'DEPLOYED_ANEW',
  CHANNEL_DELETED: 'CHANNEL_DELETED',
  NOT_ALLOWED: 'NOT_ALLOWED',
  NO_PROGRESS: 'NO_PROGRESS',
} as const;
export type ReprocessEnd = typeof REPROCESS_END[keyof typeof REPROCESS_END];

export const REPROCESS_ITEM_STATE = { WAITING: 'WAITING', DONE: 'DONE', FAILED: 'FAILED' } as const;
export type ReprocessItemState = typeof REPROCESS_ITEM_STATE[keyof typeof REPROCESS_ITEM_STATE];

/** Why a message that matches is not in the job (D-680). */
export const REPROCESS_LEFT_OUT = {
  IN_WORK: 'IN_WORK',
  /** On a queue that nothing sends from. */
  QUEUE_HELD: 'QUEUE_HELD',
  /** A newer message of the same original is in the job. */
  OLDER_COPY: 'OLDER_COPY',
  REPROCESSED: 'REPROCESSED',
  /** Delivered to the destination, or it is not known. */
  DELIVERED: 'DELIVERED',
  NOT_STORED: 'NOT_STORED',
} as const;
export type ReprocessLeftOut = typeof REPROCESS_LEFT_OUT[keyof typeof REPROCESS_LEFT_OUT];

const selectionFields = {
  /** Refuses a filter it does not know: without it the job would take other messages. */
  filter: messageFilterSchema.strict().refine(valueHasColumn, VALUE_HAS_COLUMN).optional(),
  messageIds: z.array(z.number().int().positive()).min(1).max(REPROCESS_MAX_IDS).optional(),
  /** Resend to these only. Without it each message is reprocessed whole. */
  destinations: z.array(z.number().int().positive()).min(1).max(REPROCESS_MAX_DESTINATIONS).optional(),
  /** Also those that were reprocessed before, or are delivered to the destination. */
  again: z.boolean().default(false),
};
const oneSource = ({ filter, messageIds }: { readonly filter?: unknown; readonly messageIds?: unknown }): boolean => (filter === undefined) !== (messageIds === undefined);
const ONE_SOURCE = { path: ['filter'], message: 'Give either a filter or message ids' };

export const reprocessPreviewInputSchema = z.object(selectionFields).strict().refine(oneSource, ONE_SOURCE);
export type ReprocessPreviewInput = z.infer<typeof reprocessPreviewInputSchema>;

export const reprocessStartInputSchema = z.object({
  ...selectionFields,
  ratePerMinute: z.number().int().min(1).max(REPROCESS_MAX_PER_MINUTE),
  /** What the preview answered. */
  confirmed: z.object({
    throughId: z.number().int().nonnegative(),
    list: z.string().length(64),
    deployment: z.string().length(64),
  }).strict(),
}).strict().refine(oneSource, ONE_SOURCE);
export type ReprocessStartInput = z.infer<typeof reprocessStartInputSchema>;

export const reprocessJobParamsSchema = z.object({ id: idSchema, jobId: idSchema });

export const REPROCESS_ITEMS_PAGE = 50;
export const reprocessItemsQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  state: z.enum(REPROCESS_ITEM_STATE).optional(),
});
export type ReprocessItemsQuery = z.infer<typeof reprocessItemsQuerySchema>;

export interface ReprocessPreview {
  /** With `destinations`, a message counts once for each of them in `items`. */
  readonly items: number;
  readonly messages: number;
  readonly receivedFrom: string | null;
  readonly receivedTo: string | null;
  /** The destinations the messages go to, and how many of them each already has. */
  readonly destinations: readonly { readonly metaDataId: number; readonly name: string; readonly delivered: number }[];
  readonly leftOut: Readonly<Partial<Record<ReprocessLeftOut, number>>>;
  readonly confirmed: ReprocessStartInput['confirmed'];
}

export interface ReprocessJobView {
  readonly id: string;
  readonly state: ReprocessJobState;
  readonly endReason: ReprocessEnd | null;
  readonly startedBy: string | null;
  readonly startedAt: string;
  readonly endedAt: string | null;
  readonly destinations: readonly number[] | null;
  readonly ratePerMinute: number;
  readonly total: number;
  readonly done: number;
  readonly failed: number;
  /** Of the messages it made or put on a queue: those that ended in ERROR at a destination, and those not at an end. */
  readonly ended: { readonly error: number; readonly underWay: number };
  /** Why nothing is done now, or null: the state of its channel. */
  readonly waitsFor: string | null;
}

export interface ReprocessItemView {
  readonly messageId: number;
  readonly metaDataId: number | null;
  readonly state: ReprocessItemState;
  readonly newMessageId: number | null;
  readonly reason: string | null;
}

export interface ReprocessItemPage {
  readonly items: readonly ReprocessItemView[];
  readonly total: number;
}
