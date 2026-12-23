import { describe, expect, it } from 'vitest';
import { mixesLineEnds, typedMessage, typedOver } from '../line-ends.js';

describe('text typed over stored text in a field that gives every line end as LF (#646)', () => {
  it.each([
    ['CRLF', 'A,North\r\nB,South\r\n', 'A,North\nB,West\n', 'A,North\r\nB,West\r\n'],
    ['CR, as HL7 has', 'MSH|^~\\&|LAB\rPID|1', 'MSH|^~\\&|LAB\nPID|2\nPV1|1', 'MSH|^~\\&|LAB\rPID|2\rPV1|1'],
    ['LF', 'a\nb', 'a\nc', 'a\nc'],
    ['no line end yet', 'a', 'a\nb', 'a\nb'],
  ])('keeps the line ends of stored text with %s', (_what, stored, typed, saved) => {
    expect(typedOver(stored, typed)).toBe(saved);
  });

  it('makes all of them LF when the stored text mixes them', () => {
    expect(typedOver('a\r\nb\nc', 'a\nb\nd')).toBe('a\nb\nd');
  });

  it('is the stored text, mixed line ends included, when nothing else differs', () => {
    expect(typedOver('a\r\nb\nc\r', 'a\nb\nc\n')).toBe('a\r\nb\nc\r');
  });
});

it.each([
  ['a message pasted into an empty field', '', 'MSH|^~\\&\nPID|1\n', 'MSH|^~\\&\rPID|1\r'],
  ['the same from a Windows clipboard', '', 'MSH|^~\\&\r\nPID|1', 'MSH|^~\\&\rPID|1'],
  ['a message in place of a text with LF', 'a\nb', 'MSH|^~\\&\nPID|1', 'MSH|^~\\&\rPID|1'],
  ['a second segment', 'MSH|^~\\&', 'MSH|^~\\&\nPID|1', 'MSH|^~\\&\rPID|1'],
  ['a message stored with LF', 'MSH|^~\\&\nPID|1', 'MSH|^~\\&\nPID|2', 'MSH|^~\\&\nPID|2'],
  ['a message that mixes line ends', 'MSH|^~\\&\nPID|1\rPV1|1', 'MSH|^~\\&\nPID|2\nPV1|1', 'MSH|^~\\&\rPID|2\rPV1|1'],
  ['any other text', '', '{\n}', '{\n}'],
])('gives %s its line ends', (_what, stored, typed, saved) => {
  expect(typedMessage(stored, typed)).toBe(saved);
});

it.each([['a\r\nb\r\n', false], ['a\rb\r', false], ['a\nb', false], ['a', false], ['', false], ['a\r\nb\n', true], ['a\r\nb\r', true]])('says of %j whether it mixes line ends: %s', (text, mixed) => {
  expect(mixesLineEnds(text)).toBe(mixed);
});
