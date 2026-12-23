import { describe, expect, it } from 'vitest';
import { splitAtDifference } from '../text-difference.js';

describe('two texts split at what differs', () => {
  it.each([
    ['a changed middle', 'DOE^JANE^Q', 'DOE^JOAN^Q', ['DOE^J', 'ANE', '^Q'], ['DOE^J', 'OAN', '^Q']],
    ['a space at the end', 'DOE ', 'DOE', ['DOE', ' ', ''], ['DOE', '', '']],
    ['more of the same character', '1000', '100', ['100', '0', ''], ['100', '', '']],
    ['nothing in common', 'a', 'b', ['', 'a', ''], ['', 'b', '']],
    ['a value and none', 'a', '', ['', 'a', ''], ['', '', '']],
  ])('%s', (_what, before, after, old, now) => {
    expect(splitAtDifference(before, after).map(({ start, differs, end }) => [start, differs, end])).toEqual([old, now]);
  });

  it('never cuts a character in half', () => {
    // The first two share their first half, and the last two their second.
    for (const [a, b] of [['\u{1F600}', '\u{1F601}'], ['\u{1F600}', '\u{1FA00}']] as const) {
      expect(splitAtDifference(`x${a}y`, `x${b}y`)).toEqual([{ start: 'x', differs: a, end: 'y' }, { start: 'x', differs: b, end: 'y' }]);
    }
  });
});
