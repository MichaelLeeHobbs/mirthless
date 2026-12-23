// The JavaScript that puts `value` in a field of the message a transformer sends.
// A field that repeats, or whose place is not there, throws where Mirth throws: a write to the first one would send a wrong message and say nothing.

import { numbered, parsePath, type Result } from '@galvanigraph/core-util';

export interface WriteTarget {
  readonly path: string;
  /** The variable that holds the message: `tmp` with an outbound template, else `msg`. */
  readonly message: 'msg' | 'tmp';
  readonly dataType: string;
  /** Starts each error. */
  readonly what: string;
}

function refused(message: string): Result<never> {
  return { ok: false, value: null, error: new Error(message) } as Result<never>;
}

function script(value: string): Result<string> {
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
  const has = (repetition: number): string => `${message}.getRaw(${JSON.stringify(`${at}[${String(repetition)}]`)})`;
  if (!given.repetition) {
    return component === undefined ? [ofSegment] : [ofSegment, failWhen(`${has(2)} !== undefined`, target, `${at} repeats, and the path does not say which repetition`)];
  }
  // The end of a path may name the next repetition, which adds it.
  const needed = component === undefined ? fieldRepetition - 1 : fieldRepetition;
  return fieldRepetition === 1 ? [ofSegment] : [ofSegment, failWhen(`${has(needed)} === undefined`, target, `${at} has no repetition ${String(needed)}`)];
}

function hl7Write(target: WriteTarget): Result<string> {
  try {
    if (parsePath(target.path).field === undefined) return refused(`its target field "${target.path}" names a whole segment, not a field`);
  } catch {
    return refused(`its target field "${target.path}" is not an HL7 path such as PID.5.1`);
  }
  return script([...hl7Guards(target), `${target.message}.set(${JSON.stringify(target.path)}, String(value));`].join('\n  '));
}

function x12Write(target: WriteTarget): Result<string> {
  const segment = /^[^.[]+/.exec(target.path)?.[0] ?? '';
  const guard = target.path.startsWith(`${segment}[`) ? []
    : [failWhen(`${target.message}.getSegmentCount(${JSON.stringify(segment)}) > 1`, target, `the message has more than one ${segment}, and the path does not say which`)];
  return script([...guard, `${target.message}.set(${JSON.stringify(target.path)}, String(value));`].join('\n  '));
}

/** `asText`: rows hold text only. */
function objectWrite(target: WriteTarget, asText: boolean): Result<string> {
  const keys = target.path.split('.');
  const parents = keys.slice(0, -1);
  return script([
    `const parent = ${JSON.stringify(parents)}.reduce((at, key) => at?.[key], ${target.message});`,
    failWhen("typeof parent !== 'object' || parent === null", target, `the message has no ${parents.length === 0 ? 'fields' : parents.join('.')}`),
    `parent[${JSON.stringify(keys.at(-1))}] = ${asText ? 'String(value)' : 'value'};`,
  ].join('\n  '));
}

export interface XmlLevel {
  /** `*` at the start is the root. */
  readonly name: string;
  /** Null, or JavaScript of which of the elements of that name it is, from 0. */
  readonly index: string | null;
  /** Whether the element after the last one is made, as an Iterator of Mirth does. */
  readonly adds?: boolean;
}

function xmlLevels(path: string): readonly XmlLevel[] | null {
  const levels: XmlLevel[] = [];
  for (const key of path.split('.')) {
    const last = levels.at(-1);
    if (key === '' || (key === '*' && last !== undefined)) return null;
    if (!/^\d+$/.test(key)) levels.push({ name: key, index: null });
    else if (last === undefined || last.index !== null) return null;
    else levels[levels.length - 1] = { name: last.name, index: String(Number(key)) };
  }
  return levels;
}

function levelSource({ name, index, adds = false }: XmlLevel): string {
  return `{ name: ${JSON.stringify(name)}, index: ${String(index)}, adds: ${String(adds)} }`;
}

/** Elements above the field are made when they are not there. One with text only keeps its text beside the field. */
export function xmlAssignment(levels: readonly XmlLevel[], target: Pick<WriteTarget, 'message' | 'what' | 'path'>): string {
  return [
    `const levels = [${levels.map(levelSource).join(', ')}];`,
    `let at = ${target.message};`,
    'for (const [depth, { name, index, adds }] of levels.entries()) {',
    "  const key = name === '*' ? Object.keys(at).find((other) => !/^[?@#]/.test(other)) : name;",
    '  const found = Object.hasOwn(at, key) ? at[key] : undefined;',
    '  const list = Array.isArray(found) ? found : found === undefined ? [] : [found];',
    '  const last = depth === levels.length - 1;',
    `  ${failWhen('index === null && !last && list.length > 1', target, 'an element above it repeats, and the path does not say which')}`,
    `  ${failWhen('index !== null && index >= list.length + Number(adds)', target, 'the message has no element with that number')}`,
    "  const old = list[index ?? 0] ?? '';",
    "  const now = last ? String(value) : typeof old === 'object' ? old : old === '' ? {} : { '#text': old };",
    '  if (index !== null && Array.isArray(found)) found[index] = now;',
    '  else at[key] = index === null || index === 0 ? now : [...list, now];',
    '  at = now;',
    '}',
  ].join('\n  ');
}

function xmlWrite(target: WriteTarget): Result<string> {
  const levels = xmlLevels(target.path);
  return levels === null ? refused(`its target field "${target.path}" is not an XML path such as order.id or *.id`) : script(xmlAssignment(levels, target));
}

/** JavaScript that uses `value`, or why the field cannot be set. */
export function fieldWrite(target: WriteTarget): Result<string> {
  switch (target.dataType) {
    case 'HL7V2': return hl7Write(target);
    case 'X12': return x12Write(target);
    case 'JSON': return objectWrite(target, false);
    case 'DELIMITED': return objectWrite(target, true);
    case 'XML': return xmlWrite(target);
    default: return refused(`a ${target.dataType} message is text and has no fields; use a script step`);
  }
}
