// The JavaScript that puts `value` in a field of the message a transformer sends.
// A field that repeats, or whose place is not there, throws where Mirth throws: a write to the first one would send a wrong message and say nothing.

import { numbered, parsePath, type Result } from '@galvanigraph/core-util';
import { pathProblem } from './field-paths.js';

export interface WriteTarget {
  readonly path: string;
  /** The variable that holds the message: `tmp` with an outbound template, else `msg`. */
  readonly message: 'msg' | 'tmp';
  readonly dataType: string;
  /** Starts each error. */
  readonly what: string;
}

export function refused(message: string): Result<never> {
  return { ok: false, value: null, error: new Error(message) } as Result<never>;
}

export function script(value: string): Result<string> {
  return { ok: true, value, error: null };
}

/** A statement that fails the message, which names the field that cannot be set. */
export function failWhen(condition: string, target: Pick<WriteTarget, 'what' | 'path'>, why: string): string {
  return `if (${condition}) throw new Error(${JSON.stringify(`${target.what} cannot set ${target.path}: ${why}`)});`;
}

/** The segment and the repetition of a path that must be there, or must be the only ones. */
function hl7Guards(target: WriteTarget): readonly string[] {
  const { path, message } = target;
  const { segment, segmentIndex, field, fieldRepetition = 1, component } = parsePath(path, false);
  const given = numbered(path);
  const count = `${message}.getSegmentCount(${JSON.stringify(segment)})`;
  const ofSegment = given.segment
    ? failWhen(`${count} < ${String(segmentIndex)}`, target, `the message has no ${segment}[${String(segmentIndex)}]`)
    : failWhen(`${count} > 1`, target, `the message has more than one ${segment}, and the path does not say which`);
  const at = `${segment}${given.segment ? `[${String(segmentIndex)}]` : ''}.${String(field)}`;
  const repetitions = `${message}.getRepetitionCount(${JSON.stringify(at)})`;
  if (!given.repetition) {
    return component === undefined ? [ofSegment] : [ofSegment, failWhen(`${repetitions} > 1`, target, `${at} repeats, and the path does not say which repetition`)];
  }
  // The end of a path may name the next repetition, which adds it.
  const needed = component === undefined ? fieldRepetition - 1 : fieldRepetition;
  return fieldRepetition === 1 ? [ofSegment] : [ofSegment, failWhen(`${repetitions} < ${String(needed)}`, target, `${at} has no repetition ${String(needed)}`)];
}

function hl7Write(target: WriteTarget): string {
  return [...hl7Guards(target), `${target.message}.set(${JSON.stringify(target.path)}, String(value));`].join('\n  ');
}

