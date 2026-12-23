import { describe, it, expect } from 'vitest';
import type { ChannelExportEntry, ImportedTestCase } from '@galvanigraph/core-models';
import { channelFiles } from '../channel-files.js';
import { toTar, type ExportedFile } from '../tar.js';

type Step = ChannelExportEntry['transformers'][number]['steps'][number];
type Rule = ChannelExportEntry['filters'][number]['rules'][number];

const ID = '3f2a9c1e-0000-4000-8000-000000000001';
const FOLDER = 'channels/adt-inbound-3f2a9c1e';

function step(name: string | null, script: string | null, language: Step['language'] = 'JAVASCRIPT', key = '7be01c44'): Step {
  return { key, enabled: true, name, type: 'JAVASCRIPT', script, language, sourceField: null, targetField: null, defaultValue: null, targetMap: null, replacements: null };
}

function rule(name: string | null, script: string | null): Rule {
  return { key: 'aaaa1111', enabled: true, name, operator: 'AND', type: 'JAVASCRIPT', script, language: 'JAVASCRIPT', field: null, condition: null, values: null };
}

function transformer(metaDataId: number | null, steps: readonly Step[]): ChannelExportEntry['transformers'][number] {
  return {
    connectorId: metaDataId === null ? null : `row-${String(metaDataId)}`, metaDataId,
    inboundDataType: 'HL7V2', outboundDataType: 'HL7V2', inboundProperties: {}, outboundProperties: {},
    inboundTemplate: null, outboundTemplate: null, steps: [...steps],
  };
}

function destination(metaDataId: number, over: Partial<ChannelExportEntry['destinations'][number]> = {}): ChannelExportEntry['destinations'][number] {
  return {
    id: `3f2a9c1e-0000-4000-8000-00000000010${String(metaDataId)}`, metaDataId, name: `Destination ${String(metaDataId)}`, enabled: true,
    connectorType: 'FILE', properties: { directory: '/out' }, queueMode: 'NEVER', retryCount: 0, retryIntervalMs: 10_000,
    rotateQueue: false, queueThreadCount: 1, waitForPrevious: false, responseTransformer: null, responseTransformerLanguage: 'JAVASCRIPT', ...over,
  };
}

function entry(over: Partial<ChannelExportEntry> = {}): ChannelExportEntry {
  return {
    id: ID, name: 'ADT Inbound', description: '', enabled: false, revision: 7,
    inboundDataType: 'HL7V2', outboundDataType: 'HL7V2', sourceConnectorType: 'TCP_MLLP', sourceConnectorProperties: { port: 6661, host: '0.0.0.0' },
    responseMode: 'AUTO_AFTER_DESTINATIONS', responseConnectorName: null, initialState: 'STOPPED', messageStorageMode: 'DEVELOPMENT',
    nextMetaDataId: 3, encryptData: false, removeContentOnCompletion: false, removeAttachmentsOnCompletion: false,
    pruningEnabled: false, pruningMaxAgeDays: null, pruningArchiveEnabled: false, scriptTimeoutSeconds: 30,
    scripts: [{ scriptType: 'PREPROCESSOR', script: 'return message;\n', language: 'JAVASCRIPT' }, { scriptType: 'DEPLOY', script: '', language: 'JAVASCRIPT' }],
    destinations: [destination(1), destination(2)], metadataColumns: [], filters: [], transformers: [],
    ...over,
  };
}

function textOf(files: readonly ExportedFile[], path: string): string | undefined {
  return files.find((f) => f.path === `${FOLDER}/${path}`)?.text;
}

function reversed<T>(items: readonly T[]): T[] {
  return [...items].reverse();
}

function pathsOf(files: readonly ExportedFile[]): readonly string[] {
  return files.map((f) => f.path.slice(FOLDER.length + 1));
}

function jsonOf(files: readonly ExportedFile[]): Record<string, unknown> {
  return JSON.parse(textOf(files, 'channel.json') ?? '') as Record<string, unknown>;
}

const testCase = (name: string, input = 'MSH|a\rPID|b\r'): ImportedTestCase => ({
  name, description: '',
  case: { input, time: '2026-12-01T10:00:00Z', sourceMap: {}, maps: { global: {}, globalChannel: {}, configuration: {} }, answers: [], calls: [] },
  expected: { outcome: 'PROCESSED' },
});

