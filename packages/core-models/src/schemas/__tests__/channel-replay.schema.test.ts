import { describe, expect, it } from 'vitest';
import { MAX_REPLAYED_MESSAGES, replaySchema } from '../channel-replay.schema.js';

describe('A request to replay messages', () => {
  it.each([{ last: MAX_REPLAYED_MESSAGES }, { messageIds: [3, 1] }])('names the last messages, or some of them: %j', (given) => {
    expect(replaySchema.parse(given)).toEqual(given);
  });

  it.each([
    {}, { last: 1, messageIds: [1] }, { last: 0 }, { last: MAX_REPLAYED_MESSAGES + 1 }, { messageIds: [] },
    { messageIds: Array.from({ length: MAX_REPLAYED_MESSAGES + 1 }, (_, i) => i + 1) }, { last: 1, version: 'SAVED' },
  ])('is refused when it names both, neither, too many or something else', (given) => {
    expect(replaySchema.safeParse(given).success).toBe(false);
  });
});
