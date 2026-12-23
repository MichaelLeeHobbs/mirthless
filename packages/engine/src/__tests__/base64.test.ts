import { describe, it, expect } from 'vitest';
import { decodeBase64 } from '../base64.js';

describe('decodeBase64 (#441)', () => {
  const bytes = Buffer.from([0x00, 0xfb, 0xff, 0x01]);

  it.each([
    ['as Node writes it', 'APv/AQ=='],
    ['in the URL-safe alphabet', 'APv_AQ=='],
    ['without padding', 'APv/AQ'],
    ['in indented lines, with a line break at the end', '  APv/\r\n\tAQ==\r\n'],
  ])('reads base64 %s', (_how, text) => {
    expect(decodeBase64(text)).toEqual(bytes);
  });

  it('reads nothing from no text', () => {
    expect(decodeBase64('')).toEqual(Buffer.alloc(0));
  });

  it.each([
    ['HL7 text', 'MSH|^~\\&|A', 'The content is not base64: it holds the character U+007C'],
    ['words of a length that fits', 'PATIENT NOT FOUND', 'The content is not base64: it holds the character U+0020'],
    ['two values one after the other', 'QQ==QQ==', 'The content is not base64: it holds the character U+003D'],
    ['a character outside the first plane', 'QQ\ud83d\ude00', 'The content is not base64: it holds the character U+1F600'],
    ['a value that is cut short', 'APv/A', 'The content is not base64: its length is that of no base64 text'],
    ['too much padding', 'QQ===', 'The content is not base64: its length is that of no base64 text'],
  ])('refuses %s, of which Node decodes a part', (_what, text, message) => {
    expect(() => decodeBase64(text)).toThrow(new Error(message));
  });
});
