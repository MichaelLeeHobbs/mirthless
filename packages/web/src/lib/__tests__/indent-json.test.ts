import { describe, expect, it } from 'vitest';
import { indentJson } from '../indent-json.js';

describe('indentJson', () => {
  it('keeps each number as it is written', () => {
    expect(indentJson('{"mrn":12345678901234567890,"dose":1.10,"tiny":1E-7,"big":1e999,"zero":-0}')).toBe(
      '{\n  "mrn": 12345678901234567890,\n  "dose": 1.10,\n  "tiny": 1E-7,\n  "big": 1e999,\n  "zero": -0\n}',
    );
  });

  it('shows a key as often, and where, it is written', () => {
    expect(indentJson('{"b":1,"2":"x","b":2}')).toBe('{\n  "b": 1,\n  "2": "x",\n  "b": 2\n}');
  });

  it('keeps a text as it is written, with what looks like JSON in it', () => {
    const text = '"a\\"}{[,:]\\\\"';
    expect(indentJson(`[${text},"Ren\\u00e9", "two  spaces"]`)).toBe(`[\n  ${text},\n  "Ren\\u00e9",\n  "two  spaces"\n]`);
  });

  it.each([
    '{}', '[]', '[[],{}]', '{"a":{"b":[1,2,{"c":null}],"d":{}},"e":[true,false,"x"],"f":""}', ' { "a" : [ ] , "b" :\r\n\t1 } ', '["\\\\"]',
  ])('lays out %j as JSON.stringify does', (text) => {
    expect(indentJson(text)).toBe(JSON.stringify(JSON.parse(text), null, 2));
  });

  it.each(['', 'MSH|^~\\&|A', '{"a":1', '{"a":01}', '{a:1}', '[1,]', '{"a":"b\nc"}'])('gives null for %j, which is not JSON', (text) => {
    expect(indentJson(text)).toBeNull();
  });

  it.each([
    ['nested 1,500,000 deep', '['.repeat(1_500_000) + ']'.repeat(1_500_000)],
    ['with 2,800,000 values at level 100', `${'['.repeat(100)}${'1,'.repeat(2_800_000)}1${']'.repeat(100)}`],
  ])('gives null for a text %s, which would get too long for a string', (_name, text) => {
    expect(indentJson(text)).toBeNull();
  });

  it('lays out a text nested 100,000 deep, and one with a value of 5 MB, in under 2 seconds', () => {
    const start = performance.now();
    const deep = indentJson('['.repeat(100_000) + ']'.repeat(100_000));
    const long = indentJson(`{"pdf":"${'\\"A'.repeat(1_700_000)}"}`);
    expect(performance.now() - start).toBeLessThan(2_000);
    expect(deep!.replace(/\s/g, '')).toBe('['.repeat(100_000) + ']'.repeat(100_000));
    expect(long!.length).toBe(5_100_000 + '{\n  "pdf": ""\n}'.length);
  });
});
