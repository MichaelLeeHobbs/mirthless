import { describe, it, expect } from 'vitest';
import { XML_REFERENCE_FAULT, escapeXmlAttribute, escapeXmlText, xmlDecoder } from '../xml-references.js';

describe('xmlDecoder', () => {
  it.each([
    ['&#9;&#10;&#13;&#32;', '\t\n\r '],
    ['&#xD7FF;&#xE000;&#xFFFD;', String.fromCharCode(0xd7ff, 0xe000, 0xfffd)],
    ['&#x10000;&#x10FFFF;', String.fromCodePoint(0x10000, 0x10ffff)],
    ['&#0000233;', 'é'],
    ['&#XE9;', 'é'],
  ])('reads %s', (written, value) => {
    expect(xmlDecoder().decode(written)).toBe(value);
  });

  it.each(['&#;', '&#x;', '&#12abc;', '&#x12xyz;', '&#233', '& amp;', '&;', 'a & b', '&unknown;', '&constructor;'])('leaves %s, which is no reference, as it is', (text) => {
    expect(xmlDecoder().decode(text)).toBe(text);
  });

  it.each(['&#0;', '&#1;', '&#x1F;', '&#xD83D;', '&#xDFFF;', '&#xFFFE;', '&#xFFFF;', '&#x110000;', `&#${'9'.repeat(400)};`])(
    'refuses %s, a character that XML does not allow', (written) => {
      expect(() => xmlDecoder().decode(`a${written}b`)).toThrow(XML_REFERENCE_FAULT.CHARACTER);
    },
  );

  it('reads a control character in an XML 1.1 document, and only in that one', () => {
    const decoder = xmlDecoder();
    decoder.setXmlVersion(1.1);
    expect(decoder.decode('&#1;')).toBe(String.fromCharCode(1));
    expect(() => decoder.decode('&#0;')).toThrow(XML_REFERENCE_FAULT.CHARACTER);
    decoder.reset();
    expect(() => decoder.decode('&#1;')).toThrow(XML_REFERENCE_FAULT.CHARACTER);
  });

  it('reads every character but NUL and halves of a pair for a writer that does not keep to XML', () => {
    const decoder = xmlDecoder({ anyCharacter: true });
    expect(decoder.decode('&#xb;&#xfffe;')).toBe(String.fromCharCode(0xb, 0xfffe));
    for (const written of ['&#0;', '&#xD83D;', '&#x110000;']) {
      expect(() => decoder.decode(written)).toThrow(XML_REFERENCE_FAULT.CHARACTER);
    }
  });

  it('refuses a name that a DOCTYPE may declare, until the next document', () => {
    const decoder = xmlDecoder();
    decoder.addInputEntities();
    expect(decoder.decode('&amp;&#233;')).toBe('&é');
    expect(() => decoder.decode('&co;')).toThrow(XML_REFERENCE_FAULT.DOCTYPE_ENTITY);
    decoder.reset();
    expect(decoder.decode('&co;')).toBe('&co;');
  });

  it('takes time that follows the length of the text', () => {
    const started = Date.now();
    for (const text of ['&'.repeat(1_000_000), `&#${'1'.repeat(1_000_000)}`, '&#'.repeat(500_000), '&a'.repeat(500_000)]) {
      expect(xmlDecoder().decode(text)).toBe(text);
    }
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

describe('escapeXmlText and escapeXmlAttribute', () => {
  it('write the characters that XML gives a meaning as their names', () => {
    expect(escapeXmlText('&<>"\'é')).toBe('&amp;&lt;&gt;&quot;&apos;é');
    expect(escapeXmlAttribute('&<>"\'é')).toBe('&amp;&lt;&gt;&quot;&apos;é');
  });

  it('write a control character as a reference where a reader would change it, and only when XML allows that', () => {
    const verticalTab = String.fromCharCode(0xb);
    const text = `a\t\n\r${String.fromCharCode(0x85, 0x7f)}${verticalTab}`;
    expect(escapeXmlText(text)).toBe(`a\t\n&#13;&#133;&#127;${verticalTab}`);
    expect(escapeXmlAttribute(text)).toBe(`a&#9;&#10;&#13;&#133;&#127;${verticalTab}`);
  });
});
