// Mirth filter rules and transformer steps, response transformers included.

import { builtDataType, readMirthDraft, withoutMirthScript, type ChannelExportEntry } from '@galvanigraph/core-models';
import { isPlainObject, type Result } from '@galvanigraph/core-util';
import { compileTransformerStepsToScript } from '@galvanigraph/engine';
import { convertMapper, messageViews, settingsText, type StepFields, type StepReading } from './mirth-mapper.js';
import { convertMessageBuilder } from './mirth-message-builder.js';
import { dataTypes, hasOutboundTemplate, responseTemplate, templateText } from './mirth-outbound.js';
import { convertedSteps, joinedDraft, type NamesElsewhere } from './mirth-scripts.js';
import { getBoolean, getNestedRecord, getNumber, getString, toRecordList } from './mirth-xml.js';

type TransformerStep = ChannelExportEntry['transformers'][number]['steps'][number];

interface ScriptElement {
  /** Mirth 3.4+ element class without its package (`JavaScriptStep`); null for the 3.x `<step>` form. */
  readonly className: string | null;
  readonly node: Record<string, unknown>;
}

/**
 * Filter rules and transformer steps. Mirth 3.4+ lists them under `<elements>`,
 * one child per element named by its class
 * (`com.mirth.connect.plugins.javascriptstep.JavaScriptStep`). Earlier versions
 * use `<steps><step>` and `<rules><rule>` with a `<type>` child.
 */
export function scriptElements(container: Record<string, unknown>, legacyKey: 'steps' | 'rules', legacyChild: 'step' | 'rule'): readonly ScriptElement[] {
  const elements = container['elements'];
  if (isPlainObject(elements)) {
    const result: ScriptElement[] = [];
    for (const [key, value] of Object.entries(elements)) {
      if (key.startsWith('@_')) continue;
      const className = key.slice(key.lastIndexOf('.') + 1);
      for (const node of toRecordList(value)) result.push({ className, node });
    }
    return result.sort((a, b) => getNumber(a.node, 'sequenceNumber', 0) - getNumber(b.node, 'sequenceNumber', 0));
  }
  const legacy = container[legacyKey] ?? container[legacyChild];
  const list = isPlainObject(legacy) ? toRecordList(legacy[legacyChild]) : toRecordList(legacy);
  return list.map((node) => ({ className: null, node }));
}

/** Mirth 3.x/4.x: <filter> is a sibling of <transformer>. Older exports nest it. */
export function filterOf(connector: Record<string, unknown>): Record<string, unknown> | null {
  return getNestedRecord(connector, 'filter') ?? getNestedRecord(getNestedRecord(connector, 'transformer') ?? {}, 'filter');
}

/** Whether a destination's own transformer can make another message of the one it gets. */
export function transforms(destination: Record<string, unknown>): boolean {
  const transformer = getNestedRecord(destination, 'transformer') ?? {};
  const [inbound, outbound] = dataTypes(transformer);
  return inbound !== outbound || hasOutboundTemplate(destination) || scriptElements(transformer, 'steps', 'step').some(({ node }) => getBoolean(node, 'enabled', true));
}

function mapTransformerStepType(type: string | null): string {
  if (!type) return 'JAVASCRIPT';
  const upper = type.toUpperCase().replace(/\s+/g, '_');
  if (upper.includes('JAVASCRIPT') || upper === 'STEP_BUILDER') return 'JAVASCRIPT';
  if (upper.includes('MAPPER') || upper === 'MAPPER') return 'MAPPER';
  if (upper.includes('MESSAGE_BUILDER') || upper === 'MESSAGEBUILDERSTEP') return 'MESSAGE_BUILDER';
  return upper;
}

function plainStep({ className, node }: ScriptElement): TransformerStep {
  const type = mapTransformerStepType(className ?? getString(node, 'type'));
  return {
    enabled: getBoolean(node, 'enabled', true),
    name: getString(node, 'name'),
    type,
    script: getString(node, 'script'),
    sourceField: null,
    targetField: null,
    targetMap: null,
    defaultValue: null,
    replacements: null,
  };
}

/** In the place of a step with no equivalent, so that it fails on every message instead of being skipped (D-207). `settings` is what someone needs to rewrite it. */
function failing(step: TransformerStep, what: string, settings = ''): TransformerStep {
  const comment = settings === '' ? '' : `\n// In Mirth:\n${settings.split(/\r\n|[\n\r\u2028\u2029]/).map((line) => `//   ${line}`).join('\n')}`;
  return { ...step, type: 'JAVASCRIPT', script: `throw new Error(${JSON.stringify(`Not imported from Mirth: ${what}. Rewrite it here.`)});${comment}` };
}

