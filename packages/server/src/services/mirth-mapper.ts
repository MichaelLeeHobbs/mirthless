// Mirth's Mapper steps (#800): fields for a Mapper step where they say the same, else the script they mean.

import { MAPPER_TARGET_MAP, type ChannelExportEntry, type MapperTargetMap, type TextReplacement } from '@galvanigraph/core-models';
import { isPlainObject } from '@galvanigraph/core-util';
import { mappedValueScript, putInMap } from '@galvanigraph/engine';
import { convertExpression, type ConvertedExpression, type MessageView, type MessageViews } from './mirth-expression.js';
import { convertReplacement } from './mirth-regex.js';
import { getNestedRecord, getString, stringEntries, stringList, toRecordList } from './mirth-xml.js';

type TransformerStep = ChannelExportEntry['transformers'][number]['steps'][number];
type StepFields = Pick<TransformerStep, 'type' | 'script' | 'sourceField' | 'targetField' | 'targetMap' | 'defaultValue' | 'replacements'>;

export interface StepReading {
  /** What GalvaniGraph parses the channel's messages as. */
  readonly dataType: string;
  /** A Database Reader's rows, which are JSON here and XML in Mirth. */
  readonly rows: boolean;
  readonly of: 'source' | 'destination' | 'response';
}

/** The root element's name in a transformer's inbound template, which Mirth's editor fills with a sample. */
function rootElement(transformer: Record<string, unknown>): string | null {
  const node = transformer['inboundTemplate'];
  const encoded = getString(node, '#text');
  const text = encoded !== null && getString(node, '@_encoding') === 'base64' ? Buffer.from(encoded, 'base64').toString('utf8') : getString(transformer, 'inboundTemplate');
  const prolog = /^\s*(?:<\?[^>]*>\s*|<!--(?:[^-]|-(?!-))*-->\s*)*/;
  return /^<([\w.-]+)(?=[\s/>])/.exec((text ?? '').replace(prolog, ''))?.[1] ?? null;
}

function messageView(transformer: Record<string, unknown>, mirthType: string, reading: StepReading): MessageView {
  if (reading.rows && mirthType === 'XML' && reading.of !== 'response') return { kind: 'row' };
  if (mirthType !== reading.dataType) return { kind: 'unreadable', why: `reads a message that is ${mirthType} in Mirth and ${reading.dataType} here` };
  switch (mirthType) {
    case 'HL7V2': return { kind: 'hl7' };
    case 'JSON': return { kind: 'object' };
    case 'RAW': return { kind: 'text' };
    case 'DELIMITED':
      // Only the source transformer's settings name the columns here.
      return reading.of === 'source' ? { kind: 'rows' } : { kind: 'unreadable', why: 'reads a Delimited message, whose columns only the source transformer names here' };
    case 'XML': {
      const root = rootElement(transformer);
      return root === null ? { kind: 'unreadable', why: 'reads an XML message, and no inbound template says what its root element is' } : { kind: 'xml', root };
    }
    default: return { kind: 'unreadable', why: `reads a field of a ${mirthType} message, whose fields have other names here` };
  }
}

export function messageViews(transformer: Record<string, unknown>, mirthType: string, reading: StepReading): MessageViews {
  return {
    msg: messageView(transformer, mirthType, reading),
    tmp: { kind: 'unreadable', why: 'reads tmp, the outbound template, which GalvaniGraph does not fill' },
  };
}

interface MapperSettings {
  readonly variable: string;
  readonly mapping: string;
  readonly defaultValue: string;
  readonly replacements: ReadonlyArray<readonly [string, string]>;
  readonly map: string;
}

/** `isGlobal` of a step of Mirth before 3.5, whose name is older than the other maps. */
const OLD_MAP_NAMES: Readonly<Record<string, MapperTargetMap>> = {
  connector: 'CONNECTOR', channel: 'CHANNEL', globalChannel: 'GLOBAL_CHANNEL', global: 'GLOBAL', response: 'RESPONSE',
};

/** A Mirth list of `Pair`s, whose elements are named by the pair's class. */
export function pairList(node: unknown): ReadonlyArray<readonly [string, string]> {
  if (!isPlainObject(node)) return [];
  return Object.values(node).flatMap(toRecordList)
    .map((pair) => [getString(pair, 'left') ?? '', getString(pair, 'right') ?? ''] as const);
}

