import { describe, it, expect } from 'vitest';
import { firstUnknown } from '../unknown-field.js';

describe('a field that a schema left out', () => {
  it.each<[string, unknown, unknown, string | null]>([
    ['none', { a: 1, b: [{ c: 1 }] }, { a: 1, b: [{ c: 1, d: 2 }], e: 1 }, null],
    ['at the top', { a: 1, x: undefined }, { a: 1 }, 'x'],
    ['in a list', { steps: [{ name: 'a' }, { naem: 'b' }] }, { steps: [{ name: 'a' }, {}] }, 'steps[1].naem'],
    ['in an object that has the name of an inherited one', { a: { toString: 1 } }, { a: {} }, 'a.toString'],
  ])('is named by where it is: %s', (_what, input, parsed, field) => {
    expect(firstUnknown(input, parsed)).toBe(field);
  });
});
