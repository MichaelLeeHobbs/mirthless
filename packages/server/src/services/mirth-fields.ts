// How GalvaniGraph reads the field that `msg['PID']['PID.3']['PID.3.1']` or another read of a message names in Mirth.

import { xmlElements, xmlText, type XmlKey } from '@galvanigraph/engine';
import { singleQuoted } from './mirth-expression-tokens.js';

/** What `msg` or `tmp` is here, where Mirth reads it as E4X XML or a JavaScript object. */
export type MessageView =
  /** `row` and `rows` are of a Database Reader and a Delimited message; `xml` is the root element in Mirth, and here it holds the root element. */
  | { readonly kind: 'object' | 'row' | 'rows' | 'text' | 'xml' }
  /** Without them a component is one text in Mirth, with its `&`. */
  | { readonly kind: 'hl7'; readonly hasSubcomponents: boolean }
  | { readonly kind: 'unreadable'; readonly why: string };

/** `java` is a value from a map, which is a Java string in Mirth and stays one; `js` a value out of a JSON message. */
export type ValueKind = 'text' | 'java' | 'js' | 'list' | 'number' | 'other';

/** The variable of an Iterator, which counts from 0. */
export interface LoopIndex {
  readonly variable: string;
}

export type Part = string | number | LoopIndex;

export function isLoopIndex(part: Part | null | undefined): part is LoopIndex {
  return typeof part === 'object' && part !== null;
}

/** Something that Mirth's whole expression fails without. */
export interface Requirement {
  /** The path up to the number, as in `OBX[2]` and `PID.3[1]`. */
  readonly part: string;
  /** JavaScript that is true when it is not there. */
  readonly missing: string;
}

export interface FieldRead {
  /** For a step with fields; null when it has no path for the field. */
  readonly path: string | null;
  readonly script: string;
  readonly kind: ValueKind;
  /** What must be in the message: without it Mirth's whole expression fails, and not only this field is empty. */
  readonly requires?: readonly Requirement[];
}

export const HL7_SEGMENT = /^[A-Z][A-Z0-9]{2}$/;

interface Level {
  readonly name: string;
  readonly index: number | LoopIndex | null;
}

/** Each name with the index after it, or null for an index with no name before it. */
export function levelsOf(parts: readonly Part[]): readonly Level[] | null {
  const levels: Level[] = [];
  for (const part of parts) {
    const last = levels.at(-1);
    if (typeof part === 'string') levels.push({ name: part, index: null });
    else if (last === undefined || last.index !== null) return null;
    else levels[levels.length - 1] = { name: last.name, index: part };
  }
  return levels;
}

/** Whether the name is the one above it and a number, as `PID.3.1` is below `PID.3`. */
export function isBelow(name: string, above: string): boolean {
  return name.startsWith(`${above}.`) && /^[1-9]\d*$/.test(name.slice(above.length + 1));
}

function indexText(index: Level['index']): string {
  if (index === null) return '';
  return isLoopIndex(index) ? `[\${${index.variable} + 1}]` : `[${String(index + 1)}]`;
}

/** An HL7 path as a JavaScript literal. One that a loop numbers has `${i + 1}` in it, which no HL7 name can. */
export function pathLiteral(path: string): string {
  return path.includes('$') ? `\`${path}\`` : `'${path}'`;
}

/**
 * The path of `['PID']['PID.3'][1]['PID.3.1']`, whose indexes count from 0 and a path's from 1.
 * Where Mirth's names match several fields it reads all of them, as XML; the path reads the first that has a value.
 * `shortest` is how many names it has at least.
 */
export function hl7Path(parts: readonly Part[], shortest: 1 | 2 | 3): string | null {
  const levels = levelsOf(parts) ?? [];
  const [segment] = levels;
  const last = levels.at(-1);
  if (segment === undefined || last === undefined || !HL7_SEGMENT.test(segment.name)) return null;
  const isPath = levels.every(({ name, index }, depth) => (depth === 0 || isBelow(name, levels[depth - 1]!.name)) && (index === null || depth <= 1));
  // A field holds components, so it is XML in Mirth and not a value; the two that hold the delimiters are.
  const isValue = (levels.length >= shortest && levels.length <= 4) || last.name === 'MSH.1' || last.name === 'MSH.2';
  if (!isPath || !isValue) return null;
  return levels.map(({ name, index }, depth) =>
    `${depth === 0 ? name : name.slice(levels[depth - 1]!.name.length)}${indexText(index)}`).join('');
}

/** The segments and repetitions a path names by a number. */
function hl7Requirements(name: string, path: string): readonly Requirement[] {
  return [...path.matchAll(/\[(?:\$\{)?([^\]}]+)\}?\]/g)].map(({ index, 0: number, 1: least }) => {
    const numbered = path.slice(0, index);
    return { part: numbered + number, missing: `${hl7Count(name, numbered)} < ${least!}` };
  });
}