describe('the test cases of a channel as files', () => {
  it('have one each, named in channel.json, with the lines of a message apart', () => {
    const files = channelFiles(entry({ testCases: [testCase('Refuse a B01'), testCase('Admit')] }));
    expect(jsonOf(files)['testCases']).toEqual([{ file: 'cases/admit.json' }, { file: 'cases/refuse-a-b01.json' }]);
    expect(JSON.parse(textOf(files, 'cases/admit.json')!)).toEqual({ ...testCase('Admit'), case: { ...testCase('Admit').case, input: { lines: ['MSH|a\r', 'PID|b\r'] } } });
  });

  it('keep each its own file when one with nearly the same name is added or their order changes', () => {
    const casesOf = (testCases: ImportedTestCase[]): readonly ExportedFile[] => channelFiles(entry({ testCases })).filter((f) => f.path.includes('/cases/'));
    const cases = [testCase('Admit'), testCase('admit!'), testCase('?')];
    const before = casesOf(cases);
    expect(new Set(before.map((f) => f.path)).size).toBe(3);
    expect(casesOf([testCase('ADMIT'), ...reversed(cases)])).toEqual(expect.arrayContaining([...before]));
  });

  it('tell an object that has only a list named lines from a text of several lines', () => {
    const { case: given, ...rest } = testCase('Admit');
    const written = (value: unknown): unknown => {
      const files = channelFiles(entry({ testCases: [{ ...rest, case: { ...given, sourceMap: { value } } }] }));
      return (JSON.parse(textOf(files, 'cases/admit.json')!) as { case: { sourceMap: { value: unknown } } }).case.sourceMap.value;
    };
    expect(written('a\nb')).toEqual({ lines: ['a\n', 'b'] });
    expect(written({ lines: ['a\n', 'b'] })).toEqual({ '=lines': ['a\n', 'b'] });
    expect(written({ '=lines': 'a\nb' })).toEqual({ '==lines': { lines: ['a\n', 'b'] } });
    expect(written({ lines: [], more: 1 })).toEqual({ lines: [], more: 1 });
  });

  it('are an empty list when there are none, which is not the same as no list', () => {
    expect(jsonOf(channelFiles(entry({ testCases: [] })))['testCases']).toEqual([]);
    expect(jsonOf(channelFiles(entry()))).not.toHaveProperty('testCases');
  });
});

