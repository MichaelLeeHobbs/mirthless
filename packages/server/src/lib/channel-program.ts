// A channel compiled: what a deploy and a test of the channel run it from. Plain data, so that it can go to another process.

import {
  compileFilterRulesToScript, compileScript, compileTransformerStepsToScript, globalsNamed, prependTemplates,
  type ChannelScripts, type CodeTemplateData, type CompiledScript, type DataTypeOptions, type DestinationConfig, type DestinationScripts,
  type PipelineConfig, type TransformerStepInput, type TypedText,
} from '@galvanigraph/engine';
import { destinationTemplate } from '@galvanigraph/core-models';
import type { Result } from 'stderr-lib';
import type { ChannelDetail } from '../services/channel.service.js';
import type { DeploymentBundle } from '../services/deployment-record.service.js';
import { dataTypeOptionsFrom } from './data-type-options.js';
import { toResponseSource } from './message-outcome.js';
import { outboundTemplatesOf, routedDataType } from './outbound-template.js';
import { ServiceError } from './service-error.js';

/** What a script can read the maps of its message by. */
const MAP_GLOBALS: readonly string[] = ['channelMap', '$c', 'connectorMap', '$co', 'responseMap', '$r', '$', 'globalThis'];

/** What a JavaScript destination's script can read them by. */
const VARIABLE_GLOBALS: readonly string[] = [...MAP_GLOBALS, 'connectorMessage'];

/** The script of a JavaScript destination, and the globals it names that hold the message's maps. */
export interface DestinationScript {
  readonly script: CompiledScript;
  readonly reads: readonly string[];
}

export interface ChannelProgram {
  readonly pipeline: Pick<PipelineConfig,
    'channelId' | 'dataType' | 'dataTypeOptions' | 'outboundTemplate' | 'scripts' | 'destinations' | 'scriptTimeoutMs' | 'responseSource' | 'metadataColumns'>;
  /** Of a JavaScript source. */
  readonly sourceScript: CompiledScript | undefined;
  /** By `metaDataId`: those of the JavaScript destinations. */
  readonly destinationScripts: ReadonlyMap<number, DestinationScript>;
}

export async function compileChannel(bundle: DeploymentBundle): Promise<ChannelProgram> {
  const { channel } = bundle;
  const templates = templateData(bundle);
  const ftData = filterTransformerDataOf(channel);
  const scripts = await compileChannelScripts(channel, templates, bundle.globalScripts, ftData);
  const destinations = await buildDestinationConfigs(channel, templates, ftData);
  const outboundTemplate = ftData.outboundTemplates.get(null);
  return {
    pipeline: {
      channelId: channel.id,
      dataType: channel.inboundDataType,
      dataTypeOptions: dataTypeOptionsFor(channel),
      ...(outboundTemplate ? { outboundTemplate } : {}),
      scripts,
      destinations,
      scriptTimeoutMs: channel.scriptTimeoutSeconds * 1_000,
      responseSource: toResponseSource(channel.responseMode, channel.responseConnectorName),
      metadataColumns: channel.metadataColumns.flatMap((c) =>
        c.mappingExpression ? [{ name: c.name, dataType: c.dataType, mapping: c.mappingExpression }] : []),
    },
    sourceScript: await compileSourceScript(channel, templates),
    destinationScripts: await compileDestinationScripts(channel, templates),
  };
}

async function compileSourceScript(channel: ChannelDetail, templates: ReadonlyArray<CodeTemplateData>): Promise<CompiledScript | undefined> {
  if (channel.sourceConnectorType !== 'JAVASCRIPT') return undefined;
  const { script } = channel.sourceConnectorProperties as { script: string };
  return compileWithTemplates(script, 'sourceReceiver', templates, `${channel.name}/js-source.js`);
}

async function compileDestinationScripts(channel: ChannelDetail, templates: ReadonlyArray<CodeTemplateData>): Promise<ReadonlyMap<number, DestinationScript>> {
  const compiled = new Map<number, DestinationScript>();
  for (const dest of channel.destinations) {
    if (dest.connectorType !== 'JAVASCRIPT') continue;
    const { script: source } = dest.properties as { script: string };
    const script = await compileWithTemplates(source, 'destinationDispatcher', templates, `${channel.name}/js-dest-${String(dest.metaDataId)}.js`);
    const reads = await globalsNamed(script, VARIABLE_GLOBALS);
    if (!reads.ok) throw reads.error;
    compiled.set(dest.metaDataId, { script, reads: reads.value });
  }
  return compiled;
}

/**
 * Throws a ServiceError on settings that do not validate, so the channel
 * refuses to deploy instead of reading its messages the wrong way.
 */
export function dataTypeOptionsFor(channel: ChannelDetail): DataTypeOptions {
  const source = channel.transformers.find((t) => t.connectorId === null);
  try {
    return dataTypeOptionsFrom(channel.inboundDataType, source?.inboundProperties ?? {});
  } catch (err: unknown) {
    if (err instanceof ServiceError) throw new ServiceError(err.code, `Channel ${channel.name}: ${err.message}`);
    throw err;
  }
}

