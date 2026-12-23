// Runs one script against a sample as the pipeline would (same compilers, templates and data
// type parsing) with no side effects: bridges that send, write or route throw instead of acting.

import type { Result } from '@galvanigraph/core-util';
import { tryCatch } from '@galvanigraph/core-util';
import { CODE_TEMPLATE_CONTEXT, DATA_TYPE, templateDeclarations, type ScriptSurface, type ScriptTestResult, type TemplateSource } from '@galvanigraph/core-models';
import { compileScript, compileFilterRulesToScript, compileTransformerStepsToScript } from './script-compiler.js';
import { VmSandboxExecutor } from './sandbox-executor.js';
import { createSandboxContext, type SandboxContext } from './sandbox-context.js';
import { scriptReturnText } from './sandbox-value.js';
import { ScriptRunLog } from './script-run-log.js';
import type { BridgeDependencies, CollectionBridge } from './bridge-functions.js';
import { parseForSandbox, responseDataTypeOptions, serializeFromSandbox, type DataTypeOptions, type TypedText } from '../pipeline/data-type-handler.js';
import { DestinationSet, createDestinationSetProxy, type DestinationInfo } from '../pipeline/destination-set.js';

/** Also caps the returned value. */
export const MAX_TEST_OUTPUT_CHARS = 256 * 1024;

/** How the pipeline reads the script's result. */
export type ScriptTestKind = 'filter' | 'transformer' | 'script';

export interface ScriptTestReaders {
  readonly getResource?: BridgeDependencies['getResource'];
  readonly collectionFind?: CollectionBridge['find'];
}

export interface ScriptTestInput {
  readonly script: string;
  readonly kind: ScriptTestKind;
  /** Its data type parses the sample; omit dataType for scripts with no message. */
  readonly surface: ScriptSurface;
  /** The channel's settings for that data type, as the pipeline is given them. */
  readonly dataTypeOptions?: DataTypeOptions | undefined;
  /** What `tmp` starts as, in a filter or transformer that has one. */
  readonly outboundTemplate?: TypedText | undefined;
  readonly templates: readonly TemplateSource[];
  readonly sample: string;
  /** The channel's destinations, for destinationSet in source scripts. */
  readonly destinations?: ReadonlyArray<DestinationInfo> | undefined;
  readonly timeoutMs: number;
  readonly readers?: ScriptTestReaders;
  /** Called once the sample is parsed and the script compiled, just before it runs. */
  readonly onCompiled?: () => void;
}

export type { ScriptTestResult };

const PREPROCESSORS: ReadonlySet<string> = new Set([CODE_TEMPLATE_CONTEXT.GLOBAL_PREPROCESSOR, CODE_TEMPLATE_CONTEXT.CHANNEL_PREPROCESSOR]);

/** The pipeline's rule: a returned value replaces the message unless it is nothing or a boolean. */
function replacement(returnValue: unknown, msg: unknown): unknown {
  return returnValue != null && typeof returnValue !== 'boolean' ? returnValue : msg;
}

function dryBridges(readers: ScriptTestReaders | undefined, skipped: string[]): BridgeDependencies {
  const refuse = (call: string): never => {
    skipped.push(call);
    throw new Error(`${call} was not run: a test run does not send, write or route anything.`);
  };
  return {
    httpFetch: async (url) => refuse(`httpFetch ${url}`),
    dbQuery: async (dataSource) => refuse(`dbQuery on "${dataSource}"`),
    routeMessage: async (channel) => refuse(`routeMessage to "${channel}"`),
    getResource: readers?.getResource ?? (async (name) => refuse(`getResource "${name}"`)),
    collections: {
      find: readers?.collectionFind ?? (async (name) => refuse(`collection "${name}" find`)),
      store: async (name) => refuse(`collection "${name}" store`),
      update: async (name) => refuse(`collection "${name}" update`),
      delete: async (name) => refuse(`collection "${name}" delete`),
    },
  };
}

/** `msg` and `tmp` as the script starts with them, or why it cannot. */
function messages(input: ScriptTestInput, options: DataTypeOptions | undefined): { readonly msg: unknown; readonly tmp: unknown } | { readonly problem: string } {
  const { surface: { dataType, templateContext }, sample, outboundTemplate } = input;
  const notValid = (what: string, type: string, err: unknown): { problem: string } => ({ problem: `${what} is not valid ${type}: ${err instanceof Error ? err.message : String(err)}` });
  let msg: unknown = sample;
  if (dataType !== undefined) {
    try {
      msg = parseForSandbox(sample, dataType, options);
    } catch (err: unknown) {
      // A preprocessor gets it as text, and may repair it.
      if (!PREPROCESSORS.has(templateContext ?? '')) return notValid('The sample', dataType, err);
    }
  }
  if (!outboundTemplate) return { msg, tmp: msg };
  try {
    return { msg, tmp: parseForSandbox(outboundTemplate.content, outboundTemplate.dataType, outboundTemplate.options) };
  } catch (err: unknown) {
    return notValid('The outbound template', outboundTemplate.dataType, err);
  }
}

