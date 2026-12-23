// Mirth filter rules and transformer steps, response transformers included.

import { builtDataType, type ChannelExportEntry } from '@galvanigraph/core-models';
import type { Result } from '@galvanigraph/core-util';
import { compileTransformerStepsToScript } from '@galvanigraph/engine';
import type { MessageViews } from './mirth-expression.js';
import { failingScript, ruleType, scriptElements, stepType, type ScriptElement } from './mirth-elements.js';
import { TYPE_NAMES, iteratorRuleScript, iteratorSettingsText, iteratorStepScript, ownScripts } from './mirth-iterator.js';
import { convertMapper, messageViews, noFields, settingsText, type StepFields, type StepReading } from './mirth-mapper.js';
import { convertMessageBuilder, type BuilderContext } from './mirth-message-builder.js';
import { dataTypes, hasOutboundTemplate, responseTemplate, templateText } from './mirth-outbound.js';
import { builderSettings, builderSettingsText, convertBuilderRule, type RuleFields } from './mirth-rules.js';
import { getBoolean, getNestedRecord, getString } from './mirth-xml.js';

type TransformerStep = ChannelExportEntry['transformers'][number]['steps'][number];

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

function plainStep(element: ScriptElement): TransformerStep {
  const { node } = element;
  return {
    enabled: getBoolean(node, 'enabled', true),
    name: getString(node, 'name'),
    type: stepType(element),
    script: getString(node, 'script'),
    sourceField: null,
    targetField: null,
    targetMap: null,
    defaultValue: null,
    replacements: null,
  };
}

function failing(step: TransformerStep, what: string, settings?: string): TransformerStep {
  return { ...step, type: 'JAVASCRIPT', script: failingScript(what, settings) };
}

export interface ConvertedSteps {
  readonly steps: readonly TransformerStep[];
  /** The enabled ones with no equivalent, and why: `the step "Id" (Mapper), which ...`. */
  readonly refused: ReadonlyMap<TransformerStep, string>;
  /** Those whose script the import wrote, each with what in it someone wrote. */
  readonly generated: ReadonlyMap<TransformerStep, string>;
}

type ConvertedType = 'MAPPER' | 'MESSAGE_BUILDER' | 'ITERATOR';

function isConverted(type: string): type is ConvertedType {
  return type === 'MAPPER' || type === 'MESSAGE_BUILDER' || type === 'ITERATOR';
}

function cannotRun(kind: 'step' | 'rule', name: string, type: ConvertedType | 'RULE_BUILDER', why: string): string {
  return `the ${kind} "${name}" (${TYPE_NAMES[type] ?? type}), which GalvaniGraph cannot run: ${why}`;
}

function iteratorStep(node: Record<string, unknown>, context: BuilderContext): StepFields | string {
  const made = iteratorStepScript(node, context);
  return typeof made === 'string' ? made : { ...noFields, type: 'JAVASCRIPT', script: made.script };
}

export function transformerSteps(transformer: Record<string, unknown>, reading: StepReading): ConvertedSteps {
  const views = messageViews(transformer, reading);
  const asScript = reading.of === 'response';
  const convert = (type: ConvertedType, node: Record<string, unknown>, name: string): StepFields | string => {
    if (type === 'MAPPER') return convertMapper(node, views, asScript);
    return (type === 'ITERATOR' ? iteratorStep : convertMessageBuilder)(node, { transformer, views, dataType: reading.dataType, name, asScript });
  };
  const refused = new Map<TransformerStep, string>();
  const generated = new Map<TransformerStep, string>();
  const steps = scriptElements(transformer, 'steps', 'step').map((element) => {
    const step = plainStep(element);
    const { type } = step;
    if (!isConverted(type)) return step;
    const name = step.name ?? '';
    const own = type === 'ITERATOR' ? ownScripts(element.node) : '';
    const converted = convert(type, element.node, name);
    if (typeof converted !== 'string') {
      const made = { ...step, ...converted };
      generated.set(made, own);
      return made;
    }
    const what = cannotRun('step', name, type, converted);
    const replaced = failing(step, what, type === 'ITERATOR' ? iteratorSettingsText(element.node, stepType) : settingsText(element.node, type));
    generated.set(replaced, own);
    if (step.enabled) refused.set(replaced, what);
    return replaced;
  });
  return { steps, refused, generated };
}

