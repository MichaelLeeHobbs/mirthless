import { describe, it, expect } from 'vitest';
import { XML_REFERENCE_FAULT } from '@galvanigraph/core-util';
import { parseForSandbox, serializeFromSandbox, serializeTransformed } from '../data-type-handler.js';

type Obj = Record<string, unknown>;

function read(xml: string): Obj {
  return (parseForSandbox(xml, 'XML') as { o: Obj }).o;
}

/** The message after a script changed another element than the one a test is about. */
function changeZ(xml: string): string {
  const msg = parseForSandbox(xml, 'XML') as { o: Obj };
  msg.o['z'] = '2';
  return serializeTransformed(msg, xml, 'XML');
}

const EMOJI = String.fromCodePoint(0x1f600);
const VERTICAL_TAB = String.fromCharCode(0xb);

describe('DATA-DOC-03: a reference in an XML message reaches a script as its character', () => {
  it.each([
    ['decimal', 'Jos&#233;', 'José'],
    ['hexadecimal', 'Jos&#xE9; Jos&#xe9; Jos&#x00E9;', 'José José José'],
    ['above U+FFFF', '&#128512;&#x1F600;', EMOJI + EMOJI],
    ['the five names', '&amp;&lt;&gt;&quot;&apos;', '&<>"\''],
    ['an escaped reference, once only', '&amp;#233; &#38;#233; &#38;amp;', '&#233; &#233; &amp;'],
    ['a line break', 'a&#13;&#10;b', 'a\r\nb'],
  ])('%s, in an element and in an attribute', (_name, written, value) => {
    expect(read(`<o><id>${written}</id></o>`)['id']).toBe(value);
    expect(read(`<o id="${written}"/>`)['@_id']).toBe(value);
  });

  it('leaves what looks like one in a CDATA section as it is', () => {
    expect(read('<o><id>&#233;<![CDATA[&#233; &amp;]]></id></o>')['id']).toBe('é&#233; &amp;');
  });

  it('reads a document with more references than the limit on expansion once was', () => {
    expect(read(`<o><id>${'&#233;&lt;'.repeat(20_000)}</id></o>`)['id']).toBe('é<'.repeat(20_000));
  });
});

describe('DATA-DOC-01: XML text that no script changed goes out as it came', () => {
  it.each([
    ['numeric references', '<id>Jos&#233; &#xE9; &#x1F600;</id>'],
    ['references in an attribute', '<id q="Jos&#233;&#10;&#9;&#13; &quot;&apos;&lt;">v</id>'],
    ['characters that need no reference', '<id q="a > b \'">a > b " \' é</id>'],
    ['names nobody declared', '<id>&eacute;&nbsp; f & g</id>'],
    ['references beside a CDATA section', '<id>&#233;<![CDATA[&#233; <b>]]>&#233;</id>'],
    ['a namespace', '<x:id xmlns:x="u:a&amp;b">&#233;</x:id>'],
    ['a processing instruction', '<?p a="&#233;"?>'],
  ])('%s', (_name, element) => {
    expect(changeZ(`<o>${element}<z>1</z></o>`)).toBe(`<o>${element}<z>2</z></o>`);
  });

  it('keeps a quote in an attribute that was written with the other quotes', () => {
    expect(changeZ('<o><id q=\'say "&#233;"\'>v</id><z>1</z></o>')).toBe('<o><id q="say &quot;&#233;&quot;">v</id><z>2</z></o>');
  });

  it('keeps Windows line ends', () => {
    expect(changeZ('<o>\r\n  <id>a\r\nb</id>\r\n  <z>1</z>\r\n</o>')).toBe('<o>\r\n  <id>a\r\nb</id>\r\n  <z>2</z>\r\n</o>');
  });

  it.each(['toString', 'valueOf', 'hasOwnProperty'])('keeps an element named %s, which JavaScript has a use for', (name) => {
    const element = `<${name} ${name}="1">&#233;</${name}>`;
    expect(read(`<o>${element}</o>`)[name]).toEqual({ '#text': 'é', [`@_${name}`]: '1' });
    expect(changeZ(`<o>${element}<z>1</z></o>`)).toBe(`<o>${element}<z>2</z></o>`);
  });
});