async function compileWithTemplates(
  source: string,
  context: string,
  templates: ReadonlyArray<CodeTemplateData>,
  sourcefile: string,
): Promise<CompiledScript> {
  const withTemplates = prependTemplates(source, templates, context);
  const result = await compileScript(withTemplates, { sourcefile });
  // Fail loud, never silent: returning nothing here would deploy the channel
  // without this filter, transformer or script, and let PHI through untouched.
  if (!result.ok) {
    throw new ServiceError('INVALID_INPUT', `Script ${sourcefile} failed to compile (it includes the code templates for ${context}): ${result.error.message}`);
  }
  return result.value;
}

async function compileChannelScripts(
  channel: ChannelDetail,
  templates: ReadonlyArray<CodeTemplateData>,
  gs: GlobalScripts,
  ftData: FilterTransformerData,
): Promise<ChannelScripts> {
  const scripts: Record<string, CompiledScript | undefined> = {};

  for (const script of channel.scripts) {
    if (!script.script) continue;
    const key = script.scriptType.toLowerCase();
    if (key === 'preprocessor' || key === 'postprocessor' || key === 'deploy' || key === 'undeploy') {
      scripts[key] = await compileWithTemplates(
        script.script, key, templates, `${channel.name}/${key}.ts`,
      );
    }
  }

  const sourceFilterScript = unwrapGenerated(compileFilterRulesToScript(ftData.sourceFilterRules), `${channel.name} source filter`);
  if (sourceFilterScript) {
    scripts['sourceFilter'] = await compileWithTemplates(
      sourceFilterScript, 'sourceFilter', templates, `${channel.name}/sourceFilter.ts`,
    );
  }

  const sourceTransformerScript = unwrapGenerated(compileTransformerStepsToScript(ftData.sourceTransformerSteps, channel.inboundDataType, ftData.outboundTemplates.get(null)), `${channel.name} source transformer`);
  if (sourceTransformerScript) {
    scripts['sourceTransformer'] = await compileWithTemplates(
      sourceTransformerScript, 'sourceTransformer', templates, `${channel.name}/sourceTransformer.ts`,
    );
  }

  if (gs.preprocessor) {
    scripts['globalPreprocessor'] = await compileWithTemplates(
      gs.preprocessor, 'globalPreprocessor', templates, 'global/preprocessor.ts',
    );
  }
  if (gs.postprocessor) {
    scripts['globalPostprocessor'] = await compileWithTemplates(
      gs.postprocessor, 'globalPostprocessor', templates, 'global/postprocessor.ts',
    );
  }
  if (gs.deploy) {
    scripts['globalDeploy'] = await compileWithTemplates(
      gs.deploy, 'globalDeploy', templates, 'global/deploy.ts',
    );
  }
  if (gs.undeploy) {
    scripts['globalUndeploy'] = await compileWithTemplates(
      gs.undeploy, 'globalUndeploy', templates, 'global/undeploy.ts',
    );
  }

  const result: Record<string, CompiledScript> = {};
  for (const [key, value] of Object.entries(scripts)) {
    if (value) result[key] = value;
  }
  return result as ChannelScripts;
}

async function buildDestinationConfigs(
  channel: ChannelDetail,
  templates: ReadonlyArray<CodeTemplateData>,
  ftData: FilterTransformerData,
): Promise<DestinationConfig[]> {
  const configs: DestinationConfig[] = [];
  const routed = routedDataType(channel);

  for (const d of channel.destinations) {
    const destScripts: Record<string, CompiledScript | undefined> = {};

    const destFilterRules = ftData.destinationFilterRules.get(d.id);
    if (destFilterRules) {
      const filterScript = unwrapGenerated(compileFilterRulesToScript(destFilterRules), `${channel.name}/${d.name} filter`);
      if (filterScript) {
        destScripts['filter'] = await compileWithTemplates(
          filterScript, 'destinationFilter', templates, `${channel.name}/${d.name}/filter.ts`,
        );
      }
    }

    const outboundTemplate = ftData.outboundTemplates.get(d.id);
    const destTransformerSteps = ftData.destinationTransformerSteps.get(d.id);
    if (destTransformerSteps) {
      const txScript = unwrapGenerated(compileTransformerStepsToScript(destTransformerSteps, routed, outboundTemplate), `${channel.name}/${d.name} transformer`);
      if (txScript) {
        destScripts['transformer'] = await compileWithTemplates(
          txScript, 'destinationTransformer', templates, `${channel.name}/${d.name}/transformer.ts`,
        );
      }
    }

    let responseTransformerReads: readonly string[] = [];
    if (d.responseTransformer && d.responseTransformer.trim().length > 0) {
      const compiled = await compileWithTemplates(
        d.responseTransformer, 'destinationResponseTransformer', templates, `${channel.name}/${d.name}/response-transformer.ts`,
      );
      destScripts['responseTransformer'] = compiled;
      const reads = await globalsNamed(compiled, MAP_GLOBALS);
      if (!reads.ok) throw reads.error;
      responseTransformerReads = reads.value;
    }

    const cleanScripts: Record<string, CompiledScript> = {};
    for (const [key, value] of Object.entries(destScripts)) {
      if (value) cleanScripts[key] = value;
    }

    // Mirth's default ${DICOMMESSAGE} means the message itself, so it is no template.
    const template = destinationTemplate(d.connectorType, d.properties);
    configs.push({
      metaDataId: d.metaDataId,
      name: d.name,
      enabled: d.enabled,
      scripts: { ...cleanScripts as DestinationScripts, responseTransformerReads },
      queueMode: (d.queueMode ?? 'NEVER') as 'NEVER' | 'ON_FAILURE' | 'ALWAYS',
      rotateQueue: d.rotateQueue === true,
      waitForPrevious: d.waitForPrevious,
      ...(template === undefined ? {} : { template }),
      ...(outboundTemplate ? { outboundTemplate } : {}),
      runsScript: d.connectorType === 'JAVASCRIPT',
    });
  }

  return configs;
}

