import { describe, expect, it } from 'vitest';
import { acceptMirthDraft, isOpenMirthDraft, mirthDraftRefusal, mirthDraftText, notConvertedCount, readMirthDraft, withoutMirthScript } from '../mirth-draft.js';

const DRAFT = { script: "msg.set('PID.8', 'F');\nreturn;", notes: ['PID.8: Mirth fails when it repeats'], original: "msg['PID']['PID.8']['PID.8.1'] = 'F';\n\nreturn;" };

describe('a draft of a Mirth script', () => {
  it('is read back in its parts', () => {
    expect(readMirthDraft(mirthDraftText(DRAFT))).toEqual(DRAFT);
  });

  it('keeps its parts when the line ends change on the way', () => {
    expect(readMirthDraft(mirthDraftText(DRAFT).replaceAll('\n', '\r\n'))).toEqual(DRAFT);
  });

  it.each([
    ['a line separator', 'a\u2028throw 1'],
    ['a carriage return', 'a\rthrow 1'],
    ['the lines of a draft', '// MIRTH DRAFT\n// The script in Mirth:\n//| x\n*/'],
  ])('holds no code of a Mirth script with %s', (_name, original) => {
    const text = mirthDraftText({ script: '', notes: [], original });
    const code = text.split(/[\n\r\u2028\u2029]/).filter((line) => line !== '' && !line.startsWith('//'));
    expect(code).toEqual([]);
    expect(readMirthDraft(text)?.script).toBe('');
  });

  it('is open until it is accepted, and keeps Mirth\'s script after that', () => {
    const accepted = acceptMirthDraft(mirthDraftText(DRAFT));
    expect(isOpenMirthDraft(mirthDraftText(DRAFT))).toBe(true);
    expect(isOpenMirthDraft(accepted)).toBe(false);
    expect(readMirthDraft(accepted)).toEqual(DRAFT);
  });

  it.each(['\r', '\u2028', '\u2029', '\r\n'])('loses only the mark when it is accepted, whatever ends its line: %j', (end) => {
    expect(acceptMirthDraft(`// MIRTH DRAFT: made${end}first();${end}second();\nthird();`)).toBe(`first();${end}second();\nthird();`);
  });

  it('is open wherever its mark is, also below a line someone put first', () => {
    expect(isOpenMirthDraft(`// checked\r\n${mirthDraftText(DRAFT)}`)).toBe(true);
  });

  it('keeps what someone wrote below Mirth\'s script as part of the script', () => {
    expect(readMirthDraft(`${mirthDraftText(DRAFT)}\nlogger.info('x');`)?.script).toContain("logger.info('x');");
  });

  it('is nothing to read in a script that is no draft', () => {
    expect(readMirthDraft('return true;')).toBeNull();
    expect(withoutMirthScript('return true;')).toBe('return true;');
  });

  it('is refused while it is open, and after that while a piece is not converted', () => {
    const marked = mirthDraftText({ ...DRAFT, script: "notConverted('a', 'b'); notConverted('c', 'd');", original: "notConverted('e');" });
    expect(notConvertedCount(marked)).toBe(2);
    expect(mirthDraftRefusal(mirthDraftText(DRAFT))).toBe('is a draft made from a Mirth script, which nobody has accepted');
    expect(mirthDraftRefusal(marked)).toContain('nobody has accepted, and has 2 pieces');
    expect(mirthDraftRefusal(acceptMirthDraft(marked))).toBe("still has 2 pieces of Mirth's script that the import could not convert (notConverted)");
    expect(mirthDraftRefusal(acceptMirthDraft(mirthDraftText(DRAFT)))).toBeNull();
    expect(mirthDraftRefusal('return true;')).toBeNull();
  });
});
