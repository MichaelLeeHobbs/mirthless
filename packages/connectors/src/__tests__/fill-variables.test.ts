import { describe, it, expect } from 'vitest';
import { attemptSend, fillVariables, UnsendableError } from '../base.js';

const variables: Readonly<Record<string, unknown>> = {
  x: 'v',
  none: null,
  obj: { a: 1 },
  big: 10n,
  ref: '${x}',
};

describe('attemptSend', () => {
  it('makes an error that no retry can help final, and leaves any other to be retried', async () => {
    expect(await attemptSend(() => Promise.reject(new UnsendableError('no')))).toMatchObject({ ok: true, value: { status: 'ERROR', content: '', errorMessage: 'no', final: true } });
    expect(await attemptSend(() => Promise.reject(new Error('down')))).toMatchObject({ ok: false, error: { message: 'down' } });
    expect(await attemptSend(() => Promise.resolve({ status: 'SENT', content: 'AA' }))).toMatchObject({ ok: true, value: { status: 'SENT', content: 'AA' } });
  });
});

describe('fillVariables', () => {
  it.each([
    ['a plain name', '<${x}>', '<v>'],
    ['a padded name', '<${ x }>', '<v>'],
    ['a missing name', '<${y}>', '<${y}>'],
    ['a null value', '<${none}>', '<${none}>'],
    ['an object value', '<${obj}>', '<{"a":1}>'],
    ['a bigint value', '<${big}>', '<10>'],
    ['an inherited key', '<${toString}>', '<${toString}>'],
    ['a value containing ${x}', '<${ref}>', '<${x}>'],
  ])('fills %s by the shared rule', (_label, text, expected) => {
    expect(fillVariables(text, { variables })).toBe(expected);
  });

  it('returns the text unchanged when the message has no variables', () => {
    expect(fillVariables('<${x}>', {})).toBe('<${x}>');
  });

  it('refuses a value with half of a surrogate pair, which would be sent as U+FFFD', () => {
    expect(() => fillVariables('/patients/${name}', { variables: { name: 'a\ud83d' } })).toThrow('half of a character (U+D83D)');
    expect(fillVariables('/patients/${name}', { variables: { name: '\ud83d\ude00', other: '\ud83d' } })).toBe('/patients/\ud83d\ude00');
  });
});