function x12Write(target: WriteTarget): string {
  const segment = /^[^.[]+/.exec(target.path)?.[0] ?? '';
  const guard = target.path.startsWith(`${segment}[`) ? []
    : [failWhen(`${target.message}.getSegmentCount(${JSON.stringify(segment)}) > 1`, target, `the message has more than one ${segment}, and the path does not say which`)];
  return [...guard, `${target.message}.set(${JSON.stringify(target.path)}, String(value));`].join('\n  ');
}

/** JavaScript of what is in the message at those names, or undefined. Only its own: every object has a `constructor`. */
export function valueAt(message: string, names: readonly string[]): string {
  return `${JSON.stringify(names)}.reduce((at, key) => (at !== undefined && at !== null && Object.hasOwn(at, key) ? at[key] : undefined), ${message})`;
}

/** `asText`: rows hold text only. */
function objectWrite(target: WriteTarget, asText: boolean): string {
  const keys = target.path.split('.');
  const parents = keys.slice(0, -1);
  const isNumber = /^(?:0|[1-9]\d*)$/.test(keys.at(-1) ?? '');
  return [
    `const parent = ${valueAt(target.message, parents)};`,
    failWhen("typeof parent !== 'object' || parent === null", target, `the message has no ${parents.length === 0 ? 'fields' : parents.join('.')}`),
    // JSON has no names on a list, so the value would be gone from what is sent.
    ...(isNumber ? [] : [failWhen('Array.isArray(parent)', target, 'what holds it is a list, and the path has no number for it')]),
    `parent[${JSON.stringify(keys.at(-1))}] = ${asText ? 'String(value)' : 'value'};`,
  ].join('\n  ');
}

export interface XmlLevel {
  /** `*` at the start is the root. */
  readonly name: string;
  /** Null, or JavaScript of which of the elements of that name it is, from 0. */
  readonly index: string | null;
  /** Whether the element after the last one is made, as an Iterator of Mirth does. */
  readonly adds?: boolean;
}

const XML_NAME = /^[\p{L}_][\p{L}\p{N}_-]*(?::[\p{L}_][\p{L}\p{N}_-]*)?$/u;

/** An attribute only ends a path, and only the root may be `*`. */
function isXmlPath(levels: readonly XmlLevel[]): boolean {
  return levels.every(({ name, index }, depth) => {
    if (name === '*') return depth === 0;
    if (name.startsWith('@_')) return depth > 0 && depth === levels.length - 1 && index === null && XML_NAME.test(name.slice(2));
    return XML_NAME.test(name) && name !== '__proto__';
  });
}

function xmlLevels(path: string): readonly XmlLevel[] | null {
  const levels: XmlLevel[] = [];
  for (const key of path.split('.')) {
    const last = levels.at(-1);
    if (!/^\d+$/.test(key)) levels.push({ name: key, index: null });
    else if (last === undefined || last.index !== null) return null;
    else levels[levels.length - 1] = { name: last.name, index: String(Number(key)) };
  }
  return levels;
}

function levelSource({ name, index, adds = false }: XmlLevel): string {
  return `{ name: ${JSON.stringify(name)}, index: ${String(index)}, adds: ${String(adds)} }`;
}

/** Elements above the field are made when they are not there. One with text only keeps its text beside the field. Null for what is no XML path. */
export function xmlAssignment(levels: readonly XmlLevel[], target: Pick<WriteTarget, 'message' | 'what' | 'path'>): string | null {
  if (!isXmlPath(levels)) return null;
  return [
    `const levels = [${levels.map(levelSource).join(', ')}];`,
    `let at = ${target.message};`,
    'for (const [depth, { name, index, adds }] of levels.entries()) {',
    "  const key = name === '*' ? Object.keys(at).find((other) => !/^[?@#]/.test(other)) : name;",
    '  const found = Object.hasOwn(at, key) ? at[key] : undefined;',
    '  const list = Array.isArray(found) ? found : found === undefined ? [] : [found];',
    '  const last = depth === levels.length - 1;',
    `  ${failWhen('depth === 0 && list.length === 0', target, `the message has no root ${levels[0]?.name === '*' ? 'element' : levels[0]?.name ?? ''}`)}`,
    `  ${failWhen('index === null && !last && list.length > 1', target, 'an element above it repeats, and the path does not say which')}`,
    `  ${failWhen('index !== null && index >= list.length + Number(adds)', target, 'the message has no element with that number')}`,
    "  const old = list[index ?? 0] ?? '';",
    // With a number, Mirth changes what is in the element and leaves its attributes; without one it makes a new element.
    "  const attributes = index === null || typeof old !== 'object' ? [] : Object.entries(old).filter(([other]) => other.startsWith('@_'));",
    "  const text = attributes.length === 0 ? String(value) : { ...Object.fromEntries(attributes), '#text': String(value) };",
    "  const now = last ? text : typeof old === 'object' ? old : old === '' ? {} : { '#text': old };",
    '  if (index !== null && Array.isArray(found)) found[index] = now;',
    '  else at[key] = index === null || index === 0 ? now : [...list, now];',
    '  at = now;',
    '}',
  ].join('\n  ');
}

function xmlWrite(target: WriteTarget): Result<string> {
  const levels = xmlLevels(target.path);
  const assignment = levels === null ? null : xmlAssignment(levels, target);
  return assignment === null ? refused(`its target field "${target.path}" is not an XML path such as order.id or *.id`) : script(assignment);
}

/** JavaScript that uses `value`, or why the field cannot be set. */
export function fieldWrite(target: WriteTarget): Result<string> {
  const problem = pathProblem({ path: target.path, of: 'target' }, target.dataType);
  if (problem !== null) return refused(problem);
  switch (target.dataType) {
    case 'HL7V2': return script(hl7Write(target));
    case 'X12': return script(x12Write(target));
    case 'JSON': return script(objectWrite(target, false));
    case 'DELIMITED': return script(objectWrite(target, true));
    case 'XML': return xmlWrite(target);
    default: return refused(`a ${target.dataType} message is text and has no fields; use a script step`);
  }
}
