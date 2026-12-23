// Transformer steps made of fields: the JavaScript each one runs as.

import { parsePath, type Result } from '@galvanigraph/core-util';
import { fieldWrite } from './field-writes.js';
import { MAPPER_TARGET_MAP, regexError, type MapperTargetMap, type TextReplacement } from '@galvanigraph/core-models';

export interface FieldStep {
  readonly sourceField?: string | null | undefined;
  readonly targetField?: string | null | undefined;
  readonly targetMap?: string | null | undefined;
  readonly defaultValue?: string | null | undefined;
  readonly replacements?: ReadonlyArray<TextReplacement> | null | undefined;
}

export interface MappedValue {
  /** JavaScript of the value. */
  readonly expression: string;
  /** Whether an expression that throws counts as empty, as in Mirth, and does not fail the message. */
  readonly failsEmpty: boolean;
  /** Whether the spaces around a text are left out before it counts as empty. */
  readonly trims: boolean;
  /** JavaScript of what an empty value becomes. */
  readonly fallback: string;
  readonly replacements: ReadonlyArray<TextReplacement>;
}

const MAP_SETTER: Readonly<Record<MapperTargetMap, string>> = {
  CHANNEL: '$c', CONNECTOR: '$co', GLOBAL_CHANNEL: '$gc', GLOBAL: '$g', RESPONSE: '$r',
};

function isTargetMap(name: string): name is MapperTargetMap {
  return Object.hasOwn(MAPPER_TARGET_MAP, name);
}

/** The `store` of {@link mappedValueScript} that puts the value in a map. */
export function putInMap(map: MapperTargetMap, variable: string): string {
  return `${MAP_SETTER[map]}(${JSON.stringify(variable)}, value);`;
}

/**
 * Mirth's `validate` around one value: an empty one takes the fallback, then the replacements
 * change it if it is text. `store` is JavaScript that uses `value`. In a block, because the steps
 * of a transformer share one scope.
 */
export function mappedValueScript(value: MappedValue, store: string): string {
  const read = value.failsEmpty
    ? ['  let value;', '  try {', `    value = ${value.expression};`, '  } catch {', "    value = '';", '  }']
    : [`  let value = ${value.expression};`];
  const replace = value.replacements.map(({ pattern, replacement }) =>
    `  if (typeof value === 'string') value = value.replace(new RegExp(${JSON.stringify(pattern)}, 'g'), ${JSON.stringify(replacement)});`);
  return [
    '{',
    ...read,
    ...(value.trims ? ["  if (typeof value === 'string') value = value.trim();"] : []),
    `  if (value === undefined || value === null || String(value) === '') value = ${value.fallback};`,
    ...replace,
    `  ${store}`,
    '}',
  ].join('\n');
}

function refused(message: string): Result<never> {
  return { ok: false, value: null, error: new Error(message) } as Result<never>;
}

function script(value: string): Result<string> {
  return { ok: true, value, error: null };
}

function hl7PathError(path: string): string | null {
  try {
    const parsed = parsePath(path);
    return parsed.field === undefined ? `"${path}" names a whole segment, not a field` : null;
  } catch {
    return `"${path}" is not an HL7 path such as PID.5.1`;
  }
}

/** A name, or the number of one of the elements before it: `from` is JavaScript, such as `1` or a loop's `i`. */
export type XmlKey = string | { readonly from: string };

/** JavaScript of the list of elements that the keys name. `*` at the start is the root, whatever its name. */
export function xmlElements(message: string, keys: readonly XmlKey[]): string {
  const lists = keys.map((key, at) => {
    if (typeof key !== 'string') return `.slice(${key.from}, ${key.from} + 1)`;
    if (at === 0 && key === '*') return ".flatMap((e) => Object.keys(e).filter((name) => !/^[?@#]/.test(name)).map((name) => e[name]))";
    const name = JSON.stringify(key);
    return `.flatMap((e) => (typeof e === 'object' && Object.hasOwn(e, ${name}) ? e[${name}] : []))`;
  });
  return `[${message}]${lists.join('')}`;
}

/** JavaScript of the first text that is not blank among those elements, or undefined. `path` names them in an error. */
export function xmlText(message: string, keys: readonly XmlKey[], path: string): string {
  const isAttribute = keys.some((key) => typeof key === 'string' && key.startsWith('@_'));
  return `${xmlElements(message, keys)}.reduce((found, e) => {
    if (found !== undefined) return found;
    if (typeof e === 'object' && Object.keys(e).some((name) => name !== '#text' && !name.startsWith('@_'))) throw new Error(${JSON.stringify(`the element at ${path} has elements in it and no text of its own`)});
    const text = String(typeof e === 'object' ? e['#text'] ?? '' : e);
    return ${isAttribute ? 'text' : 'text.trim()'} === '' ? undefined : text;
  }, undefined)`;
}

