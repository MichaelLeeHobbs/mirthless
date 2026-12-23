// Scripts edit XML as a plain object, which cannot hold document order: repeated
// elements are grouped into one array and the text around child elements is
// joined into one `#text`. So the edited object is written back in the original
// document's order: removed elements are dropped, added ones appended to their
// parent, and comments, CDATA and whitespace the script cannot see stay put.

import { XMLParser, type X2jOptions, type XMLMetaData } from 'fast-xml-parser';
import { escapeXmlAttribute, escapeXmlText, isPlainObject, xmlDecoder } from '@galvanigraph/core-util';
import { DOCTYPE_NOT_FOUND, splitAtDoctype, type AroundDoctype } from './xml-doctype.js';
import { readableInstructions } from './xml-instructions.js';

const ATTR_PREFIX = '@_';
const TEXT = '#text';
const COMMENT = '#comment';
const CDATA = '#cdata';
const ATTRS = ':@';
const DECLARATION = '?xml';
/** Its node holds the text itself, where a node of the library holds a list. */
const DOCTYPE = '!DOCTYPE';
const BYTE_ORDER_MARK = String.fromCharCode(0xfeff);
/** The library drops text beside the root element, but not inside an element, so the document is read inside this one. */
const WRAPPER = 'w';
const MAX_NESTED_TAGS = 100;

export const STRAY_CLOSING_TAG = 'The XML message has a closing tag without an opening tag, so a changed message cannot keep what follows it';

/** For reading a DOCTYPE. No entity that it declares is expanded (D-571). */
export const DOCTYPE_LIMITS = { enabled: true, maxEntityCount: 100, maxEntitySize: 10_000 } as const;

// Text and attributes stay as they are written in the original, references and all, so that what
// the script left alone goes out as it came (D-570). What the script wrote is escaped here.
const orderedOptions: X2jOptions = {
  preserveOrder: true,
  ignoreAttributes: false,
  attributeNamePrefix: ATTR_PREFIX,
  allowBooleanAttributes: true,
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: false,
  commentPropName: COMMENT,
  cdataPropName: CDATA,
  processEntities: { ...DOCTYPE_LIMITS, enabled: false },
  maxNestedTags: MAX_NESTED_TAGS + 1,
  onDangerousProperty: (name: string): string => name,
};
const doctypeParser = new XMLParser(orderedOptions);
// A DOCTYPE is cut out before this one reads. The library reads any other and leaves it out without a word.
const orderedParser = new XMLParser({
  ...orderedOptions,
  captureMetaData: true,
  entityDecoder: { ...xmlDecoder(), addInputEntities: (): void => { throw new Error(DOCTYPE_NOT_FOUND); } },
});

/** A node of fast-xml-parser's ordered tree: one tag key holding its children, plus optional attributes. */
type OrderedNode = Record<string, unknown>;

const PLACE = XMLParser.getMetaDataSymbol() as unknown as symbol;
/**
 * The text of each processing instruction, by what a script sees of it. The library reads its data as
 * attributes, but it may be any text. Not by its place, which changes when a script removes something before it.
 */
type Instructions = Map<string, Map<OrderedNode, string>>;

interface Work {
  readonly edited: unknown;
  /** The unedited value, to tell whether the text changed. */
  readonly before: unknown;
  readonly original: readonly OrderedNode[];
  readonly out: OrderedNode[];
}

interface Original {
  readonly nodes: readonly OrderedNode[];
  readonly instructions: Instructions;
}

function tagOf(node: OrderedNode): string {
  for (const key of Object.keys(node)) {
    if (key !== ATTRS) return key;
  }
  return TEXT;
}

function isDoctype(node: OrderedNode): boolean {
  return typeof node[DOCTYPE] === 'string';
}

function occurrences(parent: unknown, tag: string): readonly unknown[] {
  if (!isPlainObject(parent) || !Object.hasOwn(parent, tag)) return [];
  const value = parent[tag];
  if (Array.isArray(value)) return value as readonly unknown[];
  return value === undefined ? [] : [value];
}

function textOf(value: unknown): string {
  if (isPlainObject(value)) return value[TEXT] === undefined || value[TEXT] === null ? '' : String(value[TEXT]);
  if (value === undefined || value === null || Array.isArray(value)) return '';
  return String(value);
}

// The original was read before, so nothing in it is left to refuse.
const asRead = xmlDecoder({ anyCharacter: true });

/** What the reader leaves out of the script's text, so by its rule: `&#32;` between elements is blank too. */
function isBlankText(node: OrderedNode): boolean {
  return typeof node[TEXT] === 'string' && asRead.decode(node[TEXT]).trim() === '';
}

function own(holder: unknown, key: string): unknown {
  return isPlainObject(holder) && Object.hasOwn(holder, key) ? holder[key] : undefined;
}

interface Versions {
  readonly edited: unknown;
  readonly before: unknown;
  readonly node: OrderedNode | undefined;
}