export interface ConvertedSteps {
  readonly steps: readonly TransformerStep[];
  /** The enabled ones with no equivalent, and why: `the step "Id" (Mapper), which ...`. */
  readonly refused: ReadonlyMap<TransformerStep, string>;
  /** Those whose script the import wrote. */
  readonly generated: ReadonlySet<TransformerStep>;
}

const FIELD_STEPS = { MAPPER: 'Mapper', MESSAGE_BUILDER: 'Message Builder' } as const;

function isFieldStep(type: string): type is keyof typeof FIELD_STEPS {
  return Object.hasOwn(FIELD_STEPS, type);
}

/** The steps as GalvaniGraph runs them. `elsewhere`: what the filter leaves behind for them in Mirth. */
export function transformerSteps(transformer: Record<string, unknown>, reading: StepReading, elsewhere?: NamesElsewhere): ConvertedSteps {
  const views = messageViews(transformer, reading);
  const asScript = reading.of === 'response';
  const convert = (type: keyof typeof FIELD_STEPS, node: Record<string, unknown>, name: string): StepFields | string => (type === 'MAPPER'
    ? convertMapper(node, views, asScript)
    : convertMessageBuilder(node, { transformer, views, dataType: reading.dataType, name, asScript }));
  const refused = new Map<TransformerStep, string>();
  const generated = new Set<TransformerStep>();
  const steps = scriptElements(transformer, 'steps', 'step').map((element) => {
    const step = plainStep(element);
    const { type } = step;
    if (!isFieldStep(type)) return step;
    const name = step.name ?? '';
    const converted = convert(type, element.node, name);
    if (typeof converted !== 'string') {
      const made = { ...step, ...converted };
      generated.add(made);
      return made;
    }
    const what = `the step "${name}" (${FIELD_STEPS[type]}), which GalvaniGraph cannot run: ${converted}`;
    const replaced = failing(step, what, settingsText(element.node, type));
    generated.add(replaced);
    if (step.enabled) refused.set(replaced, what);
    return replaced;
  });
  const scripts = convertedSteps(steps.filter((step) => !generated.has(step)), {
    role: asScript ? 'response' : 'transformer', views, ...(elsewhere === undefined ? {} : { elsewhere }),
  });
  return { steps: steps.map((step) => (scripts.has(step) ? { ...step, script: scripts.get(step)! } : step)), refused, generated };
}

function runnable(step: TransformerStep, dataType: string, builtType: string | null = null): boolean {
  return compileTransformerStepsToScript([{ ...step, enabled: true }], dataType, builtType === null ? undefined : { dataType: builtType }).ok;
}

export function unrunnableStepWarnings(transformer: ChannelExportEntry['transformers'][number], dataType: string, channelName: string): string[] {
  const builtType = builtDataType(transformer);
  return transformer.steps
    .filter((s) => s.enabled && !runnable(s, dataType, builtType))
    .map((s) => `Channel "${channelName}": GalvaniGraph cannot run the transformer step "${s.name ?? ''}" (${s.type}); the channel will not deploy until it is rewritten or disabled`);
}

export interface ResponseTransformer {
  readonly script: string | null;
  /** Why the channel may not run until someone decides. */
  readonly holds: readonly string[];
  readonly disabledSteps: readonly string[];
  /** Mirth's data types for the answer, in and out. */
  readonly dataTypes: readonly string[];
  /** Its inbound template, which only Mirth's editor uses. */
  readonly hasSample: boolean;
}

const NO_RESPONSE_TRANSFORMER: ResponseTransformer = { script: null, holds: [], disabledSteps: [], dataTypes: [], hasSample: false };

/** What a Mirth response transformer makes an answer an error, or a delivery, with. */
const DECIDES_DELIVERY = ['responseStatus', 'throw'] as const;

/**
 * The steps of a response transformer that sends `tmp`. A `return` in one ends the steps in Mirth, which sends `tmp` all the same.
 */
function filling(expression: string, steps: readonly TransformerStep[], dataType: string, outboundType: string): Result<string | null> {
  const body = compileTransformerStepsToScript(steps, dataType, { dataType: outboundType });
  if (!body.ok || body.value === null) return body;
  const returns = steps.some((step) => /\breturn\b/.test(step.script ?? ''));
  const script = returns ? `(function () {\n${body.value}\n})();\nreturn tmp;` : body.value;
  return { ok: true, value: `tmp = ${expression};\n${script}`, error: null };
}