/** Before 3.5 a step keeps its settings in a map, and its replacements there as arrays of two. */
function oldSettings(data: Record<string, unknown>): MapperSettings {
  const values = new Map(stringEntries(data));
  const list = toRecordList(data['entry']).find((entry) => stringList(entry)[0] === 'RegularExpressions')?.['list'];
  const pairs = isPlainObject(list) ? toRecordList(list['string-array']).map(stringList) : [];
  const map = values.get('isGlobal') ?? 'channel';
  return {
    variable: values.get('Variable') ?? '',
    mapping: values.get('Mapping') ?? '',
    defaultValue: values.get('DefaultValue') ?? '',
    replacements: pairs.map(([from, to]) => [from ?? '', to ?? ''] as const),
    map: Object.hasOwn(OLD_MAP_NAMES, map) ? OLD_MAP_NAMES[map]! : map,
  };
}

function settings(node: Record<string, unknown>): MapperSettings {
  const data = getNestedRecord(node, 'data');
  if (data) return oldSettings(data);
  return {
    variable: getString(node, 'variable') ?? '',
    mapping: getString(node, 'mapping') ?? '',
    defaultValue: getString(node, 'defaultValue') ?? '',
    replacements: pairList(node['replacements']),
    map: getString(node, 'scope') || MAPPER_TARGET_MAP.CHANNEL,
  };
}

/** Both sides are JavaScript in Mirth, and only quoted text says for certain what they are. */
function replacementsOf(pairs: MapperSettings['replacements'], views: MessageViews): readonly TextReplacement[] | string {
  const result: TextReplacement[] = [];
  for (const [from, to] of pairs) {
    const [pattern, text] = [convertExpression(from, views), convertExpression(to, views)];
    if (pattern.kind !== 'text' || text.kind !== 'text') return `it replaces ${from} with ${to}, which are not both quoted text`;
    const replacement = convertReplacement(pattern.text, text.text);
    if (typeof replacement === 'string') return `it ${replacement}`;
    result.push(replacement);
  }
  return result;
}

function isMap(name: string): name is MapperTargetMap {
  return Object.hasOwn(MAPPER_TARGET_MAP, name);
}

/** What `value` is in a script, or why a script cannot have it. */
function inScript(what: string, value: Exclude<ConvertedExpression, { kind: 'refused' }>): { readonly script: string } | string {
  if (value.kind === 'text') return { script: JSON.stringify(value.text) };
  return value.script === null ? `its ${what} reads an XML field, which only a Mapper step with a fixed default value can` : { script: value.script };
}

/** Null when the two are nothing a Mapper step's fields can say. */
function stepFields(mapping: ConvertedExpression, fallback: ConvertedExpression): Pick<StepFields, 'sourceField' | 'defaultValue'> | null {
  if (fallback.kind !== 'text') return null;
  const defaultValue = fallback.text === '' ? null : fallback.text;
  if (mapping.kind === 'field') return { sourceField: mapping.path, defaultValue };
  if (mapping.kind !== 'text') return null;
  const text = mapping.text === '' ? defaultValue : mapping.text;
  return text === null ? null : { sourceField: null, defaultValue: text };
}

/** The step as GalvaniGraph runs it, or why it cannot. `asScript` is for a response transformer, which has no steps. */
export function convertMapper(node: Record<string, unknown>, views: MessageViews, asScript: boolean): StepFields | string {
  const { variable, map, ...expressions } = settings(node);
  // Mirth puts the name in its script as it is, so with one of these it is another name or does not compile.
  if (variable === '' || /['"\\\r\n]/.test(variable)) return variable === '' ? 'it names no variable' : `its variable ${JSON.stringify(variable)} is no plain name`;
  if (!isMap(map)) return `it puts its value in ${map}, which is no map here`;
  const [mapping, fallback] = [convertExpression(expressions.mapping, views), convertExpression(expressions.defaultValue, views)];
  if (mapping.kind === 'refused') return `its mapping ${mapping.why}`;
  if (fallback.kind === 'refused') return `its default value ${fallback.why}`;
  const replacements = replacementsOf(expressions.replacements, views);
  if (typeof replacements === 'string') return replacements;
  const none = { sourceField: null, targetField: null, targetMap: null, defaultValue: null, replacements: null, script: null };
  const fields = asScript ? null : stepFields(mapping, fallback);
  if (fields) return { ...none, type: 'MAPPER', targetField: variable, targetMap: map, ...fields, replacements: replacements.length === 0 ? null : [...replacements] };
  const [value, otherwise] = [inScript('mapping', mapping), inScript('default value', fallback)];
  if (typeof value === 'string') return value;
  if (typeof otherwise === 'string') return otherwise;
  const failsEmpty = mapping.kind === 'script' && mapping.canThrow;
  const mapped = { expression: value.script, failsEmpty, trims: false, fallback: otherwise.script, replacements };
  return { ...none, type: 'JAVASCRIPT', script: mappedValueScript(mapped, putInMap(map, variable)) };
}
