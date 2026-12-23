import { describe, it, expect, vi } from 'vitest';
import ts from 'typescript';
import {
  scriptDeclarations, scriptSurfaceKey, templateDeclarations, type ScriptSurface, type TemplateSource,
} from '../sandbox-declarations.js';
import { SCRIPT_COMPILER_OPTIONS, wrapScriptBody } from '../script-check.js';

// Each check builds a real TypeScript program: about a second alone, several under
// the gate's coverage and parallel workers, so the 5 s default is too short.
vi.setConfig({ testTimeout: 30_000 });

const libCache = new Map<string, ts.SourceFile | undefined>();

function cachedLib(
  name: string, lang: ts.ScriptTarget | ts.CreateSourceFileOptions, read: (n: string, l: ts.ScriptTarget | ts.CreateSourceFileOptions) => ts.SourceFile | undefined,
): ts.SourceFile | undefined {
  if (!libCache.has(name)) libCache.set(name, read(name, lang));
  return libCache.get(name);
}

function check(script: string | readonly string[], surface: ScriptSurface, templates: readonly TemplateSource[] = []): string[] {
  const scripts = typeof script === 'string' ? [script] : script;
  const files: Record<string, string> = {
    '/sandbox.d.ts': scriptDeclarations(surface),
    '/templates.d.ts': templateDeclarations(templates, surface),
  };
  scripts.forEach((s, i) => { files[i === 0 ? '/script.ts' : `/script${String(i)}.ts`] = wrapScriptBody(s); });
  const options: ts.CompilerOptions = { ...SCRIPT_COMPILER_OPTIONS, lib: ['lib.es2022.d.ts'] } as ts.CompilerOptions;
  const host = ts.createCompilerHost(options);
  const readLib = host.getSourceFile.bind(host);
  host.getSourceFile = (name, lang): ts.SourceFile | undefined =>
    files[name] === undefined ? cachedLib(name, lang, readLib) : ts.createSourceFile(name, files[name], lang, true);
  host.fileExists = (name): boolean => files[name] !== undefined || ts.sys.fileExists(name);
  const program = ts.createProgram(Object.keys(files), options, host);
  return ts.getPreEmitDiagnostics(program)
    .filter((d) => !d.file?.fileName.endsWith('.d.ts'))
    .map((d) => `${d.file?.fileName ?? ''}: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`);
}

describe('scriptDeclarations', () => {
  it('compiles cleanly for every data type', () => {
    for (const dataType of ['HL7V2', 'X12', 'JSON', 'XML', 'DELIMITED', 'RAW', undefined]) {
      expect(check('', { dataType, destinationSet: true }), String(dataType)).toEqual([]);
    }
  });

  it('types msg as the HL7 proxy in an HL7 v2 channel, with top-level return and await allowed', () => {
    expect(check("const mrn: string | undefined = msg.get('PID.3.1');\nawait getResource('x');\nreturn mrn;", { dataType: 'HL7V2' })).toEqual([]);
    expect(check("msg.gett('PID.3.1');", { dataType: 'HL7V2' })).toEqual([
      "/script.ts: Property 'gett' does not exist on type 'Hl7MessageProxy'. Did you mean 'get'?",
    ]);
  });

  it('types msg as text for pass-through data types and rows for delimited', () => {
    expect(check('const s: string = msg.toUpperCase();', { dataType: 'RAW' })).toEqual([]);
    expect(check('const first: string | undefined = msg[0]?.["name"];', { dataType: 'DELIMITED' })).toEqual([]);
  });

  it('types tmp as the outbound template, and as msg without one', () => {
    const surface = { dataType: 'RAW', outboundDataType: 'HL7V2' };
    expect(check("tmp.set('PID.3', msg.trim());", surface)).toEqual([]);
    expect(check('tmp.trim();', surface)).toHaveLength(1);
    expect(check('const text: string = tmp;', { dataType: 'HL7V2', outboundDataType: 'RAW' })).toEqual([]);
    expect(check('const text: string = tmp;', { dataType: 'HL7V2' })).toHaveLength(1);
    expect(check('const text: string = msg;', { dataType: 'HL7V2', outboundDataType: 'RAW' })).toHaveLength(1);
  });

  it('leaves msg loosely typed when the script runs for channels of any data type (global scripts)', () => {
    // msg is each channel's own parsed message there; unknown refused even msg.get().
    expect(check("const id = msg.get('PID.3');", {})).toEqual([]);
  });

  it('declares no msg, tmp or rawData for a script that runs without a message (deploy, undeploy)', () => {
    expect(check('parseHL7(rawData);', { message: false })).toEqual(["/script.ts: Cannot find name 'rawData'."]);
    expect(check("msg.get('PID.3');", { message: false })).toEqual(["/script.ts: Cannot find name 'msg'."]);
    // #206: also in a returned expression.
    expect(check("return [msg.get('PID.3')];", { message: false })).toEqual(["/script.ts: Cannot find name 'msg'."]);
    expect(check("logger.info('deployed'); channelMap['x'] = 1;", { message: false })).toEqual([]);
  });

  it('accepts what the runtime gives: channel identity in deploy scripts, any value to logger, the full routeMessage result', () => {
    expect(check('logger.info(`${channelName} (${channelId}) deployed`);', { message: false })).toEqual([]);
    expect(check('logger.info(42); logger.warn({ a: 1 });', { dataType: 'HL7V2' })).toEqual([]);
    expect(check("const r = await routeMessage('Archive', rawData);\nif (r.filtered) logger.info(r.messageId);", { dataType: 'HL7V2' })).toEqual([]);
    expect(check("const r = await routeMessage('Archive', rawData);\nif (!r.success) throw new Error(r.error);", { dataType: 'HL7V2' })).toEqual([]);
  });

  // #200
  it('declares connectorMessage and the channel identity for a JavaScript destination script only', () => {
    const script = "logger.info(`${channelName}: message ${String(connectorMessage.messageId)} to ${String(connectorMessage.metaDataId)}`);\nreturn msg.get('MSH.10');";
    expect(check(script, { dataType: 'HL7V2', connectorMessage: true })).toEqual([]);
    expect(check('const n: string = connectorMessage.messageId;', { dataType: 'HL7V2', connectorMessage: true }))
      .toEqual(["/script.ts: Type 'number' is not assignable to type 'string'."]);
    expect(check('logger.info(connectorMessage.content);', { dataType: 'HL7V2' })).toEqual(["/script.ts: Cannot find name 'connectorMessage'. Did you mean 'connectorMap'?"]);
  });

  it('takes a list in contains too, and the routing example of the scripting page', () => {
    const script = "const path = String($s('contextPath')); if (destinationSet.contains([path, 2])) { destinationSet.removeAllExcept(path); } else { destinationSet.removeAll(); }";
    expect(check(script, { dataType: 'HL7V2', destinationSet: true })).toEqual([]);
  });

  it('declares destinationSet only for source filters and transformers', () => {
    expect(check("destinationSet.remove('To EHR');", { dataType: 'HL7V2', destinationSet: true })).toEqual([]);
    expect(check("destinationSet.remove('To EHR');", { dataType: 'HL7V2' })).toEqual(["/script.ts: Cannot find name 'destinationSet'."]);
  });

  it('reports a wrong argument type against a sandbox function', () => {
    expect(check("const n: number = '6661';\nlogger.inf('x');", {})).toEqual([
      "/script.ts: Type 'string' is not assignable to type 'number'.",
      "/script.ts: Property 'inf' does not exist on type 'SandboxLogger'. Did you mean 'info'?",
    ]);
  });

  it('keeps two separate scripts that declare the same name from colliding', () => {
    // Filter rules and scripts in other editors are separate modules. Transformer
    // steps are not: they run as one body, and deploy checks them joined.
    const both = ['const hl7 = parseHL7(rawData);', 'const hl7 = parseHL7(rawData);'];
    expect(check(both, { dataType: 'HL7V2' })).toEqual([]);
  });

  it('keeps two wrapped scripts from clashing, which needs every script to be a module', () => {
    // The editor keeps one wrapped model per editor in one TypeScript project (D-297);
    // without Force the wrappers' shared name clashes in the global scope (TS2393).
    expect(SCRIPT_COMPILER_OPTIONS.moduleDetection).toBe(ts.ModuleDetectionKind.Force);
    expect(check(['return 1;', 'return 2;'], {})).toEqual([]);
  });
});