/** As it is in Mirth. */
function mirthScript({ script }: TransformerStep): string {
  return readMirthDraft(script ?? '')?.original ?? script ?? '';
}

/** The enabled steps, each that GalvaniGraph cannot run replaced by one that fails, and why. */
function answerSteps(converted: ConvertedSteps, dataType: string, of: string): { readonly parts: readonly TransformerStep[]; readonly holds: readonly string[] } {
  const enabled = converted.steps.filter((s) => s.enabled);
  const holds = [...converted.refused.values()].map((what) => `${of} has ${what}`);
  const parts = enabled.map((step) => {
    if (runnable(step, dataType)) return step;
    const what = `the step "${step.name ?? ''}" (${step.type})`;
    holds.push(`${of} has ${what}, which GalvaniGraph cannot run`);
    return failing(step, what);
  });
  const decides = DECIDES_DELIVERY.filter((word) => enabled.some((step) => !converted.generated.has(step) && new RegExp(`\\b${word}\\b`).test(mirthScript(step))));
  if (decides.length > 0) holds.push(`${of} uses ${decides.join(' and ')}, which decides in Mirth whether the message was delivered and cannot here`);
  return { parts, holds };
}

/** `why` is why the template cannot be filled; the steps are carried all the same. */
function answerScript(node: Record<string, unknown>, text: string | null, steps: readonly TransformerStep[], dataType: string): { readonly compiled: Result<string | null>; readonly why: string | null } {
  const template = text === null ? null : responseTemplate(node, text, dataType);
  if (template !== null && 'expression' in template) return { compiled: filling(template.expression, steps, dataType, dataTypes(node)[1]), why: null };
  return { compiled: compileTransformerStepsToScript(steps, dataType), why: template === null ? null : template.why };
}

/** A destination has one response transformer script and no steps, so Mirth's enabled steps become one script, after its outbound template. */
export function responseTransformer(destination: Record<string, unknown>, dataType: string): ResponseTransformer {
  const node = getNestedRecord(destination, 'responseTransformer');
  if (!node) return NO_RESPONSE_TRANSFORMER;
  const of = `the response transformer of "${getString(destination, 'name') ?? ''}"`;
  const converted = transformerSteps(node, { dataType, rows: false, of: 'response' });
  const { parts, holds } = answerSteps(converted, dataType, of);
  const text = templateText(node, 'outboundTemplate');
  if (parts.length === 0 && text === null) return NO_RESPONSE_TRANSFORMER;
  const { compiled, why } = answerScript(node, text, parts.map((step) => ({ ...step, script: step.script === null ? null : withoutMirthScript(step.script) })), dataType);
  return {
    script: compiled.ok && compiled.value !== null ? joinedDraft(parts, compiled.value) : null,
    holds: [...(why === null ? [] : [`${of} makes its answer from an outbound template ${why}`]), ...holds],
    disabledSteps: converted.steps.filter((s) => !s.enabled).map((s) => s.name ?? ''),
    dataTypes: dataTypes(node),
    hasSample: templateText(node, 'inboundTemplate') !== null,
  };
}

export interface ResponseTransformerContext {
  readonly channelName: string;
  readonly destination: string;
  /** What GalvaniGraph parses the answer as. */
  readonly dataType: string;
}

export function responseTransformerWarnings(transformer: ResponseTransformer, context: ResponseTransformerContext): string[] {
  if (transformer.script === null) return [];
  const prefix = `Channel "${context.channelName}": destination "${context.destination}"'s response transformer`;
  const differences = [
    'it runs only for an answer that counts as delivered',
    'it cannot change whether the message counts as delivered',
    'the postprocessor and later destinations get the answer as it came',
  ];
  const other = [...new Set(transformer.dataTypes)].filter((type) => type !== context.dataType);
  if (other.length > 0) differences.push(`it gets the answer as the channel's ${context.dataType}, where Mirth used ${other.join(' and ')}`);
  if (transformer.hasSample) differences.push('its inbound template, a sample for the editor, is not carried');
  return [
    `${prefix} is carried as one script; here ${differences.join(', ')}`,
    ...transformer.disabledSteps.map((name) => `${prefix} has the disabled step "${name}", which is left out`),
  ];
}
