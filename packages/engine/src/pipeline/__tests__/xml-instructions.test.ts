import { describe, expect, it } from 'vitest';
import { parseForSandbox, serializeTransformed } from '../data-type-handler.js';

type Obj = Record<string, unknown>;

const read = (xml: string): Obj => JSON.parse(JSON.stringify(parseForSandbox(xml, 'XML'))) as Obj;

describe('a processing instruction ends at its first ?> (#873)', () => {
  it.each([
    ['two with an apostrophe', "<o><?a it's?><id>1</id><?b it's?></o>"],
    ['one with an apostrophe', "<o><?a it's?><id>1</id></o>"],
    ['one with a single double quote', '<o><?a 5" pipe?><id>1</id></o>'],
    ['one with a lone quote of each kind', `<o><?a 5" it's?><id>1</id><?b 5" it's?></o>`],
    ['one with a quote inside the other kind', `<o><?a x="it's" y='5"'?><id>1</id></o>`],
    ['one before the root element', "<?a it's?><o><id>1</id></o><?b it's?>"],
    ['one before a DOCTYPE and one after it', "<?a it's?><!DOCTYPE o><?b it's?><o><id>1</id></o>"],
    ['one inside a DOCTYPE', `<!DOCTYPE o [<?a it's ]> <o> ?><!ENTITY co "x">]><o><id>1</id></o>`],
    ['one behind a comment with an apostrophe', "<o><!-- it's --><?a it's?><id>1</id></o>"],
    ['one behind a CDATA section with an apostrophe', "<o><![CDATA[it's]]><?a it's?><id>1</id></o>"],
    ['what looks like one in a comment', "<o><!-- <?a it's?> --><id>1</id></o>"],
    ['one with Windows line ends', "<o>\r\n<?a\r\nit's?>\r\n<id>1</id>\r\n<?b it's?></o>"],
  ])('reads the content after %s, and keeps the text', (_name, xml) => {
    const message = read(xml);
    const root = message['o'] as Obj;
    expect(root['id']).toBe('1');

    root['id'] = '2';

    expect(serializeTransformed(message, xml, 'XML')).toBe(xml.replace('<id>1</id>', '<id>2</id>'));
  });

  it.each(["<?a it's?>", `<![CDATA["> <?a it's?>]]>`])('minds no quote in a closing tag before %s, as the library does', (after) => {
    const xml = `<o><b></b">${after}<id>1</id></o>`;
    const message = read(xml);
    (message['o'] as Obj)['id'] = '2';

    expect(serializeTransformed(message, xml, 'XML')).toBe(`<o><b></b>${after}<id>2</id></o>`);
  });

  it('takes what follows a ?> between quotes as text', () => {
    expect(read('<o><?a x="?>"?></o>')).toEqual({ o: { '?a': { '@_x': true }, '#text': '"?>' } });
  });

  it.each([
    ['a CDATA section', "<o><![CDATA[<?a it's?>]]><id>1</id></o>", { '#text': "<?a it's?>", id: '1' }],
    ['an attribute', `<o a="> <?a it's?>"><id>1</id></o>`, { '@_a': "> <?a it's?>", id: '1' }],
  ])('leaves what looks like one alone in %s', (_name, xml, root) => {
    expect(read(xml)).toEqual({ o: root });
  });

  it.each([
    ['an instruction', "<o><id>1</id><?a it's </o>"],
    ['an instruction inside a DOCTYPE', "<!DOCTYPE o [<?a it's ]><o><id>1</id></o>"],
    ['a comment', "<o><?a it's?><!-- <id>1</id></o>"],
    ['a tag', `<o><?a it's?><id a="1>1</id></o>`],
    ['a tag with a quote that an instruction seems to close', `<?a it's?><!DOCTYPE o><b t="x' ?><o><id>1</id></o>`],
  ])('refuses %s without an end', (_name, xml) => {
    expect(() => read(xml)).toThrow();
  });
});