function attributesOf({ edited, before, node }: Versions): Record<string, string> | undefined {
  if (!isPlainObject(edited)) return undefined;
  const attrs: Record<string, string> = {};
  let any = false;
  for (const [key, attr] of Object.entries(edited)) {
    if (!key.startsWith(ATTR_PREFIX) || attr === undefined || attr === null) continue;
    const written = own(node?.[ATTRS], key);
    // Every value is written in double quotes, so one that was inside single quotes needs its name.
    attrs[key] = typeof written === 'string' && attr === own(before, key) ? written.replaceAll('"', '&quot;') : escapeXmlAttribute(String(attr));
    any = true;
  }
  return any ? attrs : undefined;
}

function element(tag: string, versions: Versions, stack: Work[]): OrderedNode {
  const children: OrderedNode[] = [];
  const node: OrderedNode = { [tag]: children };
  const attrs = attributesOf(versions);
  if (attrs) node[ATTRS] = attrs;
  const original = own(versions.node, tag);
  const { edited, before } = versions;
  stack.push({ edited, before, original: Array.isArray(original) ? original as readonly OrderedNode[] : [], out: children });
  return node;
}

/** With the order of the attributes, because in an instruction that is content. */
function viewOf(tag: string, value: unknown): string {
  return tag + JSON.stringify(value);
}

function instructionView(tag: string, node: OrderedNode): string {
  const attrs = node[ATTRS] as Record<string, unknown> | undefined;
  if (attrs === undefined) return viewOf(tag, '');
  return viewOf(tag, Object.fromEntries(Object.entries(attrs).map(([key, attr]) => [key, typeof attr === 'string' ? asRead.decode(attr) : attr])));
}

/** Two that a script sees alike can have other texts, so the one in this place comes first. */
function writtenInstruction(tag: string, edited: unknown, node: OrderedNode | undefined, instructions: Instructions): OrderedNode | undefined {
  const texts = tag.startsWith('?') ? instructions.get(viewOf(tag, edited)) : undefined;
  if (texts === undefined) return undefined;
  return { [TEXT]: (node && texts.get(node)) ?? texts.values().next().value };
}

function mergeOriginal(work: Work, instructions: Instructions, used: Map<string, number>, stack: Work[]): void {
  const textChanged = textOf(work.edited) !== textOf(work.before);
  let wroteText = !textChanged;
  for (const node of work.original) {
    const tag = tagOf(node);
    if (tag === COMMENT || isDoctype(node)) { work.out.push(node); continue; }
    if (tag === TEXT || tag === CDATA) {
      // Whitespace between elements is formatting the script never saw: keep it.
      if (!textChanged || (tag === TEXT && isBlankText(node) && work.original.length > 1)) { work.out.push(node); continue; }
      if (!wroteText && textOf(work.edited) !== '') work.out.push({ [TEXT]: escapeXmlText(textOf(work.edited)) });
      wroteText = true;
      continue;
    }
    const index = used.get(tag) ?? 0;
    used.set(tag, index + 1);
    const now = occurrences(work.edited, tag);
    if (index >= now.length) continue; // removed by the script
    const versions = { edited: now[index], before: occurrences(work.before, tag)[index], node };
    work.out.push(writtenInstruction(tag, versions.edited, node, instructions) ?? element(tag, versions, stack));
  }
  if (!wroteText && textOf(work.edited) !== '') work.out.unshift({ [TEXT]: escapeXmlText(textOf(work.edited)) });
}

function appendAdded(work: Work, instructions: Instructions, used: Map<string, number>, stack: Work[]): void {
  if (!isPlainObject(work.edited)) return;
  for (const key of Object.keys(work.edited)) {
    if (key === TEXT || key.startsWith(ATTR_PREFIX)) continue;
    const now = occurrences(work.edited, key);
    for (let i = used.get(key) ?? 0; i < now.length; i++) {
      if (key === CDATA) work.out.push({ [key]: [{ [TEXT]: textOf(now[i]) }] });
      else if (key === COMMENT) work.out.push({ [key]: [{ [TEXT]: textOf(now[i]).replace(/-(?=-|$)/g, '- ') }] });
      else {
        const added = writtenInstruction(key, now[i], undefined, instructions) ?? element(key, { edited: now[i], before: undefined, node: undefined }, stack);
        if (key === DECLARATION) work.out.unshift(added);
        else work.out.push(added);
      }
    }
  }
}

function contentOf(node: OrderedNode, tag: string): string {
  return (node[tag] as readonly OrderedNode[]).map(textOf).join('');
}

function openTag(tag: string, node: OrderedNode, end: string): string {
  const attrs = Object.entries((node[ATTRS] ?? {}) as Record<string, string>);
  return `<${tag}${attrs.map(([key, value]) => ` ${key.slice(ATTR_PREFIX.length)}="${value}"`).join('')}${end}`;
}