function hl7Count(message: string, path: string): string {
  return `${message}.${path.includes('.') ? 'getRepetitionCount' : 'getSegmentCount'}(${pathLiteral(path)})`;
}

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

export function memberChain(base: string, parts: readonly Part[]): string {
  return parts.reduce<string>((chain, part) => {
    if (typeof part !== 'string') return `${chain}[${isLoopIndex(part) ? part.variable : String(part)}]`;
    return IDENTIFIER.test(part) ? `${chain}.${part}` : `${chain}[${singleQuoted(part)}]`;
  }, base);
}

/** A dotted path, or null where a name of it holds a dot or a loop numbers it. */
function dotted(parts: readonly Part[]): string | null {
  return parts.some((part) => part === '' || isLoopIndex(part) || String(part).includes('.')) ? null : parts.join('.');
}

/** E4X takes a text that is a number, as in `['l']['1']`, for the number. */
function xmlName(part: Part): Part {
  if (typeof part !== 'string') return part;
  if (/^(?:0|[1-9]\d*)$/.test(part)) return Number(part);
  return part.startsWith('@') ? `@_${part.slice(1)}` : part;
}

/** From the root down, as the names are here; null for one with a namespace or a wildcard. */
export function xmlNames(parts: readonly Part[]): readonly Part[] | null {
  const names = parts.map(xmlName);
  return names.some((name) => typeof name === 'string' && /[:*]/.test(name)) ? null : ['*', ...names];
}

function xmlPath(parts: readonly Part[]): string | null {
  const names = xmlNames(parts);
  return names === null ? null : dotted(names);
}

export function xmlKey(name: Part): XmlKey {
  if (typeof name === 'string') return name;
  return { from: isLoopIndex(name) ? name.variable : String(name) };
}

function xmlPart(names: readonly Part[]): string {
  return names.map((name) => (isLoopIndex(name) ? `[${name.variable}]` : String(name))).join('.');
}

function xmlRequirements(message: string, names: readonly Part[]): readonly Requirement[] {
  return names.flatMap((name, at) => {
    if (typeof name === 'string') return [];
    const upTo = names.slice(0, at + 1);
    return [{ part: xmlPart(upTo), missing: `${xmlElements(message, upTo.map(xmlKey))}.length === 0` }];
  });
}

/** `['row'][1]['name']` of a Delimited message. */
export function rowPlace(parts: readonly Part[]): { readonly index: number | LoopIndex | null; readonly column: string } | null {
  const [row, index, column] = parts.length === 2 ? [parts[0], null, parts[1]] : parts;
  if (parts.length > 3 || row !== 'row' || typeof index === 'string' || index === undefined || typeof column !== 'string') return null;
  return { index, column };
}

/** Without an index, the first row. */
function rowRead(name: string, parts: readonly Part[]): FieldRead | null {
  const place = rowPlace(parts);
  if (place === null) return null;
  const { index, column } = place;
  const read = `[${singleQuoted(column)}]`;
  // A row that is not there fails the expression in Mirth when it is named by its index.
  const row = index === null ? `${name}[0]?.` : memberChain(name, [index]);
  return { path: dotted([index ?? 0, column]), script: `(${row}${read} ?? '').trim()`, kind: 'text' };
}

/** Mirth has the names of the columns in lower case, whatever the database calls them. */
function columnRead(name: string, parts: readonly Part[]): FieldRead | null {
  const [column] = parts;
  if (parts.length > 1 || typeof column !== 'string') return null;
  const found = `Object.entries(${name}).find(([column]) => column.toLowerCase() === ${singleQuoted(column)})`;
  return { path: null, script: `String(${found}?.[1] ?? '').trim()`, kind: 'text' };
}

function hl7Read(name: string, parts: readonly Part[]): FieldRead | null {
  const path = hl7Path(parts, 3);
  return path === null ? null : { path, script: `(${name}.find(${pathLiteral(path)}) ?? '').trim()`, kind: 'text', requires: hl7Requirements(name, path) };
}

function xmlRead(name: string, parts: readonly Part[]): FieldRead | null {
  const names = xmlNames(parts);
  if (names === null || names.some((key) => key === '' || (typeof key === 'string' && key.includes('.')))) return null;
  const text = `(${xmlText(name, names.map(xmlKey), xmlPart(names))} ?? '')`;
  const last = names.at(-1);
  const isAttribute = typeof last === 'string' && last.startsWith('@_');
  return { path: dotted(names), script: isAttribute ? text : `${text}.trim()`, kind: 'text', requires: xmlRequirements(name, names) };
}

interface Reader {
  readonly read: (name: string, parts: readonly Part[]) => FieldRead | null;
  /** What is said of a field it does not read. */
  readonly otherwise: string;
}

