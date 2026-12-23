import { describe, expect, it } from 'vitest';
import { isPlainScript, parseMirthScript } from '../e4x-parser.js';
import { treeOf } from '../tree.js';

function typesIn(source: string): readonly string[] {
  return treeOf(parseMirthScript(source)).order.map((node) => node.type);
}

describe('a Mirth script', () => {
  it.each([
    ['for each', 'for each (var a in b) { a; }', 'ForInStatement'],
    ['for each over several lines', 'for  each\n(a in b) a;', 'ForInStatement'],
    ['any descendant', "msg..PID", 'E4XMember'],
    ['an attribute', 'node.@id', 'E4XMember'],
    ['an attribute by expression', "node.@['id']", 'E4XMember'],
    ['every child', 'node.*;', 'E4XMember'],
    ['a name with a namespace', 'node.ns::name', 'E4XMember'],
    ['a condition on children', "msg.OBX.(@id == 'x')", 'E4XFilter'],
    ['an XML literal', 'var a = <a b="1>2">{x > 1}<b/><!-- > --></a>;', 'E4XLiteral'],
    ['an XML list', 'var a = <><b/></>;', 'E4XLiteral'],
    ['a default namespace', "default xml namespace = 'urn:x';", 'E4XNamespace'],
  ])('is read with %s', (_name, source, type) => {
    expect(typesIn(source)).toContain(type);
  });

  it('keeps the place of what follows XML', () => {
    const source = 'var a = <a/>, b = 2; return b;';
    const last = (parseMirthScript(source)['body'] as { start: number; end: number }[]).at(-1)!;
    expect(source.slice(last.start, last.end)).toBe('return b;');
  });

  it('tells a comparison from XML', () => {
    expect(typesIn('if (a <b && c> d) {}')).not.toContain('E4XLiteral');
  });

  it.each(['var a = <a>;', 'if (', 'try {} catch (e if e) {}', 'let (x = 1) x;'])('is refused whole when %s is in it', (source) => {
    expect(() => parseMirthScript(source)).toThrow(SyntaxError);
  });

  it('is plain only when strict mode takes it', () => {
    expect(isPlainScript('return 1;')).toBe(true);
    expect(isPlainScript('return msg..PID;')).toBe(false);
    expect(isPlainScript('var a = 010;')).toBe(false);
  });
});
