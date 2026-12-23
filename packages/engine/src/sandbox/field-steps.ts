// Transformer steps made of fields: the JavaScript each one runs as.

import { parsePath, type Result } from '@galvanigraph/core-util';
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

/**
 * JavaScript that reads a dotted path. Of an XML element that repeats, with no number after its
 * name, it is the first, and the value of an element is its text.
 */
function objectRead(path: string, dataType: string): string {
  const keys = JSON.stringify(path.split('.'));
  if (dataType !== 'XML') return `${keys}.reduce((at, key) => at?.[key], msg)`;
  const step = '(at, key) => (Array.isArray(at) && !/^\\d+$/.test(key) ? at[0] : at)?.[key]';
  return `[${keys}.reduce(${step}, msg)].flat().slice(0, 1).map((at) => (at !== null && typeof at === 'object' ? at['#text'] : at))[0]`;
}

/** JavaScript that reads a field of `msg`, or why none can. */
function fieldRead(path: string, dataType: string): Result<string> {
  switch (dataType) {
    case 'HL7V2': {
      const error = hl7PathError(path);
      return error === null ? script(`msg.get(${JSON.stringify(path)})`) : refused(`its source field ${error}`);
    }
    case 'X12':
      return script(`msg.get(${JSON.stringify(path)})`);
    case 'JSON':
    case 'DELIMITED':
    case 'XML':
      return script(objectRead(path, dataType));
    default:
      return refused(`a ${dataType} message is text and has no fields; use a script step`);
  }
}

/** Mirth reads every message but JSON as XML and leaves out the spaces around the text of an element, not of an attribute. */
function trimsField(path: string, dataType: string): boolean {
  return dataType !== 'JSON' && !path.slice(path.lastIndexOf('.') + 1).startsWith('@_');
}

/** What an earlier step made text of has no fields, and reading one would find nothing and pass for an empty field. */
function textGuard(dataType: string, what: string): string {
  if (dataType === 'HL7V2' || dataType === 'X12') return '';
  return `if (typeof msg === 'string') throw new Error(${JSON.stringify(`${what} cannot read a field: the message is text`)});\n`;
}

export function mapperScript(step: FieldStep, dataType: string, position: number): Result<string> {
  const what = `Transformer step ${String(position)} (Mapper)`;
  const source = step.sourceField?.trim() ?? '';
  const variable = step.targetField?.trim() ?? '';
  const fallback = step.defaultValue ?? '';
  const map = step.targetMap ?? MAPPER_TARGET_MAP.CHANNEL;
  const replacements = step.replacements ?? [];
  if (variable === '') return refused(`${what} has no variable to set`);
  if (!isTargetMap(map)) return refused(`${what} puts its value in an unknown map "${map}"`);
  if (source === '' && fallback === '') return refused(`${what} has neither a source field nor a default value`);
  const bad = replacements.find(({ pattern }) => regexError(pattern) !== null);
  if (bad !== undefined) return refused(`${what} has an invalid regular expression "${bad.pattern}"`);
  const read = source === '' ? script("''") : fieldRead(source, dataType);
  if (!read.ok) return refused(`${what} cannot run: ${read.error.message}`);
  const value = { expression: read.value, failsEmpty: false, trims: trimsField(source, dataType), fallback: JSON.stringify(fallback), replacements };
  return script((source === '' ? '' : textGuard(dataType, what)) + mappedValueScript(value, putInMap(map, variable)));
}
