import { describe, it, expect } from 'vitest';
import type { ChannelExportEntry } from '@galvanigraph/core-models';
import { channelFiles } from '../channel-files.js';
import { gitArchive } from '../git-archive.js';
import { readChannels } from '../read-channels.js';
import { toTar, type ExportedFile } from '../tar.js';
import { destination, entry, rule, step, testCase, transformer, FOLDER } from './support/exported-channel.js';

const TRICKY = ['a', 'a\n', 'a\r\n', 'a\r', 'a\r\nb', 'a\rb\r', '\n', '\r', '\uFEFFx\u2028y\n\n', '<<<<<<<', '/*\nMapping\n=======\n*/\nreturn 1;', 'MSH|^~\\&|\rPID|1\r'];

const FULL = entry({
  description: 'Two\nlines', sourceConnectorType: 'DATABASE', sourceConnectorProperties: { selectQuery: 'SELECT 1\n', updateQuery: '', host: 'db' },
  destinations: [
    destination(1, { connectorType: 'JAVASCRIPT', properties: { script: 'x();\r\n', scriptLanguage: 'TYPESCRIPT' }, responseTransformer: 'log(1);', responseTransformerLanguage: 'TYPESCRIPT' }),
    destination(2, { connectorType: 'HTTP', properties: { url: 'https://lab.example.org', parameters: { file: 'report' }, headers: { file: 'a', lines: 'b' } } }),
  ],
  metadataColumns: [{ name: 'MRN', dataType: 'STRING', mappingExpression: null }],
  filters: [{ connectorId: null, metaDataId: null, rules: [rule('Only A01', 'return true;')] }, { connectorId: null, metaDataId: 1, rules: [rule(null, 'return 1;')] }],
  testCases: [testCase('Admit', { text: 'a\nb\r', list: { lines: ['a\n', 'b'] }, marked: { '=lines': 'a\nb' }, script: { file: 'x' } }), testCase('Refuse')],
  transformers: [{ ...transformer(null, TRICKY.map((script, i) => step(null, script, 'JAVASCRIPT', `key${String(i)}`))), outboundTemplate: 'MSH|^~\\&|\rPID|1\r' }],
});

/** As an import has it: without what belongs to the exporting server. */
function imported(channel: ChannelExportEntry): ChannelExportEntry {
  const own = <T extends object>(parts: readonly T[]): T[] => parts.map((part) => ({ ...part, connectorId: null }));
  const scripts = [...channel.scripts].sort((a, b) => (a.scriptType < b.scriptType ? -1 : 1));
  return { ...channel, revision: 1, scripts, filters: own(channel.filters), transformers: own(channel.transformers) };
}

type Change = (files: readonly ExportedFile[]) => readonly ExportedFile[];

const readChanged = (change: Change, channel = FULL): Promise<readonly ChannelExportEntry[]> => toTar(change(channelFiles(channel))).then(readChannels);

function replaced(path: string, change: (text: string) => string): Change {
  return (files) => files.map((f) => (f.path === `${FOLDER}/${path}` ? { ...f, text: change(f.text) } : f));
}

const jsonWith = (change: (json: Record<string, unknown>) => unknown): Change =>
  replaced('channel.json', (text) => { const json = JSON.parse(text) as Record<string, unknown>; return JSON.stringify(change(json) ?? json); });