function xmlKeys(path: string): readonly XmlKey[] {
  return path.split('.').map((key) => (/^\d+$/.test(key) ? { from: key } : key));
}

/** JavaScript that reads a field of `msg`, or why none can. */
function fieldRead(path: string, dataType: string): Result<string> {
  switch (dataType) {
    case 'HL7V2': {
      const error = hl7PathError(path);
      return error === null ? script(`msg.find(${JSON.stringify(path)})`) : refused(`its source field ${error}`);
    }
    case 'X12':
      return script(`msg.get(${JSON.stringify(path)})`);
    case 'JSON':
    case 'DELIMITED':
      return script(`${JSON.stringify(path.split('.'))}.reduce((at, key) => at?.[key], msg)`);
    case 'XML':
      return script(xmlText('msg', xmlKeys(path), path));
    default:
      return refused(`a ${dataType} message is text and has no fields; use a script step`);
  }
}

/** Mirth reads every message but JSON as XML and leaves out the spaces around the text of an element, not of an attribute. */
function trimsField(path: string, dataType: string): boolean {
  return dataType !== 'JSON' && !path.slice(path.lastIndexOf('.') + 1).startsWith('@_');
}

/** What an earlier step made text of has no fields, and reading one would find nothing and pass for an empty field. */
function textGuard(message: BuiltMessage, what: string, does: 'read' | 'set'): string {
  if (message.dataType === 'HL7V2' || message.dataType === 'X12') return '';
  return `if (typeof ${message.name} === 'string') throw new Error(${JSON.stringify(`${what} cannot ${does} a field: the message is text`)});\n`;
}

/** The message a transformer sends: `tmp` with an outbound template, else `msg`. */
export interface BuiltMessage {
  readonly name: 'msg' | 'tmp';
  readonly dataType: string;
}

interface StepFields {
  readonly source: string;
  /** The variable of a Mapper step, or the field of a Message Builder step. */
  readonly target: string;
  readonly fallback: string;
  readonly replacements: ReadonlyArray<TextReplacement>;
}

function stepFields(step: FieldStep): StepFields {
  return {
    source: step.sourceField?.trim() ?? '',
    target: step.targetField?.trim() ?? '',
    fallback: step.defaultValue ?? '',
    replacements: step.replacements ?? [],
  };
}

function stepProblem({ source, target, fallback, replacements }: StepFields, sets: string): string | null {
  if (target === '') return `has no ${sets} to set`;
  if (source === '' && fallback === '') return 'has neither a source field nor a default value';
  const bad = replacements.find(({ pattern }) => regexError(pattern) !== null);
  return bad === undefined ? null : `has an invalid regular expression "${bad.pattern}"`;
}

/** A block that reads the source field of `msg` and gives it to `store`. */
function stepScript({ source, fallback, replacements }: StepFields, dataType: string, what: string, store: string): Result<string> {
  const read = source === '' ? script("''") : fieldRead(source, dataType);
  if (!read.ok) return refused(`${what} cannot run: ${read.error.message}`);
  const value = { expression: read.value, failsEmpty: false, trims: trimsField(source, dataType), fallback: JSON.stringify(fallback), replacements };
  return script((source === '' ? '' : textGuard({ name: 'msg', dataType }, what, 'read')) + mappedValueScript(value, store));
}

export function mapperScript(step: FieldStep, dataType: string, position: number): Result<string> {
  const what = `Transformer step ${String(position)} (Mapper)`;
  const fields = stepFields(step);
  const map = step.targetMap ?? MAPPER_TARGET_MAP.CHANNEL;
  const problem = stepProblem(fields, 'variable');
  if (problem !== null) return refused(`${what} ${problem}`);
  if (!isTargetMap(map)) return refused(`${what} puts its value in an unknown map "${map}"`);
  return stepScript(fields, dataType, what, putInMap(map, fields.target));
}

/** Sets a field of the message the transformer sends to one of the message it got. */
export function messageBuilderScript(step: FieldStep, dataType: string, builds: BuiltMessage, position: number): Result<string> {
  const what = `Transformer step ${String(position)} (Message Builder)`;
  const fields = stepFields(step);
  const problem = stepProblem(fields, 'field');
  if (problem !== null) return refused(`${what} ${problem}`);
  const write = fieldWrite({ path: fields.target, message: builds.name, dataType: builds.dataType, what });
  if (!write.ok) return refused(`${what} cannot run: ${write.error.message}`);
  const body = stepScript(fields, dataType, what, write.value);
  return body.ok ? script(textGuard(builds, what, 'set') + body.value) : body;
}
