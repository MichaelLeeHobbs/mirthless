// Stored messages through the deployed and the saved version of a channel, with nothing sent or stored (#345, D-607).

import { z } from 'zod/v4';
import type { TestDifference } from './channel-test-case.schema.js';
import type { ChannelTestResult } from './channel-test.schema.js';

export const MAX_REPLAYED_MESSAGES = 100;

export const replaySchema = z.strictObject({
  messageIds: z.array(z.number().int().positive()).min(1).max(MAX_REPLAYED_MESSAGES).optional(),
  /** The newest that are done. */
  last: z.number().int().positive().max(MAX_REPLAYED_MESSAGES).optional(),
}).refine(({ messageIds, last }) => (messageIds === undefined) !== (last === undefined), { message: 'Give either messageIds or last' });

export type ReplayInput = z.output<typeof replaySchema>;

/** DIFFERS: also when `reasons` names something. NOT_COMPARABLE: nothing differs, and `reasons` says why that proves nothing. NOT_RUN: not reached; ask for it again. */
export type ReplayVerdict = 'SAME' | 'DIFFERS' | 'NOT_COMPARABLE' | 'NOT_RUN';

export const REPLAY_REASONS = [
  /** The message was deleted. */
  'GONE',
  /** It is being processed, or waits in a queue. */
  'NOT_FINISHED',
  /** The message or its source map was not stored, or cannot be read. */
  'NOT_KEPT',
  /** A script asked another system for something, and what that gave is not stored. */
  'CALL',
  /** A destination was sent to, and what it answered then is not known. */
  'ANSWER',
  /** A script may read the HTTP status or headers of an answer, which are not stored. */
  'ANSWER_STATUS',
  /** The channel uses entries of the configuration map that are not there or that the caller may not read. */
  'CONFIGURATION',
  /** The caller may not read the global map. */
  'GLOBAL_MAP',
  /** A script reads what an earlier message may have left in the global channel map, or writes to it. */
  'GLOBAL_CHANNEL_MAP',
  /** The settings of a destination cannot be read. */
  'SETTINGS',
  /** A run did not get to its end. */
  'STOPPED',
] as const;

export type ReplayReason = (typeof REPLAY_REASONS)[number];

/** Without what the message holds. */
export interface ReplayedMessage {
  readonly messageId: number;
  /** Null when the message was not reached, or is gone. */
  readonly receivedAt: string | null;
  readonly verdict: ReplayVerdict;
  readonly reasons: readonly ReplayReason[];
  readonly differences: ReadonlyArray<Pick<TestDifference, 'metaDataId' | 'what'>>;
  /** Whether the deployed version gave what is stored of the message. Null when that is not known. */
  readonly asStored: boolean | null;
  readonly durationMs: number;
}

export interface ReplayedVersions {
  readonly deployedRevision: number;
  readonly savedRevision: number;
  /** The destinations, and 0 for the source, whose connector settings or queue mode differ. No connector runs and nobody knows how often a partner refused, so a replay does not show what that changes. */
  readonly settingsChanged: readonly number[];
}

export interface ChannelReplay extends ReplayedVersions {
  readonly messages: readonly ReplayedMessage[];
}

/** `expected` of a difference is what the deployed version gave, and `actual` what the saved one did. */
export interface ReplayedMessageDetail extends ReplayedVersions {
  readonly message: ReplayedMessage;
  readonly differences: readonly TestDifference[];
  /** Null when the message was not run. */
  readonly deployed: ChannelTestResult | null;
  readonly saved: ChannelTestResult | null;
}