const SCRIPT_RULE: Omit<RuleFields, 'script'> = { type: 'JAVASCRIPT', field: null, condition: null, values: [] };

function filterViews(transformer: Record<string, unknown>, reading: StepReading): MessageViews {
  return { msg: messageViews(transformer, reading).msg, tmp: { kind: 'unreadable', why: 'reads tmp, which a filter does not have here' } };
}

export interface ConvertedRule {
  readonly fields: RuleFields;
  /** What in its script someone wrote. */
  readonly own: string;
  /** Why it only fails. */
  readonly refused: string | null;
}

/** The filter is of the connector whose `transformer` it is. */
export function filterRule(type: 'ITERATOR' | 'RULE_BUILDER', node: Record<string, unknown>, transformer: Record<string, unknown>, reading: StepReading): ConvertedRule {
  const views = filterViews(transformer, reading);
  const isIterator = type === 'ITERATOR';
  const own = isIterator ? ownScripts(node) : '';
  const made = isIterator ? iteratorRuleScript(node, views) : convertBuilderRule(builderSettings(node), views);
  if (typeof made !== 'string') return { fields: { ...SCRIPT_RULE, ...made }, own, refused: null };
  const refused = cannotRun('rule', getString(node, 'name') ?? '', type, made);
  const settings = isIterator ? iteratorSettingsText(node, ruleType) : builderSettingsText(builderSettings(node));
  return { fields: { ...SCRIPT_RULE, script: failingScript(refused, settings) }, own, refused };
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
  /** What in it someone wrote. */
  readonly own: string;
  /** Why the channel may not run until someone decides. */
  readonly holds: readonly string[];
  readonly disabledSteps: readonly string[];
  /** Mirth's data types for the answer, in and out. */
  readonly dataTypes: readonly string[];
  /** Its inbound template, which only Mirth's editor uses. */
  readonly hasSample: boolean;
}

const NO_RESPONSE_TRANSFORMER: ResponseTransformer = { script: null, own: '', holds: [], disabledSteps: [], dataTypes: [], hasSample: false };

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

/** The enabled steps, each that GalvaniGraph cannot run replaced by one that fails, and why. */
function answerSteps(converted: ConvertedSteps, dataType: string, of: string): { readonly parts: readonly TransformerStep[]; readonly own: string; readonly holds: readonly string[] } {
  const enabled = converted.steps.filter((s) => s.enabled);
  const holds = [...converted.refused.values()].map((what) => `${of} has ${what}`);
  const parts = enabled.map((step) => {
    if (runnable(step, dataType)) return step;
    const what = `the step "${step.name ?? ''}" (${step.type})`;
    holds.push(`${of} has ${what}, which GalvaniGraph cannot run`);
    return failing(step, what);
  });
  const own = enabled.map((step) => converted.generated.get(step) ?? step.script ?? '').join('\n');
  const decides = DECIDES_DELIVERY.filter((word) => new RegExp(`\\b${word}\\b`).test(own));
  if (decides.length > 0) holds.push(`${of} uses ${decides.join(' and ')}, which decides in Mirth whether the message was delivered and cannot here (an HTTP destination's acceptedStatusCodes names 4xx and 5xx statuses that count as delivered)`);
  return { parts, own, holds };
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
  const { parts, own, holds } = answerSteps(converted, dataType, of);
  const text = templateText(node, 'outboundTemplate');
  if (parts.length === 0 && text === null) return NO_RESPONSE_TRANSFORMER;
  const { compiled, why } = answerScript(node, text, parts, dataType);
  return {
    script: compiled.ok ? compiled.value : null,
    own,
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