describe('reading the files of channels', () => {
  it('gives back exactly what was exported, whatever line ends a script has', async () => {
    const other = entry({ id: '91bd04c7-0000-4000-8000-000000000001', name: 'Other', destinations: [] });
    expect(await readChannels(await gitArchive('channels', [...channelFiles(FULL), ...channelFiles(other)]))).toEqual([imported(FULL), imported(other)]);
  });

  it('leaves alone what other programs put in the folders', async () => {
    const extra = ['.DS_Store', 'README.md', 'source/Thumbs.db'].map((path) => ({ path: `${FOLDER}/${path}`, text: 'x' }));
    expect(await readChanged((files) => [...files, ...extra])).toEqual([imported(FULL)]);
  });

  it('gives a rule, step or destination that was written by hand the same key or id on every server', async () => {
    const byHand = jsonWith((json) => {
      for (const t of json['transformers'] as Record<string, unknown>[]) for (const s of t['steps'] as Record<string, unknown>[]) delete s['key'];
      for (const d of json['destinations'] as Record<string, unknown>[]) delete d['id'];
    });
    const [first] = await readChanged(byHand);
    const keys = first!.transformers[0]!.steps.map((s) => s.key);
    expect(new Set(keys).size).toBe(TRICKY.length);
    expect(keys.every((key) => /^[0-9a-f]{8}$/.test(key ?? ''))).toBe(true);
    expect(new Set(first!.destinations.map((d) => d.id)).size).toBe(2);
    expect(await readChanged(byHand)).toEqual([first]);
  });

  it.each<[string, Change, string]>([
    ['a script that is not in the archive', (files) => files.filter((f) => !f.path.endsWith('only-a01.js')), 'source/filter/only-a01.js is named in the JSON, and is not in the archive'],
    ['a file that nothing names', (files) => [...files, { path: `${FOLDER}/source/filter/new.js`, text: 'x' }], 'names the file source/filter/new.js'],
    ['a folder without its JSON', (files) => [...files, { path: 'channels/other/x.js', text: 'x' }], 'channels/other has no channel.json'],
    ['a file in no folder', (files) => [...files, { path: 'channels/x.js', text: 'x' }], 'channels/x.js is in no folder'],
    ['a merge conflict in a script', replaced('source/filter/only-a01.js', () => '<<<<<<< HEAD\na\n=======\nb\n>>>>>>> x\n'), 'marks of a merge conflict'],
    ['a merge conflict in the JSON', replaced('channel.json', (text) => `<<<<<<< HEAD\n${text}`), 'is not JSON: it has the marks of a merge conflict'],
    ['one of its marks that was left', replaced('source/filter/only-a01.js', () => 'a\n>>>>>>> x\n'), 'marks of a merge conflict'],
    ['another version of the format', jsonWith((json) => ({ ...json, formatVersion: 2 })), 'has the formatVersion 2, and this server reads 1'],
    ['a field that is not known', jsonWith((json) => ({ ...json, pruningEnabledd: true })), 'the field pruningEnabledd'],
    ['a field that is missing', jsonWith((json) => ({ ...json, enabled: undefined })), 'enabled'],
    ['a TypeScript file for a script in JavaScript', jsonWith((json) => { (json['scripts'] as Record<string, unknown>[])[1]!['language'] = 'TYPESCRIPT'; }), 'whose files end with .ts'],
    ['a test case that cannot be read', replaced('cases/admit.json', (text) => text.replace('PROCESSED', 'PROCESED')), 'cases/admit.json cannot be used'],
    ['a field of a test case that is not known', replaced('cases/admit.json', (text) => text.replace('"description"', '"descripton"')), 'cases/admit.json cannot be used'],
    ['a test case that is not in the archive', (files) => files.filter((f) => !f.path.endsWith('admit.json')), 'cases/admit.json is named in the JSON, and is not in the archive'],
    ['a test case that nothing names', (files) => [...files, { path: `${FOLDER}/cases/new.json`, text: '{}' }], 'names the file cases/new.json'],
    ['a merge conflict in a test case', replaced('cases/admit.json', (text) => `<<<<<<< HEAD\n${text}`), 'cases/admit.json is not JSON: it has the marks of a merge conflict'],
    ['a folder that was copied', (files) => [...files, ...files.map((f) => ({ ...f, path: f.path.replace(FOLDER, 'channels/copy') }))], 'have the same channel id'],
  ])('refuses %s, and says where', async (_what, change, reason) => {
    await expect(readChanged(change)).rejects.toThrow(reason);
  });

  it('reads a JSON that an editor saved with a byte order mark', async () => {
    expect(await readChanged(replaced('channel.json', (text) => String.fromCharCode(0xfeff) + text))).toEqual(await readChanged((files) => files));
  });

  it('refuses two channels with one destination id', async () => {
    const copy = entry({ id: '91bd04c7-0000-4000-8000-000000000001' });
    await expect(readChannels(await gitArchive('channels', [...channelFiles(entry()), ...channelFiles(copy)]))).rejects.toThrow('have the same destination id');
  });
});