describe('a channel as files', () => {
  it('puts each script in a file of its own, and says in channel.json where it is', () => {
    const files = channelFiles(entry({
      sourceConnectorType: 'JAVASCRIPT', sourceConnectorProperties: { script: 'return [];', scriptLanguage: 'TYPESCRIPT' },
      destinations: [
        destination(1, { responseTransformer: 'log(1);' }),
        destination(2, { connectorType: 'DATABASE', properties: { query: 'SELECT 1', host: 'db' } }),
      ],
      filters: [{ connectorId: null, metaDataId: null, rules: [rule('Only A01', 'return true;')] }],
      transformers: [transformer(null, [step('Map patient', 'msg.a = 1;', 'TYPESCRIPT')]), transformer(1, [step('Build ORU', 'msg.b = 2;')])],
    }));

    expect([...pathsOf(files)].sort()).toEqual([
      'channel.json',
      'destinations/1/response-transformer.js',
      'destinations/1/transformer/build-oru.js',
      'destinations/2/query.sql',
      'scripts/preprocessor.js',
      'source/filter/only-a01.js',
      'source/script.ts',
      'source/transformer/map-patient.ts',
    ]);
    expect(textOf(files, 'source/transformer/map-patient.ts')).toBe('msg.a = 1;\n');
    expect(jsonOf(files)).toMatchObject({
      sourceConnectorProperties: { script: { file: 'source/script.ts' } },
      transformers: [{ steps: [{ script: { file: 'source/transformer/map-patient.ts' } }] }, { steps: [{ script: { file: 'destinations/1/transformer/build-oru.js' } }] }],
    });
  });

  it('has the fields of version 1; one added later is written only when it differs from its default, or each repository changes with the server (D-622)', () => {
    const files = channelFiles(entry({
      metadataColumns: [{ name: 'MRN', dataType: 'STRING', mappingExpression: null }],
      filters: [{ connectorId: null, metaDataId: null, rules: [rule('A', 'return true;')] }],
      transformers: [transformer(1, [step('B', 'x();')])],
      testCases: [testCase('Admit')],
    }));
    const json = jsonOf(files);
    const testFile = JSON.parse(textOf(files, 'cases/admit.json')!) as { case: { maps: object } };
    const first = (list: unknown): Record<string, unknown> => (list as Record<string, unknown>[])[0]!;
    const [scripts, column, filter, target, transform] = [json['scripts'], json['metadataColumns'], json['filters'], json['destinations'], json['transformers']].map(first);
    const fields = [json, scripts, column, filter, first(filter!['rules']), target, transform, first(transform!['steps']), testFile, testFile.case, testFile.case.maps].map((o) => Object.keys(o!).join(' '));
    expect(fields).toMatchInlineSnapshot(`
      [
        "description destinations enabled encryptData filters formatVersion id inboundDataType initialState messageStorageMode metadataColumns name nextMetaDataId outboundDataType pruningArchiveEnabled pruningEnabled pruningMaxAgeDays removeAttachmentsOnCompletion removeContentOnCompletion responseConnectorName responseMode scriptTimeoutSeconds scripts sourceConnectorProperties sourceConnectorType testCases transformers",
        "language script scriptType",
        "dataType mappingExpression name",
        "metaDataId rules",
        "condition enabled field key language name operator script type values",
        "connectorType enabled id metaDataId name properties queueMode queueThreadCount responseTransformer responseTransformerLanguage retryCount retryIntervalMs rotateQueue waitForPrevious",
        "inboundDataType inboundProperties inboundTemplate metaDataId outboundDataType outboundProperties outboundTemplate steps",
        "defaultValue enabled key language name replacements script sourceField targetField targetMap type",
        "case description expected name",
        "answers calls input maps sourceMap time",
        "configuration global globalChannel",
      ]
    `);
  });

  it('gives a script in a language it does not know the name of a JavaScript file', () => {
    const paths = pathsOf(channelFiles(entry({ sourceConnectorType: 'JAVASCRIPT', sourceConnectorProperties: { script: 'x();', scriptLanguage: 'constructor' } })));
    expect(paths).toContain('source/script.js');
  });

  it('leaves out what belongs to one server or one moment', () => {
    const files = channelFiles(entry({ transformers: [transformer(1, [])] }));
    const text = textOf(files, 'channel.json') ?? '';
    expect(text).not.toContain('revision');
    expect(text).not.toContain('connectorId');
    expect(text).toContain('"formatVersion": 1');
  });

  it('keeps an empty script in the JSON, and makes no file for it', () => {
    const files = channelFiles(entry());
    expect(pathsOf(files)).toEqual(['channel.json', 'scripts/preprocessor.js']);
    expect(jsonOf(files)['scripts']).toMatchObject([{ scriptType: 'DEPLOY', script: '' }, { scriptType: 'PREPROCESSOR' }]);
  });

  it('gives the same bytes whatever order the database returned rows and keys in', async () => {
    const columns = [{ name: 'mrn', dataType: 'STRING', mappingExpression: null }, { name: 'Account', dataType: 'STRING', mappingExpression: null }];
    const one = entry({
      metadataColumns: columns,
      sourceConnectorProperties: { port: 6661, tls: { a: 1, b: 2 } },
      filters: [{ connectorId: 'x', metaDataId: 2, rules: [] }, { connectorId: null, metaDataId: null, rules: [rule('a', 'return 1;')] }],
      transformers: [transformer(2, [step('x', '1;')]), transformer(null, [step('y', '2;')])],
    });
    const other = entry({
      revision: 900,
      metadataColumns: reversed(columns), scripts: reversed(one.scripts),
      sourceConnectorProperties: { tls: { b: 2, a: 1 }, port: 6661 },
      filters: reversed(one.filters).map((f) => ({ ...f, connectorId: f.connectorId === null ? null : 'another row' })),
      transformers: reversed(one.transformers),
    });
    expect((await toTar(channelFiles(one))).equals(await toTar(channelFiles(other)))).toBe(true);
  });

  it('changes one file when one line of a script changes', () => {
    const before = channelFiles(entry({ transformers: [transformer(1, [step('Map', 'a;\nb;\nc;'), step('Send', 'd;')])] }));
    const after = channelFiles(entry({ transformers: [transformer(1, [step('Map', 'a;\nB;\nc;'), step('Send', 'd;')])] }));
    const changed = after.filter((f) => before.find((b) => b.path === f.path)?.text !== f.text);
    expect(changed).toEqual([{ path: `${FOLDER}/destinations/1/transformer/map.js`, text: 'a;\nB;\nc;\n' }]);
  });

  it('renames no file when a step goes in before the others', () => {
    const steps = [step('Map', 'a;'), step('Send', 'b;')];
    const before = pathsOf(channelFiles(entry({ transformers: [transformer(1, steps)] })));
    const after = pathsOf(channelFiles(entry({ transformers: [transformer(1, [step('Check', 'c;'), ...steps])] })));
    expect(after.filter((p) => !before.includes(p))).toEqual(['destinations/1/transformer/check.js']);
    expect(before.every((p) => after.includes(p))).toBe(true);
  });

  it('names a step that has no name, or shares it, by its key', () => {
    const steps = [
      step('Map', '1;', 'JAVASCRIPT', 'k1'), step('map', '2;', 'JAVASCRIPT', 'k2'), step('Map 2', '3;', 'JAVASCRIPT', 'k3'),
      step(null, '4;', 'JAVASCRIPT', 'k4'), step('日本', '5;', 'JAVASCRIPT', 'k5'), step('aux', '6;', 'JAVASCRIPT', 'k6'),
    ];
    const namesOf = (list: readonly Step[]): Record<string, string> => Object.fromEntries(
      channelFiles(entry({ transformers: [transformer(null, list)] }))
        .filter((f) => f.path.includes('/transformer/')).map((f) => [f.path.split('/').at(-1), f.text]),
    );
    const names = { 'map-k1.js': '1;\n', 'map-k2.js': '2;\n', 'map-2.js': '3;\n', 'step-k4.js': '4;\n', 'step-k5.js': '5;\n', 'aux-k6.js': '6;\n' };
    expect(namesOf(steps)).toEqual(names);
    expect(namesOf(reversed(steps))).toEqual(names);
  });

  it('loses no script when two steps have one name and one key', () => {
    const files = channelFiles(entry({ transformers: [transformer(null, [step('Map', '1;'), step('Map', '2;')])] }));
    expect(textOf(files, 'source/transformer/map-7be01c44.js')).toBe('1;\n');
    expect(textOf(files, 'source/transformer/map-7be01c44-2.js')).toBe('2;\n');
  });

  it.each([
    ['a;', 'a;\n'], ['a;\n', 'a;\n\n'], ['a;\r\nb;', 'a;\r\nb;\r\n'], ['a;\r', 'a;\r\r\n'], ['\n', '\n\n'], ['\uFEFFé', '\uFEFFé\n'],
  ])('ends the file of %j with one line end more than the script has', (script, text) => {
    const written = textOf(channelFiles(entry({ transformers: [transformer(null, [step('x', script)])] })), 'source/transformer/x.js');
    expect(written).toBe(text);
    expect(written?.replace(/\r?\n$/, '')).toBe(script);
  });

  it.each([
    ['MSH|a\rPID|b\r', ['MSH|a\r', 'PID|b\r']], ['a\r\nb\n\nc', ['a\r\n', 'b\n', '\n', 'c']], ['\n\r', ['\n', '\r']],
    ['one\n', null], ['one', null], ['', null],
  ])('writes the text %j line by line', (text, lines) => {
    const template = { ...transformer(null, []), inboundTemplate: text };
    const written = jsonOf(channelFiles(entry({ transformers: [template] })));
    expect(written).toMatchObject({ transformers: [{ inboundTemplate: lines === null ? text : { lines } }] });
    if (lines) expect(lines.join('')).toBe(text);
  });

  it.each([
    ['../../etc/passwd', 'etc-passwd'], ['CON', 'con'], ['Señor Ünïcode', 'senor-unicode'], ['日本語', 'channel'],
    ['a'.repeat(200), 'a'.repeat(50)], [`${'a'.repeat(49)} b`, 'a'.repeat(49)], ['...', 'channel'],
  ])('names the folder of %j safely', (name, folder) => {
    expect(channelFiles(entry({ name }))[0]?.path).toBe(`channels/${folder}-3f2a9c1e/channel.json`);
  });
});
