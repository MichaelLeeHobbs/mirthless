import { describe, it, expect } from 'vitest';
import { trimEndOf } from '../trim-end-of.js';

/** Every text of up to `length` of these characters. */
function textsOf(characters: readonly string[], length: number): readonly string[] {
  const texts = [''];
  let longest = [''];
  for (let i = 0; i < length; i += 1) {
    longest = longest.flatMap((text) => characters.map((character) => text + character));
    texts.push(...longest);
  }
  return texts;
}

describe('trimEndOf', () => {
  it.each([
    ['one character at the end', '1500', '0', '15'],
    ['any of several, in any order', 'A\r\n\n\r', '\r\n', 'A'],
    ['nothing before or between the rest', '\n A\n B\n', '\n', '\n A\n B'],
    ['nothing from a text that ends otherwise', 'A\n ', '\n', 'A\n '],
    ['the whole of a text that has no other character', '0000', '0', ''],
    ['nothing from an empty text', '', '0', ''],
    ['nothing when no character is given', 'A0', '', 'A0'],
    ['a character that means something in a pattern as itself', 'a-z].', '].', 'a-z'],
  ])('takes %s', (_label, text, characters, expected) => {
    expect(trimEndOf(text, characters)).toBe(expected);
  });

  it.each([
    ['\r\n', /[\r\n]+$/, ['\r', '\n', ' ', 'A']],
    ['0', /0+$/, ['0', '1', '\n', '.']],
    ['\0 ', /[\0 ]+$/, ['\0', ' ', '\n', '1']],
    ['/', /\/+$/, ['/', 'a', '\n', '?']],
  ] as const)('gives what the pattern for %j gives, for every short text', (characters, pattern, alphabet) => {
    const different = textsOf(alphabet, 6).filter((text) => trimEndOf(text, characters) !== text.replace(pattern, ''));
    expect(different).toEqual([]);
  });

  it('takes time that follows the length for a long run that is not at the end', () => {
    const text = '0'.repeat(60_000) + '1';
    const start = performance.now();
    expect(trimEndOf(text, '0')).toBe(text);
    expect(performance.now() - start).toBeLessThan(500);
  });
});
