// Mirth's Mapper steps (#800): fields for a Mapper step where they say the same, else the script they mean.

import { MAPPER_TARGET_MAP, type ChannelExportEntry, type MapperTargetMap, type TextReplacement } from '@galvanigraph/core-models';
import { isPlainObject } from '@galvanigraph/core-util';
import { mappedValueScript, putInMap } from '@galvanigraph/engine';
import { convertExpression, type ConvertedExpression, type MessageViews } from './mirth-expression.js';
import type { MessageView } from './mirth-fields.js';
import { dataTypes, templateText } from './mirth-outbound.js';
import { convertReplacement } from './mirth-regex.js';
import { getBoolean, getNestedRecord, getString, stringEntries, stringList, toRecordList } from './mirth-xml.js';

type TransformerStep = ChannelExportEntry['transformers'][number]['steps'][number];
type StepFields = Pick<TransformerStep, 'type' | 'script' | 'sourceField' | 'targetField' | 'targetMap' | 'defaultValue' | 'replacements'>;

export interface StepReading {
  /** What GalvaniGraph parses the channel's messages as. */
  readonly dataType: string;
  /** A Database Reader's rows, which are JSON here and XML in Mirth. */
  readonly rows: boolean;
  readonly of: 'source' | 'destination' | 'response';
}

type Side = 'inbound' | 'outbound';

/** What Mirth's settings make of an HL7 message that these reads of a field do not find here. */
function hl7View(transformer: Record<string, unknown>, side: Side): MessageView {
  const settings = getNestedRecord(getNestedRecord(transformer, `${side}Properties`) ?? {}, 'serializationProperties') ?? {};
  if (getBoolean(settings, 'useStrictParser', false)) return { kind: 'unreadable', why: 'reads an HL7 message that Mirth\'s strict parser gives other names' };
  if (!getBoolean(settings, 'handleRepetitions', true)) return { kind: 'unreadable', why: 'reads an HL7 message whose repetitions Mirth leaves in one value' };
  return { kind: 'hl7' };
}

function messageView(transformer: Record<string, unknown>, mirthType: string, reading: StepReading): MessageView {
  if (reading.rows && mirthType === 'XML' && reading.of !== 'response') return { kind: 'row' };
  return mirthType === reading.dataType ? viewOfType(transformer, 'inbound', mirthType, reading.of === 'source')
    : { kind: 'unreadable', why: `reads a message that is ${mirthType} in Mirth and ${reading.dataType} here` };
}

/** `namesColumns`: whether the columns of a Delimited message have the names here that this transformer gives them. */
function viewOfType(transformer: Record<string, unknown>, side: Side, mirthType: string, namesColumns: boolean): MessageView {
  switch (mirthType) {
    case 'HL7V2': return hl7View(transformer, side);
    case 'JSON': return { kind: 'object' };
    case 'RAW': return { kind: 'text' };
    case 'XML': return { kind: 'xml' };
    case 'DELIMITED':
      // Only the source transformer's settings name the columns here.
      return namesColumns ? { kind: 'rows' } : { kind: 'unreadable', why: 'reads a Delimited message, whose columns only the source transformer names here' };
    default: return { kind: 'unreadable', why: `reads a field of a ${mirthType} message, whose fields have other names here` };
  }
}

export function messageViews(transformer: Record<string, unknown>, reading: StepReading): MessageViews {
  const [inbound, outbound] = dataTypes(transformer);
  return {
    msg: messageView(transformer, inbound, reading),
    tmp: templateText(transformer, 'outboundTemplate') === null
      ? { kind: 'unreadable', why: 'reads tmp, which is empty in Mirth without an outbound template' }
      : viewOfType(transformer, 'outbound', outbound, reading.of !== 'response'),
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

/** Mirth's own settings of the step, for the comment that keeps those of one that cannot run here. */
export function mapperSettingsText(node: Record<string, unknown>): string {
  const { variable, map, mapping, defaultValue, replacements } = settings(node);
  return [
    `Variable: ${variable}`, `Map: ${map}`, `Mapping: ${mapping}`, `Default value: ${defaultValue}`,
    ...replacements.map(([from, to]) => `Replace: ${from} with ${to}`),
  ].join('\n');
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

type Readable = Exclude<ConvertedExpression, { kind: 'refused' }>;

interface ConvertedMapper {
  readonly mapping: Readable;
  readonly fallback: Readable;
  readonly replacements: readonly TextReplacement[];
}

function convertExpressions({ mapping, defaultValue, replacements }: MapperSettings, views: MessageViews): ConvertedMapper | string {
  const value = convertExpression(mapping, views);
  if (value.kind === 'refused') return `its mapping ${value.why}`;
  const fallback = convertExpression(defaultValue, views);
  if (fallback.kind === 'refused') return `its default value ${fallback.why}`;
  const replaced = replacementsOf(replacements, views);
  return typeof replaced === 'string' ? replaced : { mapping: value, fallback, replacements: replaced };
}

/** Null when the settings are nothing a Mapper step's fields can say. */
function stepFields({ mapping, fallback, replacements }: ConvertedMapper): Pick<StepFields, 'sourceField' | 'defaultValue' | 'replacements'> | null {
  if (fallback.kind !== 'text') return null;
  const defaultValue = fallback.text === '' ? null : fallback.text;
  const rest = { replacements: replacements.length === 0 ? null : [...replacements] };
  if (mapping.kind === 'field') return { sourceField: mapping.path, defaultValue, ...rest };
  if (mapping.kind !== 'text') return null;
  const text = mapping.text === '' ? defaultValue : mapping.text;
  return text === null ? null : { sourceField: null, defaultValue: text, ...rest };
}

/** The script that does the same, or why none can. */
function stepScript({ mapping, fallback, replacements }: ConvertedMapper, store: string): { readonly script: string } | string {
  const [value, otherwise] = [mapping, fallback].map((read) => (read.kind === 'text' ? JSON.stringify(read.text) : read.script));
  if (value == null || otherwise == null) return `its ${value == null ? 'mapping' : 'default value'} reads an XML field, which only a Mapper step with a fixed default value can`;
  return {
    script: mappedValueScript({
      expression: value,
      failsEmpty: mapping.kind === 'script' && mapping.canThrow,
      trims: false,
      fallback: fallback.kind === 'text' ? otherwise : `(${otherwise}) ?? ''`,
      replacements,
    }, store),
  };
}

function variableProblem(variable: string): string | null {
  if (variable === '') return 'it names no variable';
  // Mirth puts the name in its script as it is, so with one of these it is another name or does not compile.
  return /['"\\\r\n]/.test(variable) ? `its variable ${JSON.stringify(variable)} is no plain name` : null;
}

/** The step as GalvaniGraph runs it, or why it cannot. `asScript` is for a response transformer, which has no steps. */
export function convertMapper(node: Record<string, unknown>, views: MessageViews, asScript: boolean): StepFields | string {
  const mapper = settings(node);
  const { variable, map } = mapper;
  const problem = variableProblem(variable);
  if (problem !== null) return problem;
  if (!isMap(map)) return `it puts its value in ${map}, which is no map here`;
  const converted = convertExpressions(mapper, views);
  if (typeof converted === 'string') return converted;
  const none = { sourceField: null, targetField: null, targetMap: null, defaultValue: null, replacements: null, script: null };
  const fields = asScript ? null : stepFields(converted);
  if (fields) return { ...none, type: 'MAPPER', targetField: variable, targetMap: map, ...fields };
  const written = stepScript(converted, putInMap(map, variable));
  return typeof written === 'string' ? written : { ...none, type: 'JAVASCRIPT', ...written };
}
