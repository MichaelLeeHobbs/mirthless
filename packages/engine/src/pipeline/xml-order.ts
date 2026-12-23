// Scripts edit XML as a plain object, which cannot hold document order: repeated
// elements are grouped into one array and the text around child elements is
// joined into one `#text`. So the edited object is written back in the original
// document's order: removed elements are dropped, added ones appended to their
// parent, and comments, CDATA and whitespace the script cannot see stay put.

import { XMLParser } from 'fast-xml-parser';
import { escapeXmlAttribute, escapeXmlText, isPlainObject, xmlDecoder } from '@galvanigraph/core-util';

const ATTR_PREFIX = '@_';
const TEXT = '#text';
const COMMENT = '#comment';
const CDATA = '#cdata';
const ATTRS = ':@';
const DECLARATION = '?xml';
/** Text of the original that goes out as it stands. No element can have this name. */
const AS_IT_STANDS = '#raw';

/** For reading a DOCTYPE. No entity that it declares is expanded (D-571). */
export const DOCTYPE_LIMITS = { enabled: true, maxEntityCount: 100, maxEntitySize: 10_000 } as const;

// Text and attributes stay as they are written in the original, references and all, so that what
// the script left alone goes out as it came (D-570). What the script wrote is escaped here.
const orderedParser = new XMLParser({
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
  onDangerousProperty: (name: string): string => name,
});

/** A node of fast-xml-parser's ordered tree: one tag key holding its children, plus optional attributes. */
type OrderedNode = Record<string, unknown>;

interface Work {
  readonly edited: unknown;
  /** The unedited value, to tell whether the text changed. */
  readonly before: unknown;
  readonly original: readonly OrderedNode[];
  readonly out: OrderedNode[];
}

function tagOf(node: OrderedNode): string {
  for (const key of Object.keys(node)) {
    if (key !== ATTRS) return key;
  }
  return TEXT;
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

function mergeOriginal(work: Work, used: Map<string, number>, stack: Work[]): void {
  const textChanged = textOf(work.edited) !== textOf(work.before);
  let wroteText = !textChanged;
  for (const node of work.original) {
    const tag = tagOf(node);
    if (tag === COMMENT || tag === AS_IT_STANDS) { work.out.push(node); continue; }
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
    work.out.push(element(tag, { edited: now[index], before: occurrences(work.before, tag)[index], node }, stack));
  }
  if (!wroteText && textOf(work.edited) !== '') work.out.unshift({ [TEXT]: escapeXmlText(textOf(work.edited)) });
}

function appendAdded(work: Work, used: Map<string, number>, stack: Work[]): void {
  if (!isPlainObject(work.edited)) return;
  for (const key of Object.keys(work.edited)) {
    if (key === TEXT || key.startsWith(ATTR_PREFIX)) continue;
    const now = occurrences(work.edited, key);
    for (let i = used.get(key) ?? 0; i < now.length; i++) {
      if (key === CDATA) work.out.push({ [key]: [{ [TEXT]: textOf(now[i]) }] });
      else if (key === COMMENT) work.out.push({ [key]: [{ [TEXT]: textOf(now[i]).replace(/-(?=-|$)/g, '- ') }] });
      else {
        const added = element(key, { edited: now[i], before: undefined, node: undefined }, stack);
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
    else if (tag === AS_IT_STANDS) parts.push(String(node[tag]));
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

const DOCTYPE = /<!DOCTYPE(?:[^"'<>[]|"[^"]*"|'[^']*')*(?:\[(?:[^"'<\]]|"[^"]*"|'[^']*'|<!--[\s\S]*?-->|<(?!!--))*\]\s*)?>/y;
const BEFORE_ROOT = /\s+|<!--[\s\S]*?-->|<\?[\s\S]*?\?>/y;

function matchAt(pattern: RegExp, text: string, position: number): string {
  pattern.lastIndex = position;
  return pattern.exec(text)?.[0] ?? '';
}

/**
 * The library leaves a DOCTYPE out of its tree, and white space beside one, before the root element
 * and at the end of the document. They are put back from the text. A DOCTYPE names the root element,
 * so it goes when the script has replaced that.
 */
function withWhatStandsAround(ordered: readonly OrderedNode[], text: string, edited: unknown): OrderedNode[] {
  const original = text.replace(/\r\n?/g, '\n');
  const rest = [...ordered];
  const nodes: OrderedNode[] = [];
  const root = ordered.map(tagOf).find((tag) => !/^[?#]/.test(tag));
  const keepsRoot = root !== undefined && occurrences(edited, root).length > 0;
  for (let position = 0; ;) {
    const doctype = matchAt(DOCTYPE, original, position);
    const found = doctype === '' ? matchAt(BEFORE_ROOT, original, position) : doctype;
    if (found === '') break;
    position += found.length;
    while (rest[0] !== undefined && tagOf(rest[0]) === TEXT) rest.shift();
    if (found.startsWith('<?') || found.startsWith('<!--')) nodes.push(...rest.splice(0, 1));
    else if (doctype === '' || keepsRoot) nodes.push({ [AS_IT_STANDS]: found });
  }
  return [...nodes, ...rest, { [AS_IT_STANDS]: original.slice(original.trimEnd().length) }];
}

/**
 * `before` is the object form of `original` before the script ran. It is undefined when the original is
 * not XML, because the script built the document from other data.
 */
export function buildXmlInOriginalOrder(edited: unknown, before: unknown, original: string | undefined): string {
  const root: OrderedNode[] = [];
  const ordered = original === undefined || before === undefined ? [] : withWhatStandsAround(orderedParser.parse(original) as OrderedNode[], original, edited);
  const stack: Work[] = [{ edited, before, original: ordered, out: root }];
  while (stack.length > 0) {
    const work = stack.pop()!;
    const used = new Map<string, number>();
    mergeOriginal(work, used, stack);
    appendAdded(work, used, stack);
  }
  return withLineEndsOf(original, write(root));
}
