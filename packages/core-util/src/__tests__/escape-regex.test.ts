import { describe, expect, it } from 'vitest';
import { escapeRegex } from '../escape-regex.js';

describe('escapeRegex', () => {
  it.each(['application/fhir+xml', '.*+?^${}()|[]\\', '~', ''])('matches the text, and nothing else: %s', (text) => {
    const pattern = new RegExp(`^${escapeRegex(text)}$`);
    expect(pattern.test(text)).toBe(true);
    expect(pattern.test(`${text}x`)).toBe(false);
  });

  it('takes no character for a wildcard', () => {
    expect(new RegExp(escapeRegex('a.c')).test('abc')).toBe(false);
  });
});
