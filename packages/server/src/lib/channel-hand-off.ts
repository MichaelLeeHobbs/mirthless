// A Channel Writer's send waits for the target channel's whole pipeline, unless the target answers on
// receipt, so a server stop can end it
// after the target recorded the message. The target records it on the sender's message as well
// (`CONTENT_TYPE.HAND_OFF`), and the send removes that once the target has answered: a send that
// finds one follows an interrupted one, and does not make a second message in the target (D-403).

import { setTimeout as pause } from 'node:timers/promises';
import { z } from 'zod/v4';
import { tryCatch, type Result } from 'stderr-lib';
import { idSchema, wholeNumberSchema } from '@galvanigraph/core-models';
import type { DestinationResponse, HandOff } from '@galvanigraph/engine';

// A source map stored before #686 holds the message id as text.
const positiveWholeNumber = wholeNumberSchema(1);
const handOffSchema = z.object({ channelId: idSchema, messageId: positiveWholeNumber, metaDataId: positiveWholeNumber });
const handedToSchema = z.object({ channelId: idSchema, messageId: positiveWholeNumber });
type HandedTo = z.infer<typeof handedToSchema>;

/** The statuses the pipeline writes only when it is done with the message. */
export const FINISHED: ReadonlySet<string> = new Set(['SENT', 'FILTERED', 'ERROR']);
const POLL_MS = 1_000;

/** The send a Channel Writer's source map names (channel-dispatcher.ts), or null. */
export function handOffIn(sourceMap: Readonly<Record<string, unknown>>): HandOff | null {
  if (sourceMap['connectorType'] !== 'CHANNEL') return null;
  const parsed = handOffSchema.safeParse({
    channelId: sourceMap['sourceChannelId'], messageId: sourceMap['sourceMessageId'], metaDataId: sourceMap['sourceMetaDataId'],
  });
  return parsed.success ? parsed.data : null;
}

export interface HandOffStore {
  readonly handedTo: (send: HandOff) => Promise<Result<string | null>>;
  readonly forget: (send: HandOff) => Promise<Result<void>>;
  /** The source of a message; an ERROR that the channel's response mode does not report is SENT. */
  readonly reported: (channelId: string, messageId: number) => Promise<Result<{ readonly processed: boolean; readonly status: string | null } | null>>;
  readonly isStarted: (channelId: string) => boolean;
  readonly onRepeat: (send: HandOff, to: HandedTo) => void;
  readonly onUnread: (send: HandOff, error: Error) => void;
  /** Until the next look at an unfinished target message; resolves early when the signal aborts. */
  readonly pause: (signal: AbortSignal) => Promise<void>;
}

export function pauseBeforeNextLook(signal: AbortSignal): Promise<void> {
  return pause(POLL_MS, undefined, { signal }).catch(() => undefined);
}

export interface ChannelSend {
  readonly key: HandOff;
  /** The channel the destination sends to now; null when that cannot be told, or for a first send, which nothing came before. */
  readonly target: string | null;
  readonly halt: AbortSignal;
  /** The halt and how long to wait for an unfinished target message. The send after it has a time limit of its own. */
  readonly waitUntil: AbortSignal;
  readonly send: () => Promise<Result<DestinationResponse>>;
}

const HALTED = 'HALTED';

interface Earlier {
  readonly to: HandedTo;
  readonly outcome: 'DELIVERED' | 'FAILED' | 'UNFINISHED';
}

/**
 * Sends, unless the target finished the message an interrupted send of the same destination handed it:
 * then the send reads what a send that returned would have (D-393, D-480). One it still has when the
 * wait is over is an ERROR that a queue tries again, which looks again (D-506). When unsure, it
 * sends: a target message that is gone, or is not finished once its channel stops, is sent again.
 */
export async function sendOnce(channelSend: ChannelSend, store: HandOffStore): Promise<Result<DestinationResponse>> {
  const earlier = await finishedBefore(channelSend, store);
  if (earlier === HALTED) return { ok: false, value: null, error: new Error('Interrupted: the channel was halted') } as Result<DestinationResponse>;
  const result = earlier === null ? await channelSend.send() : { ok: true as const, value: asSent(earlier), error: null };
  // A failure that may be retried made no message in the target: a record left by an interrupted send still names its message.
  const settled = result.ok && (result.value.status === 'SENT' || result.value.final === true);
  if (!settled) return result;
  const forgotten = await store.forget(channelSend.key);
  if (!forgotten.ok) store.onUnread(channelSend.key, forgotten.error);
  return result;
}

function asSent({ to, outcome }: Earlier): DestinationResponse {
  const id = String(to.messageId);
  switch (outcome) {
    case 'DELIVERED':
      return { status: 'SENT', content: `messageId=${id}` };
    case 'FAILED':
      return { status: 'ERROR', content: '', errorMessage: `Target channel ${to.channelId} recorded message ${id}, from a send a server stop interrupted, with an ERROR status`, final: true, answered: true };
    case 'UNFINISHED':
      return { status: 'ERROR', content: '', errorMessage: `Target channel ${to.channelId} has not finished message ${id}, which an earlier send of this message made there, so it was not sent a second time` };
  }
}

async function finishedBefore({ key, target, halt, waitUntil }: ChannelSend, store: HandOffStore): Promise<Earlier | null | typeof HALTED> {
  if (target === null) return null;
  const stored = await store.handedTo(key);
  if (!stored.ok) {
    store.onUnread(key, stored.error);
    return null;
  }
  const to = stored.value === null ? null : parsedHandedTo(stored.value);
  // Sent to another channel now: a live send would go there.
  if (to === null || to.channelId !== target) return null;
  for (;;) {
    const state = await store.reported(to.channelId, to.messageId);
    if (!state.ok) {
      store.onUnread(key, state.error);
      return null;
    }
    const found = state.value;
    if (found !== null && FINISHED.has(found.status ?? '')) {
      store.onRepeat(key, to);
      return { to, outcome: found.status === 'ERROR' ? 'FAILED' : 'DELIVERED' };
    }
    if (found === null || found.processed) return null;
    if (halt.aborted) return HALTED;
    // Not finished, and nothing finishes it now.
    if (!store.isStarted(to.channelId)) return null;
    if (waitUntil.aborted) return { to, outcome: 'UNFINISHED' };
    await store.pause(waitUntil);
  }
}

function parsedHandedTo(text: string): HandedTo | null {
  const parsed = tryCatch((): unknown => JSON.parse(text));
  if (!parsed.ok) return null;
  const read = handedToSchema.safeParse(parsed.value);
  return read.success ? read.data : null;
}
