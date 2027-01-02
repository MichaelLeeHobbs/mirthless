import { describe, expect, it } from 'vitest';
import { RecipientLog } from '../recipient-replies.js';

const WARD = 'RCPT TO:<ward@example.com>';
const GONE = 'RCPT TO:<gone@example.com>';

/** `C` is the client's line, `S` the server's. */
function after(...lines: readonly (readonly ['C' | 'S', string])[]): ReturnType<RecipientLog['replies']> {
  const log = new RecipientLog();
  for (const [side, line] of lines) log.debug({ tnx: side === 'C' ? 'client' : 'server' }, line);
  return log.replies();
}

const GREETING = [['S', '220 test ESMTP'], ['C', 'EHLO here'], ['S', '250-test\n250 OK']] as const;

describe('RecipientLog', () => {
  it('pairs each reply with its recipient when the server takes one command at a time', () => {
    expect(after(
      ...GREETING, ['C', 'MAIL FROM:<a@example.com>'], ['S', '250 ok'], ['C', GONE], ['S', '550 no such user'], ['C', WARD], ['S', '250 ok'], ['C', 'DATA'], ['S', '354 go'], ['S', '554 refused'],
    )).toEqual({ asked: 2, refused: ['gone@example.com'] });
  });

  it('pairs them in their order when the whole envelope is sent at once', () => {
    expect(after(
      ...GREETING, ['C', 'MAIL FROM:<a@example.com>'], ['C', WARD], ['C', GONE], ['C', 'DATA'], ['S', '250 ok'], ['S', '250 ok'], ['S', '452 try later'], ['S', '354 go'],
    )).toEqual({ asked: 2, refused: ['gone@example.com'] });
  });

  it('is not put out of step by a sign-in whose replies do not match its commands', () => {
    expect(after(
      ...GREETING, ['C', 'AUTH LOGIN'], ['C', 'secret'], ['S', '235 ok'], ['C', 'MAIL FROM:<a@example.com>'], ['S', '250 ok'], ['C', GONE], ['S', '550 no'],
    )).toEqual({ asked: 1, refused: ['gone@example.com'] });
  });

  it('knows nothing of recipients when none was asked', () => {
    expect(after(...GREETING, ['C', 'MAIL FROM:<a@example.com>'], ['S', '550 no'])).toEqual({ asked: 0, refused: [] });
  });
});