describe('templateDeclarations', () => {
  const getPatientName: TemplateSource = {
    type: 'FUNCTION',
    contexts: ['SOURCE_FILTER_TRANSFORMER'],
    code: '/** Formats PID-5. */\nfunction getPatientName(raw) {\n  const hl7 = parseHL7(raw);\n  return hl7.get("PID.5.1") + ", " + hl7.get("PID.5.2");\n}',
  };
  const filter: ScriptSurface = { dataType: 'HL7V2', templateContext: 'SOURCE_FILTER_TRANSFORMER' };

  it('lets a script call a template enabled for its context, with its inferred return type', () => {
    expect(check('const name: string = getPatientName(rawData);', filter, [getPatientName])).toEqual([]);
    expect(check('const n: number = getPatientName(rawData);', filter, [getPatientName])).toEqual([
      "/script.ts: Type 'string' is not assignable to type 'number'.",
    ]);
  });

  it('drops the hyphen after a template @param name, which completion shows as "— -"', () => {
    const doc: TemplateSource = { ...getPatientName, code: '/**\n * @param raw - the raw message\n */\nfunction f(raw: string): string { return raw; }' };
    expect(templateDeclarations([doc], filter)).toContain('@param raw the raw message');
  });

  it('hides templates not enabled for the script context, as the engine does', () => {
    const deploy: ScriptSurface = { templateContext: 'CHANNEL_DEPLOY' };
    expect(check('getPatientName(rawData);', deploy, [getPatientName])).toEqual(["/script.ts: Cannot find name 'getPatientName'."]);
    expect(templateDeclarations([getPatientName], {})).toBe('');
  });

  it('skips CODE_BLOCK templates, which the engine does not prepend', () => {
    expect(templateDeclarations([{ ...getPatientName, type: 'CODE_BLOCK' }], filter)).toBe('');
  });
});

describe('scriptSurfaceKey', () => {
  it('differs when the data type or destinationSet differs', () => {
    const keys = new Set([
      scriptSurfaceKey({}), scriptSurfaceKey({ dataType: 'HL7V2' }),
      scriptSurfaceKey({ dataType: 'HL7V2', destinationSet: true }), scriptSurfaceKey({ dataType: 'JSON' }),
      scriptSurfaceKey({ message: false }), scriptSurfaceKey({ dataType: 'HL7V2', connectorMessage: true }),
      scriptSurfaceKey({ dataType: 'HL7V2', outboundDataType: 'JSON' }),
    ]);
    expect(keys.size).toBe(7);
  });
});
