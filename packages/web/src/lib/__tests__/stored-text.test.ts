import { describe, expect, it } from 'vitest';
import { showControls, storedLines } from '../stored-text.js';

const char = String.fromCharCode;

describe('showControls', () => {
  it('shows a control character as its picture, and one that has none by its number', () => {
    expect(showControls(`${char(0x0B)}MSH${char(0x1C)}${char(0x0D)}`)).toBe(`${char(0x240B)}MSH${char(0x241C)}${char(0x240D)}`);
    expect(showControls(char(0x7F))).toBe(char(0x2421));
    expect(showControls(char(0x85))).toBe('[U+0085]');
  });

  it('shows a byte order mark, a zero-width character and one that turns the direction of the text', () => {
    expect(showControls(`${char(0xFEFF)}MRN${char(0x200B)}12${char(0x202E)}34${char(0x2028)}`)).toBe('[U+FEFF]MRN[U+200B]12[U+202E]34[U+2028]');
  });

  it('leaves tabs, line feeds and every other character alone', () => {
    const text = `a\tb\nMüller ${char(0x2019)} 山`;
    expect(showControls(text)).toBe(text);
  });
});

describe('storedLines', () => {
  it('names the line end each line has', () => {
    expect(storedLines('MSH\rPID\r\nOBX\nNTE')).toEqual([
      { text: 'MSH', end: 'CR' }, { text: 'PID', end: 'CRLF' }, { text: 'OBX', end: 'LF' }, { text: 'NTE', end: '' },
    ]);
  });

  it('keeps empty lines, but adds none after a line end at the end', () => {
    expect(storedLines('a\r\rb\r')).toEqual([{ text: 'a', end: 'CR' }, { text: '', end: 'CR' }, { text: 'b', end: 'CR' }]);
  });

  it('gives one empty line for an empty text', () => {
    expect(storedLines('')).toEqual([{ text: '', end: '' }]);
  });
});
