// How GalvaniGraph reads the field that `msg['PID']['PID.3']['PID.3.1']` or another read of a message names in Mirth.

import { singleQuoted } from './mirth-expression-tokens.js';

/** What `msg` or `tmp` is here, where Mirth reads it as E4X XML or a JavaScript object. */
export type MessageView =
  /** `row` and `rows` are of a Database Reader and a Delimited message; `xml` is the root element in Mirth, and here it holds the root element. */
  | { readonly kind: 'hl7' | 'object' | 'row' | 'rows' | 'text' | 'xml' }
  | { readonly kind: 'unreadable'; readonly why: string };

/** `java` is a value from a map, which is a Java string in Mirth and stays one; `js` a value out of a JSON message. */
export type ValueKind = 'text' | 'java' | 'js' | 'list' | 'number' | 'other';

export type Part = string | number;

export interface FieldRead {
  /** For a step with fields; null when it has no path for the field. */
  readonly path: string | null;
  /** Null for XML, which only a step with fields reads. */
  readonly script: string | null;
  readonly kind: ValueKind;
  /** JavaScript conditions under which Mirth's whole expression fails, and not only this field is empty: something it names by a number is not there. */
  readonly requires?: readonly string[];
}

export const HL7_SEGMENT = /^[A-Z][A-Z0-9]{2}$/;

interface Level {
  readonly name: string;
  readonly index: number | null;
}

/** Each name with the index after it, or null for an index with no name before it. */
function levelsOf(parts: readonly Part[]): readonly Level[] | null {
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

/**
 * The path of `['PID']['PID.3'][1]['PID.3.1']`, whose indexes count from 0 and a path's from 1.
 * Where Mirth's names match several fields it reads all of them, as XML; the path reads the first that has a value.
 * `shortest` is how many names it has at least.
 */
function hl7Path(parts: readonly Part[], shortest: 2 | 3): string | null {
  const levels = levelsOf(parts) ?? [];
  const [segment] = levels;
  const last = levels.at(-1);
  if (segment === undefined || last === undefined || !HL7_SEGMENT.test(segment.name)) return null;
  const isPath = levels.every(({ name, index }, depth) => (depth === 0 || isBelow(name, levels[depth - 1]!.name)) && (index === null || depth <= 1));
  // A field holds components, so it is XML in Mirth and not a value; the two that hold the delimiters are.
  const isValue = (levels.length >= shortest && levels.length <= 4) || last.name === 'MSH.1' || last.name === 'MSH.2';
  if (!isPath || !isValue) return null;
  return levels.map(({ name, index }, depth) =>
    `${depth === 0 ? name : name.slice(levels[depth - 1]!.name.length)}${index === null ? '' : `[${String(index + 1)}]`}`).join('');
}

function hl7Requirements(name: string, path: string): readonly string[] {
  return [...path.matchAll(/\[(\d+)\]/g)].map(({ index, 1: number }) => {
    const numbered = path.slice(0, index);
    return `${name}.${numbered.includes('.') ? 'getRepetitionCount' : 'getSegmentCount'}('${numbered}') < ${String(number)}`;
  });
}

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

function memberChain(base: string, parts: readonly Part[]): string {
  return parts.reduce<string>((chain, part) => {
    if (typeof part === 'number') return `${chain}[${String(part)}]`;
    return IDENTIFIER.test(part) ? `${chain}.${part}` : `${chain}[${singleQuoted(part)}]`;
  }, base);
}

/** A dotted path, or null where a name of it holds a dot. */
function dotted(parts: readonly Part[]): string | null {
  return parts.some((part) => part === '' || String(part).includes('.')) ? null : parts.join('.');
}

function xmlPath(parts: readonly Part[]): string | null {
  const names = parts.map((part) => (typeof part === 'string' && part.startsWith('@') ? `@_${part.slice(1)}` : part));
  return names.some((name) => /[:*]/.test(String(name))) ? null : dotted(['*', ...names]);
}

/** `['row'][1]['name']` of a Delimited message. */
function rowPlace(parts: readonly Part[]): { readonly index: number | null; readonly column: string } | null {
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
  return { path: dotted([index ?? 0, column]), script: `(${name}${index === null ? '[0]?.' : `[${String(index)}]`}${read} ?? '').trim()`, kind: 'text' };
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
  return path === null ? null : { path, script: `(${name}.find('${path}') ?? '').trim()`, kind: 'text', requires: hl7Requirements(name, path) };
}

function xmlRead(_name: string, parts: readonly Part[]): FieldRead | null {
  const path = xmlPath(parts);
  return path === null ? null : { path, script: null, kind: 'text' };
}

interface Reader {
  readonly read: (name: string, parts: readonly Part[]) => FieldRead | null;
  /** What is said of a field it does not read. */
  readonly otherwise: string;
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
  const { read, otherwise } = READS[view.kind];
  return read(name, parts) ?? `reads ${source}, ${otherwise}`;
}