function unwrapGenerated(result: Result<string | null>, where: string): string | null {
  if (!result.ok) throw new ServiceError('INVALID_INPUT', `${where}: ${result.error.message}`);
  return result.value;
}

// Every field is required, so that one the engine gains cannot be left out here unseen.
type TransformerStepRow = Required<TransformerStepInput>;

interface FilterRuleRow {
  readonly enabled: boolean;
  readonly operator: string;
  readonly type: string;
  readonly script: string | null;
  readonly field: string | null;
  readonly condition: string | null;
  readonly values: ReadonlyArray<string> | null;
}

/** The four global scripts a deployment bundle carries (#225). */
interface GlobalScripts {
  readonly preprocessor: string;
  readonly postprocessor: string;
  readonly deploy: string;
  readonly undeploy: string;
}

function templateData(bundle: DeploymentBundle): ReadonlyArray<CodeTemplateData> {
  return bundle.templates.map((t) => ({ code: t.code, type: t.type, contexts: t.contexts }));
}

interface FilterTransformerData {
  /** By connector id, null for the source. */
  readonly outboundTemplates: ReadonlyMap<string | null, TypedText>;
  readonly sourceFilterRules: ReadonlyArray<FilterRuleRow>;
  readonly destinationFilterRules: ReadonlyMap<string, ReadonlyArray<FilterRuleRow>>;
  readonly sourceTransformerSteps: ReadonlyArray<TransformerStepRow>;
  readonly destinationTransformerSteps: ReadonlyMap<string, ReadonlyArray<TransformerStepRow>>;
}

/**
 * Read from the channel being deployed, not the database, so a recorded
 * deployment compiles the filters and transformers it was deployed with (#225).
 * A null connector is the source.
 */
export function filterTransformerDataOf(channel: ChannelDetail): FilterTransformerData {
  const sourceFilterRules: FilterRuleRow[] = [];
  const destinationFilterRules = new Map<string, FilterRuleRow[]>();
  const sourceTransformerSteps: TransformerStepRow[] = [];
  const destinationTransformerSteps = new Map<string, TransformerStepRow[]>();
  const bySequence = (a: { readonly sequenceNumber: number }, b: { readonly sequenceNumber: number }): number => a.sequenceNumber - b.sequenceNumber;

  for (const filter of channel.filters) {
    const rules = filter.connectorId === null ? sourceFilterRules : getOrAdd(destinationFilterRules, filter.connectorId);
    for (const r of [...filter.rules].sort(bySequence)) {
      rules.push({ enabled: r.enabled, operator: r.operator, type: r.type, script: r.script, field: r.field, condition: r.condition, values: r.values });
    }
  }
  for (const transformer of channel.transformers) {
    const steps = transformer.connectorId === null ? sourceTransformerSteps : getOrAdd(destinationTransformerSteps, transformer.connectorId);
    for (const s of [...transformer.steps].sort(bySequence)) {
      steps.push({
        enabled: s.enabled, type: s.type, script: s.script,
        sourceField: s.sourceField, targetField: s.targetField, targetMap: s.targetMap, defaultValue: s.defaultValue, replacements: s.replacements,
      });
    }
  }
  return { outboundTemplates: outboundTemplatesOf(channel), sourceFilterRules, destinationFilterRules, sourceTransformerSteps, destinationTransformerSteps };
}

function getOrAdd<T>(map: Map<string, T[]>, key: string): T[] {
  const existing = map.get(key);
  if (existing) return existing;
  const created: T[] = [];
  map.set(key, created);
  return created;
}
