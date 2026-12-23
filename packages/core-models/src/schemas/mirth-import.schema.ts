import { z } from 'zod/v4';
import type { ImportResult } from './channel-export.schema.js';
import { idSchema } from './id.schema.js';

export const mirthImportSchema = z.strictObject({
  xml: z.string().min(1),
  collisionMode: z.enum(['SKIP', 'OVERWRITE', 'RENAME']),
  dryRun: z.boolean().default(false),
  /** The group new channels join; see GrantService.placeNewChannel (D-310). */
  groupId: idSchema.optional(),
});

export type MirthImportInput = z.infer<typeof mirthImportSchema>;

export type ChannelImportOutcome = 'created' | 'updated' | 'skipped' | 'failed';

/** A script made from Mirth's that nobody has accepted yet. */
export interface MirthDraftReport {
  readonly name: string;
  /** How many pieces of it the import could not convert. */
  readonly left: number;
}

/** What a person has to know of one channel of a Mirth file. */
export interface MirthChannelReport {
  /** The channel's id here. In a preview, a copy has the id of the original: it gets its own when it is imported. */
  readonly id: string;
  readonly name: string;
  /** Whether a channel with the file's id was here before; a deleted one is not. Null when only the file was looked at. */
  readonly isHere: boolean | null;
  readonly disabledInMirth: boolean;
  /** Why it may not run until someone decides (D-301), also for one that is disabled in Mirth. */
  readonly holds: readonly string[];
  /** What differs from Mirth besides, without the channel's name. */
  readonly warnings: readonly string[];
  readonly drafts: readonly MirthDraftReport[];
  /** Null in a preview. */
  readonly outcome: ChannelImportOutcome | null;
}

export interface MirthImportReport {
  /** One for each channel of the file, in its order. */
  readonly reports: readonly MirthChannelReport[];
  /** What belongs to no channel. */
  readonly general: readonly string[];
}

export interface MirthImportAnswer {
  readonly convertResult: MirthImportReport;
  readonly importResult: ImportResult;
  readonly codeTemplates: Pick<ImportResult, 'created' | 'updated' | 'skipped'>;
}