describe('XML text that a script changed', () => {
  it('goes out as what the script made of the characters', () => {
    const original = '<o><id q="Jos&#233;">Jos&#233; &amp; &#xE9;</id></o>';
    const msg = parseForSandbox(original, 'XML') as { o: { id: Obj } };
    msg.o.id['#text'] = `${String(msg.o.id['#text'])} & ${EMOJI}`;
    msg.o.id['@_q'] = `${String(msg.o.id['@_q'])}"`;

    expect(serializeTransformed(msg, original, 'XML')).toBe(`<o><id q="José&quot;">José &amp; é &amp; ${EMOJI}</id></o>`);
  });

  it('reads back the same when it holds line breaks, which a reader would change', () => {
    const value = { o: { '@_q': 'a\r\n\tb', '#text': 'a\r\n\tb' } };

    const written = serializeFromSandbox(value, 'XML');

    expect(written).toBe('<o q="a&#13;&#10;&#9;b">a&#13;\n\tb</o>');
    expect(parseForSandbox(written, 'XML')).toEqual(value);
  });

  it('can be read by the next script when it holds a control character, which XML does not allow', () => {
    const value = { o: { '@_q': `a${VERTICAL_TAB}`, '#text': `a${VERTICAL_TAB}b` } };

    expect(parseForSandbox(serializeFromSandbox(value, 'XML'), 'XML')).toEqual(value);
  });

  it.each(['&#32;', '&#160;', ' '])('keeps the space %j between two elements, which the script does not see', (space) => {
    const original = `<p>Take <b>5</b>${space}<i>mg</i> daily</p>`;
    const msg = parseForSandbox(original, 'XML') as { p: Obj };
    expect(msg.p['#text']).toBe('Take  daily');
    msg.p['#text'] = 'Give ';

    expect(serializeTransformed(msg, original, 'XML')).toBe(`<p>Give <b>5</b>${space}<i>mg</i></p>`);
  });

  it('never turns text into a reference', () => {
    expect(serializeFromSandbox({ o: 'Jos&#233;' }, 'XML')).toBe('<o>Jos&amp;#233;</o>');
  });
});

describe('DATA-DOC-02: an entity that a DOCTYPE declares is never expanded', () => {
  it.each([
    ['in an element', '<!DOCTYPE o [<!ENTITY co "ZEBRA">]><o>&co;</o>'],
    ['in an attribute', '<!DOCTYPE o [<!ENTITY co "ZEBRA">]><o q="&co;"/>'],
    ['made of other entities', '<!DOCTYPE o [<!ENTITY a "ha"><!ENTITY b "&a;&a;">]><o>&b;</o>'],
    ['that a DTD elsewhere may declare', '<!DOCTYPE o SYSTEM "http://example.com/o.dtd"><o>&co;</o>'],
  ])('%s: the message is refused', (_name, xml) => {
    expect(() => parseForSandbox(xml, 'XML')).toThrow(XML_REFERENCE_FAULT.DOCTYPE_ENTITY);
  });

  it('is not read from a file', () => {
    expect(() => parseForSandbox('<!DOCTYPE o [<!ENTITY co SYSTEM "file:///etc/passwd">]><o>&co;</o>', 'XML')).toThrow('External entities are not supported');
  });

  it('is not made from a numeric reference either', () => {
    expect(read('<!DOCTYPE o [<!ENTITY co "ZEBRA">]><o><id>&#38;co;</id></o>')['id']).toBe('&co;');
  });

  it('does not replace one of the five names', () => {
    expect(read('<!DOCTYPE o [<!ENTITY amp "ZEBRA">]><o><id>&amp;</id></o>')['id']).toBe('&');
  });

  it('reads the message behind a DOCTYPE with a > in the default of an attribute', () => {
    const readBehind = (inside: string): unknown => parseForSandbox(`<!DOCTYPE o [${inside}]><o><id>1</id></o>`, 'XML');

    expect(readBehind('<!ATTLIST o a CDATA ">"><!ENTITY co "x">')).toEqual({ o: { id: '1' } });
    expect(readBehind(`<!-- <!ATTLIST " --><!ATTLIST o a CDATA '">'><!ELEMENT o ANY>`)).toEqual({ o: { id: '1' } });
    expect(readBehind('<!ATTLIST o a CDATA "<!-- -->">')).toEqual({ o: { id: '1' } });
    expect(() => parseForSandbox('<!DOCTYPE o [<!ATTLIST o a CDATA ">"><!ENTITY co "x">]><o>&co;</o>', 'XML')).toThrow(XML_REFERENCE_FAULT.DOCTYPE_ENTITY);
  });

  it('does not keep a message from being read that only has the DOCTYPE', () => {
    expect(read('<!DOCTYPE o SYSTEM "http://example.com/o.dtd"><o><id>&#233;</id></o>')['id']).toBe('é');
  });

  it('says nothing about the next message', () => {
    expect(() => parseForSandbox('<!DOCTYPE o [<!ENTITY co "x">]><o>&co;</o>', 'XML')).toThrow(XML_REFERENCE_FAULT.DOCTYPE_ENTITY);
    expect(read('<o><id>&co;</id></o>')['id']).toBe('&co;');
  });
});
