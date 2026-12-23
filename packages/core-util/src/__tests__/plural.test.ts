import { expect, it } from 'vitest';
import { plural } from '../plural.js';

it.each([[0, '0 messages'], [1, '1 message'], [2, '2 messages']])('says %s as "%s"', (n, text) => {
  expect(plural(n, 'message')).toBe(text);
});