/** The variable the pipeline would take the message from. */
function builds(input: ScriptTestInput): 'msg' | 'tmp' {
  return input.outboundTemplate ? 'tmp' : 'msg';
}

function scriptBody(input: ScriptTestInput): Result<string> {
  if (input.kind === 'filter') {
    const r = compileFilterRulesToScript([{ enabled: true, type: 'JAVASCRIPT', operator: 'AND', script: input.script }]);
    return r.ok ? { ok: true, value: r.value ?? 'return true;', error: null } : r;
  }
  if (input.kind === 'transformer') {
    const r = compileTransformerStepsToScript([{ enabled: true, type: 'JAVASCRIPT', script: input.script }], input.surface.dataType ?? DATA_TYPE.RAW, builds(input));
    return r.ok ? { ok: true, value: r.value ?? '', error: null } : r;
  }
  return { ok: true, value: input.script, error: null };
}

/** A response transformer's sample stands for a destination's answer, which the pipeline reads with these. */
function sampleOptions(input: ScriptTestInput): DataTypeOptions | undefined {
  return input.surface.templateContext === CODE_TEMPLATE_CONTEXT.DESTINATION_RESPONSE_TRANSFORMER
    ? responseDataTypeOptions(input.dataTypeOptions)
    : input.dataTypeOptions;
}

/** A loop that logs must not send megabytes back to the browser. */
function loggedLines(log: ScriptRunLog): { level: string; message: string }[] {
  const run = log.run();
  if (run === null) return [];
  const lines = run.lines.map(({ level, text }) => ({ level: level as string, message: text }));
  return run.leftOut === 0 ? lines : [...lines, { level: 'INFO', message: `${String(run.leftOut)} more logger lines not shown` }];
}

function errorResult(error: string, started: number, logs: ScriptTestResult['logs'] = [], skipped: readonly string[] = []): ScriptTestResult {
  return {
    outcome: 'error', output: null, returned: null, logs, maps: {}, destinations: null,
    skipped, error, durationMs: Date.now() - started,
  };
}

export async function runScriptTest(input: ScriptTestInput): Promise<Result<ScriptTestResult>> {
  return tryCatch(async (): Promise<ScriptTestResult> => {
    const started = Date.now();
    const dataType = input.surface.dataType;
    const options = sampleOptions(input);

    const given = messages(input, options);
    if ('problem' in given) return errorResult(given.problem, started);

    const body = scriptBody(input);
    if (!body.ok) return errorResult(body.error.message, started);
    const library = templateDeclarations(input.templates, input.surface);
    const compiled = await compileScript(library === '' ? body.value : `${library}\n${body.value}`, { sourcefile: 'test-run.ts' });
    if (!compiled.ok) return errorResult(compiled.error.message, started);

    const destSet = input.surface.destinationSet === true ? new DestinationSet(input.destinations ?? []) : null;
    const base = createSandboxContext(given.msg, input.sample, given.tmp);
    const context: SandboxContext = destSet ? { ...base, extras: { destinationSet: createDestinationSetProxy(destSet) } } : base;

    const skipped: string[] = [];
    const sandbox = new VmSandboxExecutor(dryBridges(input.readers, skipped));
    input.onCompiled?.();
    const log = new ScriptRunLog('Test run');
    const result = await sandbox.execute(compiled.value, context, { timeout: input.timeoutMs, log, builds: builds(input) });
    const logLines = loggedLines(log);
    if (!result.ok) return errorResult(result.error.message, started, logLines, skipped);

    const { returnValue, msg, mapUpdates } = result.value;
    const filter = input.kind === 'filter';
    let output: string | null = null;
    if (!filter && dataType !== undefined) {
      const value = replacement(returnValue, msg);
      const written: TypedText = input.outboundTemplate ?? { content: input.sample, dataType, options };
      output = value == null ? null : serializeFromSandbox(value, written.dataType, written.content, written.options);
    }
    // A script can build a huge message.
    if (output !== null && output.length > MAX_TEST_OUTPUT_CHARS) {
      output = output.slice(0, MAX_TEST_OUTPUT_CHARS);
      logLines.push({ level: 'INFO', message: `Output cut to the first ${String(MAX_TEST_OUTPUT_CHARS)} characters` });
    }
    const returned = returnValue === msg ? null : (scriptReturnText(returnValue) ?? null);
    return {
      outcome: filter ? (returnValue === true ? 'accepted' : 'filtered') : 'completed',
      output,
      // Compiled transformer steps end with `return msg`: that is the output, not a returned value.
      returned: returned === null ? null : returned.slice(0, MAX_TEST_OUTPUT_CHARS),
      logs: logLines,
      maps: Object.fromEntries(Object.entries(mapUpdates).filter(([, entries]) => Object.keys(entries).length > 0)),
      destinations: destSet ? [...destSet.getConnectorNames()] : null,
      skipped,
      error: null,
      durationMs: Date.now() - started,
    };
  });
}
