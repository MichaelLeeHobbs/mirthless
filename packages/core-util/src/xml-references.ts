/** What `decode` throws. Neither quotes the document (DATA-GEN-04). */
export const XML_REFERENCE_FAULT = {
  CHARACTER: 'A numeric reference names a character that XML does not allow',
  DOCTYPE_ENTITY: 'The document has a DOCTYPE and uses an entity that is not one of the five XML names',
} as const;

const NAMED: ReadonlyMap<string, string> = new Map([['amp', '&'], ['lt', '<'], ['gt', '>'], ['quot', '"'], ['apos', '\'']]);
const NAMES: ReadonlyMap<string, string> = new Map([...NAMED].map(([name, character]) => [character, `&${name};`]));

const REFERENCE = /&(?:#(\d+)|#[xX]([\da-fA-F]+)|([^\s&;#][^\s&;]*));/g;

/** XML 1.0 section 2.2, and 1.1, which adds the control characters but NUL. */
function isXmlCharacter(codePoint: number, version: number): boolean {
  if (codePoint === 0xfffe || codePoint === 0xffff) return false;
  return codePoint >= 0x20 || codePoint === 0x9 || codePoint === 0xa || codePoint === 0xd || version === 1.1;
}

function isUnicodeCharacter(codePoint: number): boolean {
  return codePoint > 0 && codePoint <= 0x10ffff && (codePoint < 0xd800 || codePoint > 0xdfff);
}

/** The shape of fast-xml-parser's `entityDecoder` option. The parser calls `reset` before each document. */
export interface XmlDecoder {
  readonly setExternalEntities: () => void;
  readonly addInputEntities: () => void;
  readonly reset: () => void;
  readonly setXmlVersion: (version: number) => void;
  readonly decode: (text: string) => string;
}

export interface XmlDecoderOptions {
  /** For a writer that puts characters XML does not allow into references, as Mirth's export does. */
  readonly anyCharacter?: boolean;
}

/**
 * Decodes numeric references and the five XML names, once: what comes out is not read again. It expands
 * no entity that a DOCTYPE declares, and throws for a name such a document may have declared. In a
 * document without a DOCTYPE an unknown name is text.
 *
 * fast-xml-parser's own decoder reads numeric references only together with the HTML names, drops one
 * that XML does not allow without a word, and counts `&lt;` against its limit on entity expansion.
 */
export function xmlDecoder(options: XmlDecoderOptions = {}): XmlDecoder {
  let hasDoctype = false;
  let version = 1;

  const character = (codePoint: number): string => {
    if (!isUnicodeCharacter(codePoint) || (options.anyCharacter !== true && !isXmlCharacter(codePoint, version))) {
      throw new Error(XML_REFERENCE_FAULT.CHARACTER);
    }
    return String.fromCodePoint(codePoint);
  };

  const replacement = (reference: string, decimal?: string, hex?: string, name = ''): string => {
    if (decimal !== undefined) return character(Number.parseInt(decimal, 10));
    if (hex !== undefined) return character(Number.parseInt(hex, 16));
    const named = NAMED.get(name);
    if (named === undefined && hasDoctype) throw new Error(XML_REFERENCE_FAULT.DOCTYPE_ENTITY);
    return named ?? reference;
  };

  return {
    setExternalEntities: () => undefined,
    addInputEntities: () => { hasDoctype = true; },
    reset: () => { hasDoctype = false; version = 1; },
    setXmlVersion: (declared) => { version = declared; },
    decode: (text) => text.replace(REFERENCE, replacement),
  };
}

function reference(character: string): string {
  return NAMES.get(character) ?? `&#${String(character.codePointAt(0))};`;
}

/**
 * A CR as a reference: a reader makes a line feed of a written one. A control character that XML 1.0
 * does not allow stays as it is: a strict reader refuses it either way, and ours refuses only the reference.
 */
export function escapeXmlText(text: string): string {
  return text.replace(/[&<>"'\r\x7f-\x9f]/g, reference);
}

/** Tabs and line breaks as references too: a reader makes spaces of written ones. */
export function escapeXmlAttribute(value: string): string {
  return value.replace(/[&<>"'\t\n\r\x7f-\x9f]/g, reference);
}
