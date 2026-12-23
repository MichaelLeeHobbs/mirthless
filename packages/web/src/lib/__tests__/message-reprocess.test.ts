import { describe, it, expect } from 'vitest';
import { reprocessNotice, reprocessProblems } from '../message-reprocess.js';

describe('reprocessNotice', () => {
  it('warns of messages that the answer says nothing about', () => {
    expect(reprocessNotice({ requested: 3, reprocessed: 1, results: [{ messageId: 1, newMessageId: 9 }] })).toEqual([
      'Reprocessed 1/3. It is not known whether 2 more were reprocessed. Look for new messages in the channel before you reprocess them again.', 'warning',
    ]);
  });

  it('says of a message without a new one or a refusal that nothing is known of it', () => {
    const result = { requested: 1, reprocessed: 0, results: [{ messageId: 4 }] };
    expect(reprocessNotice(result)).toEqual([
      'Reprocessed 0/1. It is not known whether these were reprocessed: #4. Look for new messages in the channel before you reprocess them again.', 'warning',
    ]);
    expect(reprocessProblems(result)).toEqual([
      '#4: It is not known whether it was reprocessed. Look for a new message in the channel before you reprocess it again.',
    ]);
  });

  it('gives the reason of a refusal', () => {
    const result = { requested: 1, reprocessed: 0, results: [{ messageId: 4, error: 'Raw content was pruned', code: 'CONFLICT' }] };
    expect(reprocessNotice(result)).toEqual(['Reprocessed 0/1; 1 failed: #4', 'warning']);
    expect(reprocessProblems(result)).toEqual(['#4: Raw content was pruned']);
  });
});
