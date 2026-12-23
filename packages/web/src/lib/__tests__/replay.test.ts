import { describe, expect, it, vi } from 'vitest';
import { REPLAY_REASONS, type ChannelReplay, type ReplayedMessage, type ReplayInput, type ReplayVerdict } from '@galvanigraph/core-models';
import { reasonText, replayLast, toLookAt } from '../replay.js';

const message = (messageId: number, verdict: ReplayVerdict): ReplayedMessage => ({ messageId, receivedAt: null, verdict, reasons: [], differences: [], asStored: null, durationMs: 1 });
const replay = (messages: readonly ReplayedMessage[], savedRevision = 2): ChannelReplay => ({ deployedRevision: 1, savedRevision, settingsChanged: [], messages });

/** Answers each request with the next of `answers`. */
function follow(...answers: readonly ChannelReplay[]): { readonly asked: ReplayInput[]; readonly seen: ChannelReplay[]; readonly stop: AbortController; readonly done: Promise<void> } {
  const asked: ReplayInput[] = [];
  const seen: ChannelReplay[] = [];
  const stop = new AbortController();
  const ask = vi.fn(async (input: ReplayInput) => { asked.push(input); return Promise.resolve(answers[asked.length - 1]!); });
  return { asked, seen, stop, done: replayLast(3, ask, { onProgress: (r) => { seen.push(r); }, signal: stop.signal }) };
}
const verdicts = (r: ChannelReplay | undefined): readonly string[] => (r?.messages ?? []).map((m) => m.verdict);

describe('the replay of the last messages', () => {
  it('asks again for those that were not reached, and keeps the order and what the others came to', async () => {
    const { asked, seen, done } = follow(
      replay([message(3, 'SAME'), message(2, 'NOT_RUN'), message(1, 'NOT_RUN')]), replay([message(2, 'DIFFERS'), message(1, 'NOT_RUN')]), replay([message(1, 'SAME')]),
    );
    await done;
    expect(asked).toEqual([{ last: 3 }, { messageIds: [2, 1] }, { messageIds: [1] }]);
    expect(seen.map(verdicts)).toEqual([['SAME', 'NOT_RUN', 'NOT_RUN'], ['SAME', 'DIFFERS', 'NOT_RUN'], ['SAME', 'DIFFERS', 'SAME']]);
  });

  it('ends when a request gets no further', async () => {
    const { asked, seen, done } = follow(replay([message(1, 'NOT_RUN')]), replay([message(1, 'NOT_RUN')]));
    await done;
    expect(asked).toHaveLength(2);
    expect(seen).toHaveLength(1);
  });

  it('mixes no two versions of the channel', async () => {
    const { seen, done } = follow(replay([message(2, 'SAME'), message(1, 'NOT_RUN')]), replay([message(1, 'SAME')], 3));
    await expect(done).rejects.toThrow('saved or deployed meanwhile');
    expect(seen.map(verdicts)).toEqual([['SAME', 'NOT_RUN']]);
  });

  it('asks for nothing more once it is stopped', async () => {
    const { asked, stop, done } = follow(replay([message(1, 'NOT_RUN')]));
    stop.abort();
    await done;
    expect(asked).toHaveLength(1);
  });
});

it('shows what differs first, and leaves out what came out the same', () => {
  const messages = [message(5, 'NOT_RUN'), message(4, 'SAME'), message(3, 'NOT_COMPARABLE'), message(2, 'DIFFERS'), message(1, 'DIFFERS')];
  expect(toLookAt(messages).map((m) => m.messageId)).toEqual([2, 1, 3, 5]);
});

it.each(REPLAY_REASONS)('says what %s means', (reason) => {
  expect(reasonText(reason)).toMatch(/\.$/);
});
