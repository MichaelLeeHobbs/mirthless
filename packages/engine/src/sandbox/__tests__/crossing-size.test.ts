import { describe, expect, it } from 'vitest';
import { jsonBytes, textBytes } from '../crossing-size.js';

describe('jsonBytes', () => {
  it.each([
    ['empty arrays', () => Array.from({ length: 200_000 }, () => [])],
    ['empty objects', () => Array.from({ length: 200_000 }, () => ({}))],
    ['numbers', () => Array.from({ length: 200_000 }, (_, i) => i + 0.5)],
    ['short texts', () => Array.from({ length: 200_000 }, (_, i) => `t${String(i)}`)],
  ])('is no less than %s take once they are read', (_, make) => {
    const json = JSON.stringify(make());
    const before = process.memoryUsage().heapUsed;
    const kept: unknown[] = [];
    for (let i = 0; i < 10; i += 1) kept.push(JSON.parse(json));
    const each = (process.memoryUsage().heapUsed - before) / kept.length;
    expect(jsonBytes(json)).toBeGreaterThan(each * 0.9);
  });

  it('counts what is in a text as text, whatever is escaped in it', () => {
    const texts = ['a,b:[{', 'x"],[', '\\', 'y\\"[[', ''];
    expect(texts.map((t) => jsonBytes(JSON.stringify(t)))).toEqual(texts.map((t) => textBytes(JSON.stringify(t))));
    expect(jsonBytes(JSON.stringify(['\\', [], { 'a"': '[' }]))).toBe(textBytes('["\\\\",[],{"a\\"":"["}]') + 3 * 56 + 3 * 24);
  });
});
