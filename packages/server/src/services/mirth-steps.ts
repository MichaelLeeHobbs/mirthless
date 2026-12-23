// Mirth filter rules and transformer steps, response transformers included.

import type { ChannelExportEntry } from '@galvanigraph/core-models';
import { isPlainObject, type Result } from '@galvanigraph/core-util';
import { compileTransformerStepsToScript } from '@galvanigraph/engine';
import { convertMapper, mapperSettingsText, messageViews, pairList, type StepReading } from './mirth-mapper.js';
import { dataTypes, hasOutboundTemplate, responseTemplate, templateText } from './mirth-outbound.js';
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

/**
 * The script Mirth's MessageBuilderStep.getScript generates, or null when the
 * step names nothing to set, which Mirth does not compile either.
 */
function messageBuilderScript(step: Record<string, unknown>): string | null {
  const segment = getString(step, 'messageSegment') ?? '';
  if (segment === '') return null;
  const orEmptyText = (key: string): string => getString(step, key) || "''";
  const replacements = pairList(step['replacements']).map(([from, to]) => `new Array(${from}, ${to})`).join(',');
  return `${segment} = validate(${orEmptyText('mapping')}, ${orEmptyText('defaultValue')}, new Array(${replacements}));`;
}

function plainStep({ className, node }: ScriptElement): TransformerStep {
  const type = mapTransformerStepType(className ?? getString(node, 'type'));
  return {
    enabled: getBoolean(node, 'enabled', true),
    name: getString(node, 'name'),
    type,
    script: getString(node, 'script') ?? (type === 'MESSAGE_BUILDER' ? messageBuilderScript(node) : null),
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
}

export function transformerSteps(transformer: Record<string, unknown>, reading: StepReading): ConvertedSteps {
  const views = messageViews(transformer, reading);
  const refused = new Map<TransformerStep, string>();
  const steps = scriptElements(transformer, 'steps', 'step').map((element) => {
    const step = plainStep(element);
    if (step.type !== 'MAPPER') return step;
    const converted = convertMapper(element.node, views, reading.of === 'response');
    if (typeof converted !== 'string') return { ...step, ...converted };
    const what = `the step "${step.name ?? ''}" (Mapper), which GalvaniGraph cannot run: ${converted}`;
    const replaced = failing(step, what, mapperSettingsText(element.node));
    if (step.enabled) refused.set(replaced, what);
    return replaced;
  });
  return { steps, refused };
}

function runnable(step: TransformerStep, dataType: string): boolean {
  return compileTransformerStepsToScript([{ ...step, enabled: true }], dataType).ok;
}

export function unrunnableStepWarnings(steps: readonly TransformerStep[], dataType: string, channelName: string): string[] {
  return steps
    .filter((s) => s.enabled && !runnable(s, dataType))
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
function filling(expression: string, steps: readonly TransformerStep[], dataType: string): Result<string | null> {
  const body = compileTransformerStepsToScript(steps, dataType, 'tmp');
  if (!body.ok || body.value === null) return body;
  const returns = steps.some((step) => /\breturn\b/.test(step.script ?? ''));
  const script = returns ? `(function () {\n${body.value}\n})();\nreturn tmp;` : body.value;
  return { ok: true, value: `tmp = ${expression};\n${script}`, error: null };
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
  const decides = DECIDES_DELIVERY.filter((word) => enabled.some((step) => !converted.refused.has(step) && new RegExp(`\\b${word}\\b`).test(step.script ?? '')));
  if (decides.length > 0) holds.push(`${of} uses ${decides.join(' and ')}, which decides in Mirth whether the message was delivered and cannot here`);
  return { parts, holds };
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
  const template = text === null ? null : responseTemplate(node, text, dataType);
  const templateHolds = template !== null && 'why' in template ? [`${of} makes its answer from an outbound template ${template.why}`] : [];
  const compiled = template !== null && 'expression' in template ? filling(template.expression, parts, dataType) : compileTransformerStepsToScript(parts, dataType);
  return {
    script: compiled.ok ? compiled.value : null,
    holds: [...templateHolds, ...holds],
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
