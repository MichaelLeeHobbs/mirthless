import { describe, it, expect } from 'vitest';
import { parseForSandbox, serializeFromSandbox, serializeTransformed } from '../data-type-handler.js';
import { DOCTYPE_NOT_FOUND } from '../xml-doctype.js';
import { STRAY_CLOSING_TAG } from '../xml-order.js';

type Obj = Record<string, unknown>;

function transform(original: string, edit: (msg: Obj) => void): string {
  const msg = parseForSandbox(original, 'XML') as Obj;
  edit(msg);
  return serializeTransformed(msg, original, 'XML');
}

describe('XML keeps the original document order when a script edits it', () => {
  it('keeps interleaved repeated elements in place', () => {
    const out = transform('<r><a>1</a><b>2</b><a>3</a></r>', (m) => { ((m['r'] as Obj)['a'] as string[])[1] = '9'; });

    expect(out).toBe('<r><a>1</a><b>2</b><a>9</a></r>');
  });

  it('keeps mixed content around an edited child element', () => {
    const out = transform('<p>pre <i>mid</i> post</p>', (m) => { (m['p'] as Obj)['i'] = 'MID'; });

    expect(out).toBe('<p>pre <i>MID</i> post</p>');
  });

  it('keeps comments, the XML declaration, CDATA and indentation', () => {
    const original = '<?xml version="1.0" encoding="UTF-8"?><r>\n  <!-- keep me -->\n  <a>1</a>\n  <c><![CDATA[<raw>]]></c>\n  <b>2</b>\n</r>';

    const out = transform(original, (m) => { (m['r'] as Obj)['b'] = '3'; });

    expect(out).toBe(original.replace('<b>2</b>', '<b>3</b>'));
  });

  it('keeps attributes and writes edited and added ones', () => {
    const out = transform('<r id="1"><a x="1">v</a></r>', (m) => {
      const r = m['r'] as Obj;
      r['@_id'] = '2';
      (r['a'] as Obj)['@_y'] = 'new';
    });

    expect(out).toBe('<r id="2"><a x="1" y="new">v</a></r>');
  });

  it('drops an element the script deleted and leaves the rest in order', () => {
    const out = transform('<r><a>1</a><b>2</b><c>3</c></r>', (m) => { delete (m['r'] as Obj)['b']; });

    expect(out).toBe('<r><a>1</a><c>3</c></r>');
  });

  it('drops one occurrence of a repeated element', () => {
    const out = transform('<r><a>1</a><b>2</b><a>3</a></r>', (m) => { ((m['r'] as Obj)['a'] as string[]).pop(); });

    expect(out).toBe('<r><a>1</a><b>2</b></r>');
  });

  it('appends elements the script added, after the existing children', () => {
    const out = transform('<r><a>1</a></r>', (m) => {
      const r = m['r'] as Obj;
      r['z'] = { '@_k': 'v', n: 'new' };
      r['a'] = ['1', '2'];
    });

    expect(out).toBe('<r><a>1</a><a>2</a><z k="v"><n>new</n></z></r>');
  });

  it('writes changed text in place of the old text', () => {
    const out = transform('<r><a>old</a><b k="1">old</b></r>', (m) => {
      const r = m['r'] as Obj;
      r['a'] = 'new';
      (r['b'] as Obj)['#text'] = 'newer';
    });

    expect(out).toBe('<r><a>new</a><b k="1">newer</b></r>');
  });

  it('replaces a leaf with children and children with a leaf', () => {
    const out = transform('<r><a>text</a><b><c>1</c></b></r>', (m) => {
      const r = m['r'] as Obj;
      r['a'] = { child: 'x' };
      r['b'] = 'flat';
    });

    expect(out).toBe('<r><a><child>x</child></a><b>flat</b></r>');
  });

  it('empties an element set to an empty string or null', () => {
    const out = transform('<r><a>1</a><b>2</b></r>', (m) => {
      const r = m['r'] as Obj;
      r['a'] = '';
      r['b'] = null;
    });

    expect(out).toBe('<r><a></a><b></b></r>');
  });

  it('encodes special characters in new text and attributes', () => {
    const out = transform('<r><a>1</a></r>', (m) => { (m['r'] as Obj)['a'] = { '@_q': 'a&b', '#text': '1 < 2' }; });

    expect(out).toBe('<r><a q="a&amp;b">1 &lt; 2</a></r>');
  });

  it('never turns a value into a number on the way through', () => {
    const out = transform('<r><mrn>000123</mrn><zip>02134</zip><x>1</x></r>', (m) => { (m['r'] as Obj)['x'] = '2'; });

    expect(out).toBe('<r><mrn>000123</mrn><zip>02134</zip><x>2</x></r>');
  });

  it('returns the original text untouched when nothing changed', () => {
    const original = '<r>\n  <a/>\n  <b>x &apos; y</b>\n</r>';

    expect(transform(original, () => undefined)).toBe(original);
  });

  it('writes a comment and a CDATA section that a script adds, and neither ends early', () => {
    const out = transform('<r><a>1</a></r>', (m) => {
      (m['r'] as Obj)['#comment'] = 'a --> b-';
      (m['r'] as Obj)['#cdata'] = '<b> & ]]> c';
    });

    expect(out).toBe('<r><a>1</a><!--a - -> b- --><![CDATA[<b> & ]]]]><![CDATA[> c]]></r>');
  });

  describe('DATA-DOC-01: what stands around the root element', () => {
    const edit = (m: Obj): void => { (m['o'] as Obj)['id'] = '2'; };
    const BOM = String.fromCharCode(0xfeff);

    it.each([
      ['a DOCTYPE', '<!DOCTYPE o SYSTEM "http://example.com/o.dtd"><o><id>1</id></o>'],
      ['a DOCTYPE with both kinds of quotes', `<!DOCTYPE o PUBLIC "a'b>" 'c">[d'><o><id>1</id></o>`],
      ['a DOCTYPE with declarations', '<!DOCTYPE o [\n  <!ELEMENT o ANY>\n  <!ATTLIST o a CDATA "]">\n  <!ENTITY co "]>">\n  %x;\n] ><o><id>1</id></o>'],
      ['a DOCTYPE with a comment that looks like its end', `<!DOCTYPE o [<!-- it's ]> <o> -->]><o><id>1</id></o>`],
      ['a DOCTYPE with comments that start with their end', `<!DOCTYPE o [<!-->--><!--->--><!ENTITY co 'a"b'>]><o><id>1</id></o>`],
      ['the line breaks', '<?xml version="1.0"?>\n<!DOCTYPE o>\n\n<o><id>1</id></o>\n'],
      ['Windows line breaks', '<?xml version="1.0"?>\r\n<!DOCTYPE o>\r\n<o>\r\n<id>1</id></o>\r\n'],
      ['comments and processing instructions in their order', '<?xml version="1.0"?>\n<!-- 1 -->\n<?a b="1"?> <!DOCTYPE o>\n<!-- <o> -->\n<?a b="2"?>\n<o><id>1</id></o>\n<!-- 3 -->\n<?c d="3"?>\n'],
      ['a DOCTYPE with a > in a default, before another declaration', '<!DOCTYPE o [<!ATTLIST o a CDATA "]>" b CDATA \'">\'><!ENTITY co "x"><!-- <!ATTLIST " -->]><o><id>1</id></o>'],
      ['processing instructions as they are written', `<?xml version='1.0'?><?a free text, "x" = 'y'?><!DOCTYPE o><?a after it?><?a x='&#233;'?><?a go no go?><?a go no?><?f ?><o><?b  c = 'd'  e?><id>1</id><n><?php echo "&#233;<x>"; ?></n></o><?f?>`],
      ['a byte order mark', `${BOM}<o><id>1</id></o>`],
      ['a byte order mark before the declaration', `${BOM}<?xml version="1.0"?>\n<o><id>1</id></o>`],
    ])('keeps %s', (_name, original) => {
      expect(transform(original, edit)).toBe(original.replace('<id>1</id>', '<id>2</id>'));
    });

    const original = '<?xml version="1.0"?>\n<!DOCTYPE o SYSTEM "o.dtd">\n<o><id>1</id></o>';

    it('keeps the DOCTYPE when the script changes or removes the declaration', () => {
      expect(transform(original, (m) => { (m['?xml'] as Obj)['@_encoding'] = 'UTF-8'; }))
        .toBe('<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE o SYSTEM "o.dtd">\n<o><id>1</id></o>');
      expect(transform(original, (m) => { delete m['?xml']; })).toBe('\n<!DOCTYPE o SYSTEM "o.dtd">\n<o><id>1</id></o>');
    });

    it('leaves the DOCTYPE out when its element is not the root any more', () => {
      expect(transform(original, (m) => { delete m['o']; m['p'] = '3'; })).toBe('<?xml version="1.0"?>\n\n<p>3</p>');
    });

    it('writes a processing instruction that the script changed, and no other', () => {
      const out = transform(`<o><?a x='1'?><?a x='2'?><?a x='3'?></o>`, (m) => {
        const all = (m['o'] as Obj)['?a'] as Obj[];
        all[1]!['@_x'] = 'new';
        all.pop();
      });

      expect(out).toBe(`<o><?a x='1'?><?a x="new"?></o>`);
    });

    it.each<[string, string, (o: Obj) => void, string]>([
      ['the first of its name', '<o><?a one?><?a two?><?a three?></o>', (o) => { (o['?a'] as Obj[]).shift(); }, '<o><?a two?><?a three?></o>'],
      ['one with the same words in another order', '<o><?a name date?><?a date name?></o>', (o) => { (o['?a'] as Obj[]).shift(); }, '<o><?a date name?></o>'],
      ['an element before it', `<o><s><?a one?></s><s><?a two&#233; b='c'?></s></o>`, (o) => { (o['s'] as Obj[]).shift(); }, `<o><s><?a two&#233; b='c'?></s></o>`],
      ['it, to put it elsewhere', '<o><?a one?><s>1</s></o>', (o) => { o['s'] = { '?a': o['?a'] }; delete o['?a']; }, '<o><s><?a one?></s></o>'],
    ])('keeps the text of each processing instruction left when the script removes %s', (_name, original, remove, expected) => {
      expect(transform(original, (m) => { remove(m['o'] as Obj); })).toBe(expected);
    });

    it('writes the order that a script gives a declaration', () => {
      expect(transform(`<?xml encoding='UTF-8' version='1.0'?><o/>`, (m) => {
        m['?xml'] = { '@_version': '1.0', '@_encoding': 'UTF-8' };
        m['o'] = '2';
      })).toBe('<?xml version="1.0" encoding="UTF-8"?><o>2</o>');
    });

    it('puts a declaration that the script adds first', () => {
      expect(transform('<!DOCTYPE o><o/>', (m) => { m['?xml'] = { '@_version': '1.0' }; })).toBe('<?xml version="1.0"?><!DOCTYPE o><o></o>');
    });

    it('reads what it wrote as the same message', () => {
      const out = transform('<!DOCTYPE o [<!ENTITY co "x">]><o><id>1</id></o>', (m) => { (m['o'] as Obj)['id'] = '&co;'; });

      expect(out).toBe('<!DOCTYPE o [<!ENTITY co "x">]><o><id>&amp;co;</id></o>');
      expect(parseForSandbox(out, 'XML')).toEqual({ o: { id: '&co;' } });
    });

    it('keeps the byte order mark first when the script adds a declaration', () => {
      expect(transform(`${BOM}\n<o/>`, (m) => { m['?xml'] = { '@_version': '1.0' }; })).toBe(`${BOM}<?xml version="1.0"?>\n<o></o>`);
    });

    it.each([
      ['a <!-- 1 --> b <!-- 2 --> c <o><id>1</id></o> d <!-- 3 --> e\n', 'a <!-- 1 --> b <!-- 2 --> c <o><id>2</id></o> d <!-- 3 --> e\n'],
      ['<o><id>1</id></o>&#160;', '<o><id>2</id></o>&#160;'],
      ['<o><id>1</id> never closed', '<o><id>2</id> never closed</o>'],
    ])('keeps text that has no place there: %s', (original, changed) => {
      expect(transform(original, edit)).toBe(changed);
    });

    it.each([
      '<o><id>1</id></o></x> text <p>2</p>',
      '<o><id>1</id></o></x> text',
    ])('refuses to change a message when it would lose what follows a stray closing tag: %s', (original) => {
      expect(() => transform(original, edit)).toThrow(STRAY_CLOSING_TAG);
      expect(transform(original, () => undefined)).toBe(original);
    });

    it('keeps the DOCTYPE of a message that had no root element', () => {
      expect(transform('<!DOCTYPE o>\n', (m) => { m['o'] = '1'; })).toBe('<!DOCTYPE o>\n<o>1</o>');
    });

    it('lets a script that only reads pass every malformed message, a response too', () => {
      const malformed = '<o><id>1</id></o><!DOCTYPE o>';

      expect(serializeFromSandbox(parseForSandbox(malformed, 'XML'), 'XML', malformed)).toBe(malformed);
    });

    it('writes no byte order mark of an original that is not XML', () => {
      expect(serializeFromSandbox({ o: '1' }, 'XML', `${BOM}<a`)).toBe('<o>1</o>');
    });

    it.each([
      ['whose brackets never close', '<!DOCTYPE o [ <!ELEMENT o ANY> >\n<o><id>1</id></o>'],
      ['whose brackets seem to close in the content', '<!DOCTYPE o [ <!ELEMENT o ANY> >\n<o><id>1</id><t>PATIENT]> x</t></o>'],
      ['with a quote that never closes', `<!DOCTYPE o [<!ELEMENT o ANY '> ]><o><id>1</id></o>`],
      ['after the root element', '<o><id>1</id></o><!DOCTYPE o>'],
      ['inside the root element', '<o><!DOCTYPE o><id>1</id></o>'],
      ['after text', 'a<!DOCTYPE o><o><id>1</id></o>'],
      ['with a comment outside its brackets', '<!DOCTYPE o <!-- > <a " --> ><o><id>1</id></o>'],
    ])('refuses to change a message with a DOCTYPE %s, and passes it on unchanged', (_name, malformed) => {
      expect(() => transform(malformed, edit)).toThrow(new Error(DOCTYPE_NOT_FOUND));
      expect(transform(malformed, () => undefined)).toBe(malformed);
    });

    it.each([
      ['comments in a DOCTYPE that never closes', `<!DOCTYPE o [${'<!-- c -->'.repeat(50_000)}<!ELEMENT o ANY '> ]><o><id>1</id></o>`],
      ['comments in a DOCTYPE', `<!DOCTYPE o [${'<!-- c -->'.repeat(50_000)}]><o><id>1</id></o>`],
      ['comments before the root element', `${'<!-- c -->'.repeat(50_000)}<!DOCTYPE o><o><id>1</id></o>`],
      ['white space before the root element', `${' '.repeat(500_000)}<o><id>1</id></o>`],
    ])('takes time that follows the length of the message: %s', { timeout: 5_000 }, (_name, long) => {
      const msg = parseForSandbox(long, 'XML') as Obj;
      edit(msg);
      const started = performance.now();
      try { serializeTransformed(msg, long, 'XML'); } catch (e) { expect((e as Error).message).toBe(DOCTYPE_NOT_FOUND); }

      expect(performance.now() - started).toBeLessThan(2_000);
    });
  });

  it('writes the deepest document that it reads', () => {
    const nested = (levels: number): string => `${'<a>'.repeat(levels)}1${'</a>'.repeat(levels)}`;

    expect(transform(nested(101), (m) => { m['b'] = '2'; })).toBe(`${nested(101)}<b>2</b>`);
    expect(() => parseForSandbox(nested(102), 'XML')).toThrow('Maximum nested tags exceeded');
  });

  it('writes an element with very many children', () => {
    const original = `<r>${'<a>1</a>'.repeat(200_000)}<b>1</b></r>`;

    expect(transform(original, (m) => { (m['r'] as Obj)['b'] = '2'; })).toBe(original.replace('<b>1</b>', '<b>2</b>'));
  });

  it('builds a document from an object when there is no original', () => {
    expect(serializeFromSandbox({ r: { '@_v': '1', a: ['1', '2'], b: { c: 'x' } } }, 'XML'))
      .toBe('<r v="1"><a>1</a><a>2</a><b><c>x</c></b></r>');
  });

  it('builds a document when the original is not XML at all', () => {
    expect(serializeFromSandbox({ r: { a: '1' } }, 'XML', 'MSH|^~\\&|not xml')).toBe('<r><a>1</a></r>');
  });

  it('handles a deeply nested document', () => {
    const depth = 90;
    const original = `${'<n>'.repeat(depth)}x${'</n>'.repeat(depth)}`;
    let msg: unknown = 'y';
    for (let i = 0; i < depth; i++) msg = { n: msg };

    const out = serializeFromSandbox(msg, 'XML', original);

    expect(out.startsWith('<n><n><n>')).toBe(true);
    expect(out).toContain('<n>y</n>');
  });
});
