// The replay of stored messages, as the Tests tab asks for it (#345, D-607).

import type { ChannelReplay, ReplayedMessage, ReplayInput, ReplayReason } from '@galvanigraph/core-models';

interface Following {
  /** With all that is known so far. */
  readonly onProgress: (replay: ChannelReplay) => void;
  readonly signal: AbortSignal;
}

const notRun = ({ messages }: ChannelReplay): number[] => messages.filter((m) => m.verdict === 'NOT_RUN').map((m) => m.messageId);

/** The server ends a request after some of the messages when they take long, so this asks again for the rest while that gets further. */
export async function replayLast(last: number, ask: (input: ReplayInput) => Promise<ChannelReplay>, { onProgress, signal }: Following): Promise<void> {
  let replay = await ask({ last });
  onProgress(replay);
  for (let left = notRun(replay); left.length > 0 && !signal.aborted;) {
    const next = await ask({ messageIds: left });
    if (next.deployedRevision !== replay.deployedRevision || next.savedRevision !== replay.savedRevision) {
      throw new Error('The channel was saved or deployed meanwhile, so the rest was not compared with the same versions. Compare the messages again.');
    }
    const ran = new Map(next.messages.filter((m) => m.verdict !== 'NOT_RUN').map((m) => [m.messageId, m]));
    if (ran.size === 0) return;
    replay = { ...replay, messages: replay.messages.map((m) => ran.get(m.messageId) ?? m) };
    onProgress(replay);
    left = notRun(replay);
  }
}

const REASONS: Readonly<Record<ReplayReason, string>> = {
  GONE: 'The message was deleted.',
  NOT_FINISHED: 'The message is not done yet.',
  NOT_KEPT: "The channel's storage mode did not keep what came in.",
  CALL: 'A script asks another system, and what that gave is not stored.',
  ANSWER: 'What a destination was answered then is not stored.',
  ANSWER_STATUS: 'A script may read the HTTP status or headers of an answer, which are not stored.',
  CONFIGURATION: 'The channel uses a configuration entry that is not there, or that you may not read.',
  GLOBAL_MAP: 'A script may read the global map, which you may not.',
  GLOBAL_CHANNEL_MAP: 'A script uses what earlier messages left in the global channel map, which is not known.',
  SETTINGS: 'The settings of a destination cannot be read.',
  STOPPED: 'It could not be run to its end.',
};

export function reasonText(reason: ReplayReason): string {
  return REASONS[reason];
}

const ORDER: ReadonlyArray<ReplayedMessage['verdict']> = ['DIFFERS', 'NOT_COMPARABLE', 'NOT_RUN'];

/** What somebody has to look at, what differs first. */
export function toLookAt(messages: readonly ReplayedMessage[]): readonly ReplayedMessage[] {
  return ORDER.flatMap((verdict) => messages.filter((m) => m.verdict === verdict));
}
