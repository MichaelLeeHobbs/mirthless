import { describe, it, expect } from 'vitest';
import { codePointName, loneSurrogate } from '../lone-surrogate.js';

describe('loneSurrogate', () => {
  it.each([
    ['nothing', ''],
    ['no character outside the first plane', 'M\u00fcl \ufffd'],
    ['whole pairs, side by side too', 'a\ud83d\ude00\ud83d\ude00'],
  ])('finds none in %s', (_what, text) => {
    expect(loneSurrogate(text)).toBeNull();
  });

  it.each([
    ['a first half at the end', 'OBX|\ud83d', 'U+D83D'],
    ['a first half before another pair', '\ud83d\ud83d\ude00', 'U+D83D'],
    ['a second half', '\ude00 a', 'U+DE00'],
    ['halves in the wrong order', '\ude00\ud83d', 'U+DE00'],
  ])('names %s', (_what, text, name) => {
    expect(loneSurrogate(text)).toBe(name);
  });
});

describe('codePointName', () => {
  it.each([['\t', 'U+0009'], ['\u2019', 'U+2019'], ['\ud83d\ude00', 'U+1F600']])('names %j', (text, name) => {
    expect(codePointName(text)).toBe(name);
  });
});
