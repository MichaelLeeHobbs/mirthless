import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { jsonBytes, textBytes } from '../crossing-size.js';

setFlagsFromString('--expose-gc');
const collectGarbage = runInNewContext('gc') as () => void;

function usedBytes(): number {
  collectGarbage();
  return process.memoryUsage().heapUsed;
}

describe('jsonBytes', () => {
  it.each([
    ['empty arrays', () => Array.from({ length: 200_000 }, () => [])],
    ['empty objects', () => Array.from({ length: 200_000 }, () => ({}))],
    ['numbers', () => Array.from({ length: 200_000 }, (_, i) => i + 0.5)],
    ['short texts', () => Array.from({ length: 200_000 }, (_, i) => `t${String(i)}`)],
  ])('is no less than %s take once they are read', (_, make) => {
    const json = JSON.stringify(make());
    const before = usedBytes();
    const kept: unknown[] = [];
    for (let i = 0; i < 10; i += 1) kept.push(JSON.parse(json));
    const each = (usedBytes() - before) / kept.length;
    expect(each).toBeGreaterThan(0);
    expect(jsonBytes(json)).toBeGreaterThanOrEqual(each);
  });

  it('counts what is in a text as text, whatever is escaped in it', () => {
    const texts = ['a,b:[{', 'x"],[', '\\', 'y\\"[[', ''];
    expect(texts.map((t) => jsonBytes(JSON.stringify(t)))).toEqual(texts.map((t) => textBytes(JSON.stringify(t))));
    expect(jsonBytes(JSON.stringify(['\\', [], { 'a"': '[' }]))).toBe(textBytes('["\\\\",[],{"a\\"":"["}]') + 3 * 56 + 3 * 24);
  });
});