/** What an Iterator goes through. */
export interface ListRead {
  /** JavaScript of how many it has. */
  readonly count: string;
  /** One of it as {@link Requirement.part} has it, or null when nothing needs to know. */
  readonly part: string | null;
  readonly requires: readonly Requirement[];
}

function hl7List(name: string, parts: readonly Part[], variable: string): ListRead | null {
  const path = parts.length > 0 && typeof parts.at(-1) === 'string' && (levelsOf(parts)?.length ?? 0) <= 2 ? hl7Path(parts, 1) : null;
  return path === null ? null : { count: hl7Count(name, path), part: `${path}[\${${variable} + 1}]`, requires: hl7Requirements(name, path) };
}

function xmlList(name: string, parts: readonly Part[], variable: string): ListRead | null {
  const names = xmlNames(parts);
  if (names === null || names.includes('') || typeof names.at(-1) !== 'string') return null;
  return { count: `${xmlElements(name, names.map(xmlKey))}.length`, part: xmlPart([...names, { variable }]), requires: xmlRequirements(name, names) };
}

/** Mirth counts 0 for what is not there or has no length. */
function objectList(name: string, parts: readonly Part[]): ListRead {
  return { count: `(${memberChain(name, parts)}?.length || 0)`, part: null, requires: [] };
}

/** The list as GalvaniGraph counts it, or why it cannot. `source` is the expression as Mirth has it. */
export function listRead(name: string, view: MessageView, parts: readonly Part[], variable: string, source: string): ListRead | string {
  switch (view.kind) {
    case 'unreadable': return view.why;
    case 'hl7': return hl7List(name, parts, variable) ?? `is ${source}, which is not the segments of a name or the repetitions of a field`;
    case 'xml': return xmlList(name, parts, variable) ?? `is ${source}, which has no path here`;
    case 'object': return objectList(name, parts);
    case 'rows': return parts.length === 1 && parts[0] === 'row' ? { count: `${name}.length`, part: null, requires: [] } : `is ${source}, which is not the rows of the message`;
    default: return `is ${source}, and the message has no lists here`;
  }
}

const READS: Readonly<Record<Exclude<MessageView['kind'], 'text' | 'unreadable'>, Reader>> = {
  object: { read: (name, parts) => ({ path: dotted(parts), script: memberChain(name, parts), kind: 'js' }), otherwise: '' },
  hl7: { read: hl7Read, otherwise: 'which is not one value of an HL7 message' },
  row: { read: columnRead, otherwise: 'which is not a column of a row' },
  rows: { read: rowRead, otherwise: 'which is not a column of a row' },
  xml: { read: xmlRead, otherwise: 'which has no path here' },
};

export interface FieldTarget {
  /** For `fieldWrite`; null for a message that is text and set as a whole. */
  readonly path: string | null;
  /** Whether Mirth names a row without its number, which fails there when there are several. */
  readonly isOnlyRow: boolean;
}

function rowTarget(parts: readonly Part[]): FieldTarget | null {
  const place = rowPlace(parts);
  const path = place === null ? null : dotted([place.index ?? 0, place.column]);
  return path === null ? null : { path, isOnlyRow: place?.index === null };
}

const PATHS = {
  hl7: (parts: readonly Part[]): string | null => hl7Path(parts, 2),
  xml: xmlPath,
  object: dotted,
} as const;

/** Where a value goes that Mirth assigns to a field, or why GalvaniGraph cannot put it there. */
export function fieldTarget(view: MessageView, parts: readonly Part[], source: string): FieldTarget | string {
  if (view.kind === 'unreadable') return view.why;
  if (view.kind === 'text') return parts.length === 0 ? { path: null, isOnlyRow: false } : 'is a field of a message that is text here';
  if (parts.length === 0) return 'is the whole message';
  if (view.kind === 'row') return 'is a column of a row, which is no XML here';
  if (view.kind === 'rows') return rowTarget(parts) ?? `is ${source}, which is not a column of a row`;
  const path = PATHS[view.kind](parts);
  return path === null ? `is ${source}, which is not one field of the message here` : { path, isOnlyRow: false };
}

/** A field as GalvaniGraph reads it, or why it cannot. `source` is the expression as Mirth has it. */
export function fieldRead(name: string, view: MessageView, parts: readonly Part[], source: string): FieldRead | string {
  if (view.kind === 'unreadable') return view.why;
  if (view.kind === 'text') return parts.length === 0 ? { path: null, script: name, kind: 'text' } : 'reads a field of a message that is text here';
  if (parts.length === 0) return 'uses the whole message';
  if (view.kind === 'hl7' && !view.hasSubcomponents && (levelsOf(parts)?.length ?? 0) > 3) return `reads ${source}, a part of a component, which this Mirth channel does not take apart`;
  const { read, otherwise } = READS[view.kind];
  return read(name, parts) ?? `reads ${source}, ${otherwise}`;
}