/** The library's builder writes `'` in an attribute as a reference whatever it is told. */
function write(root: readonly OrderedNode[]): string {
  const parts: string[] = [];
  const stack: Array<OrderedNode | string> = [...root].reverse();
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (typeof node === 'string') { parts.push(node); continue; }
    const tag = tagOf(node);
    if (tag === TEXT) parts.push(textOf(node));
    else if (isDoctype(node)) parts.push(String(node[DOCTYPE]));
    else if (tag === COMMENT) parts.push(`<!--${contentOf(node, tag)}-->`);
    else if (tag === CDATA) parts.push(`<![CDATA[${contentOf(node, tag).replaceAll(']]>', ']]]]><![CDATA[>')}]]>`);
    else if (tag.startsWith('?')) parts.push(openTag(tag, node, '?>'));
    else {
      parts.push(openTag(tag, node, '>'));
      stack.push(`</${tag}>`);
      const children = node[tag] as readonly OrderedNode[];
      for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]!);
    }
  }
  return parts.join('');
}

/** The parser reads every line end as a line feed. That stays so in a document that mixes them. */
function withLineEndsOf(original: string | undefined, built: string): string {
  const onlyWindows = original !== undefined && original.includes('\r\n') && !/\r(?!\n)|(?<!\r)\n/.test(original);
  return onlyWindows ? built.replaceAll('\n', '\r\n') : built;
}

/**
 * The text was read before, so this fails only when it was cut at another place than the library ends
 * the DOCTYPE. The library's own error can quote the message, so it goes no further (DATA-GEN-04).
 */
function parseNodes(parser: XMLParser, text: string): OrderedNode[] {
  try {
    return parser.parse(text) as OrderedNode[];
  } catch {
    throw new Error(DOCTYPE_NOT_FOUND);
  }
}

function findInstructions(nodes: readonly OrderedNode[], text: string, instructions: Instructions): void {
  if (!text.includes('<?')) return;
  const stack = [nodes];
  while (stack.length > 0) {
    for (const node of stack.pop()!) {
      const tag = tagOf(node);
      const { startIndex, endIndex } = (node as Record<symbol, XMLMetaData | undefined>)[PLACE] ?? {};
      if (tag.startsWith('?')) {
        if (startIndex === undefined || endIndex === undefined) continue;
        const view = instructionView(tag, node);
        instructions.set(view, (instructions.get(view) ?? new Map<OrderedNode, string>()).set(node, text.slice(startIndex, endIndex)));
      } else if (Array.isArray(node[tag])) stack.push(node[tag] as readonly OrderedNode[]);
    }
  }
}

function readNodes(content: string, instructions: Instructions): OrderedNode[] {
  const text = `<${WRAPPER}>${content}</${WRAPPER}>`;
  const parsed = parseNodes(orderedParser, readableInstructions(text));
  findInstructions(parsed, text, instructions);
  const [wrapper, ...rest] = parsed;
  // A stray closing tag has closed the wrapper, and the library drops text again from there on.
  if (rest.some((node) => tagOf(node) !== TEXT || !isBlankText(node))) throw new Error(STRAY_CLOSING_TAG);
  return [...wrapper?.[WRAPPER] as OrderedNode[], ...rest];
}

/**
 * A DOCTYPE names the root element, so it goes when the script has replaced that. It is kept only when
 * the library, which gave the script the message, takes the same text for it.
 */
function doctypeNodes({ doctype, readable }: AroundDoctype, root: string | undefined, edited: unknown): OrderedNode[] {
  if (doctype === '') return [];
  if (parseNodes(doctypeParser, readable).some((node) => !tagOf(node).startsWith('#'))) throw new Error(DOCTYPE_NOT_FOUND);
  return root === undefined || occurrences(edited, root).length > 0 ? [{ [DOCTYPE]: doctype }] : [];
}

function readOrdered(original: string, edited: unknown): Original {
  const around = splitAtDoctype(original.replace(/\r\n?/g, '\n'));
  const instructions: Instructions = new Map();
  const content = readNodes(around.after, instructions);
  const root = content.map(tagOf).find((tag) => !/^[?#]/.test(tag));
  // Text without any element was no XML, so nothing in it belongs to what the script built.
  const kept = root === undefined ? content.filter((node) => tagOf(node) !== TEXT || isBlankText(node)) : content;
  return { nodes: [...readNodes(around.before, instructions), ...doctypeNodes(around, root, edited), ...kept], instructions };
}

/**
 * `before` is the object form of `original` before the script ran. It is undefined when the original is
 * not XML, because the script built the document from other data.
 */
export function buildXmlInOriginalOrder(edited: unknown, before: unknown, original: string | undefined): string {
  const root: OrderedNode[] = [];
  const source = before === undefined ? '' : original ?? '';
  // Nothing may stand before the mark, a declaration that the script adds included.
  const mark = source.startsWith(BYTE_ORDER_MARK) ? BYTE_ORDER_MARK : '';
  const { nodes, instructions }: Original = source === '' ? { nodes: [], instructions: new Map() } : readOrdered(source.slice(mark.length), edited);
  const stack: Work[] = [{ edited, before, original: nodes, out: root }];
  while (stack.length > 0) {
    const work = stack.pop()!;
    const used = new Map<string, number>();
    mergeOriginal(work, instructions, used, stack);
    appendAdded(work, instructions, used, stack);
  }
  return mark + withLineEndsOf(original, write(root));
}
