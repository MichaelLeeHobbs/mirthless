import { describe, expect, it } from 'vitest';
import { detectEncoding, unescapeValue } from '../hl7-encoding.js';
import { readablePieces } from '../hl7-formatting.js';

const enc = detectEncoding('MSH|^~\\&|');
const shown = (value: string): string[] => readablePieces(value, enc).map((p) => (p.kind === 'text' ? p.text : `<${p.meaning}>`));

describe('MSG-SRCH-09: an escape sequence is shown for what it stands for', () => {
  it.each([
    ['A\\T\\B', ['A&B']],
    ['first\\.br\\second', ['first', '<line break>', 'second']],
    ['\\H\\HIGH\\N\\ value', ['<highlighting starts>', 'HIGH', '<highlighting ends>', ' value']],
    ['a\\.sp3\\b\\.sp\\c', ['a', '<3 line breaks>', 'b', '<line break>', 'c']],
    ['\\.in+4\\a\\.sk2\\b\\.ce\\c', ['<indent +4>', 'a', '<2 spaces>', 'b', '<new line, centred>', 'c']],
    ['\\Zlocal\\x\\C2842\\', ['<defined by the sender>', 'x', '<character set change>']],
    ['caf\\XE9\\', ['café']],
    ['', []],
  ])('%s', (value, expected) => {
    expect(shown(value)).toEqual(expected);
  });

  it('is text when it was escaped itself, is unknown or is not closed', () => {
    expect(shown('\\E\\.br\\E\\')).toEqual(['\\.br\\']);
    expect(shown('\\Q\\ C:\\dir\\file')).toEqual(['\\Q\\ C:\\dir\\file']);
  });

  it('is found under another escape character', () => {
    const other = detectEncoding('MSH|^~]&|');
    expect(readablePieces('a].br]b]T]c', other).map((p) => (p.kind === 'text' ? p.text : p.written))).toEqual(['a', '].br]', 'b&c']);
  });

  it('asks for only a few blank lines, however many the sender wants', () => {
    expect(readablePieces('\\.sp9999\\', enc)).toEqual([{ kind: 'formatting', written: '\\.sp9999\\', meaning: '9999 line breaks', lineBreaks: 5 }]);
  });
});

it('reads a value as getText does, which has a line feed for a line break and other formatting as written', () => {
  const value = '\\E\\H\\E\\ a\\.br\\b \\XC3\\\\XA9\\ \\H\\c\\N\\ \\S\\\\F\\';
  const joined = readablePieces(value, enc, 'utf-8').map((p) => (p.kind === 'text' ? p.text : p.written === '\\.br\\' ? '\n' : p.written)).join('');
  expect(joined).toBe(unescapeValue(value, enc, 'utf-8'));
});
