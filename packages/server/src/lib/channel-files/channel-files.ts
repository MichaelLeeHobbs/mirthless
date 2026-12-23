// A channel as files for Git (D-622): `channel.json`, and one file per script and per test case.

import { createHash } from 'node:crypto';
import type { ChannelExportEntry, ImportedTestCase } from '@galvanigraph/core-models';
import { byText } from './by-text.js';
import { fileNamesOf, folderNameOf, plainName } from './file-names.js';
import { FORMAT_VERSION, ScriptFiles, type FileRef } from './script-files.js';
import { stableJson } from './stable-json.js';
import type { ExportedFile } from './tar.js';

type Properties = Readonly<Record<string, unknown>>;

/** The settings of a connector that are code, with the name of the file each goes in. */
const CODE_SETTINGS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  JAVASCRIPT: { script: 'script' },
  DATABASE: { selectQuery: 'select-query', updateQuery: 'update-query', query: 'query' },
};

interface CodeSettings {
  /** The name of the file, without its extension, by the setting. */
  readonly names: ReadonlyMap<string, string>;
  readonly language: unknown;
}

export function codeSettingsOf(connectorType: string, properties: Properties): CodeSettings {
  return {
    names: new Map(Object.entries(CODE_SETTINGS[connectorType] ?? {})),
    language: connectorType === 'DATABASE' ? 'SQL' : properties['scriptLanguage'],
  };
}

interface Connector {
  readonly metaDataId?: number | null | undefined;
}

function folderOf({ metaDataId }: Connector): string {
  return metaDataId === null || metaDataId === undefined ? 'source' : `destinations/${String(metaDataId)}`;
}

/** The source first. Two for one connector go by what they hold: their rows have no order of their own. */
function byConnector<T extends Connector>(parts: readonly T[]): readonly T[] {
  return [...byText(parts, stableJson)].sort((a, b) => (a.metaDataId ?? 0) - (b.metaDataId ?? 0));
}

function propertyFiles(files: ScriptFiles, folder: string, connectorType: string, properties: Properties): Properties {
  const { names, language } = codeSettingsOf(connectorType, properties);
  return Object.fromEntries(Object.entries(properties).map(([key, value]) => {
    const name = names.get(key);
    return [key, name !== undefined && typeof value === 'string' ? files.put(`${folder}/${name}`, language, value) : value];
  }));
}

interface Part {
  readonly key?: string | undefined;
  readonly name: string | null;
  readonly script: string | null;
  readonly language?: string | undefined;
}

function partFiles<T extends Part>(files: ScriptFiles, folder: string, parts: readonly T[], fallback: string): readonly object[] {
  const names = fileNamesOf(parts.map(({ name, key }) => ({ name, key: key ?? '' })), fallback);
  return parts.map((part, i) => ({ ...part, script: files.put(`${folder}/${names[i] ?? fallback}`, part.language, part.script) }));
}

/** By name, which no two cases of a channel share. An id would differ on each server. */
function caseFiles(files: ScriptFiles, cases: readonly ImportedTestCase[]): readonly FileRef[] {
  const named = byText(cases, (c) => c.name).map((testCase) => ({ name: testCase.name, key: createHash('sha256').update(testCase.name).digest('hex'), testCase }));
  const names = fileNamesOf(named, 'case');
  return named.map(({ testCase }, i) => files.putJson(`cases/${names[i] ?? 'case'}`, testCase));
}

function withoutRowId<T extends { readonly connectorId: string | null }>({ connectorId: _connectorId, ...part }: T): Omit<T, 'connectorId'> {
  return part;
}

function channelJson(entry: ChannelExportEntry, files: ScriptFiles): object {
  const { revision: _revision, ...settings } = entry;
  return {
    ...settings,
    formatVersion: FORMAT_VERSION,
    scripts: byText(entry.scripts, (s) => s.scriptType)
      .map((s) => ({ ...s, script: files.put(`scripts/${plainName(s.scriptType) || 'script'}`, s.language, s.script) })),
    sourceConnectorProperties: propertyFiles(files, 'source', entry.sourceConnectorType, entry.sourceConnectorProperties),
    destinations: entry.destinations.map((d) => ({
      ...d,
      properties: propertyFiles(files, folderOf(d), d.connectorType, d.properties),
      responseTransformer: files.put(`${folderOf(d)}/response-transformer`, d.responseTransformerLanguage, d.responseTransformer),
    })),
    metadataColumns: byText(entry.metadataColumns, (c) => c.name),
    filters: byConnector(entry.filters.map(withoutRowId))
      .map((filter) => ({ ...filter, rules: partFiles(files, `${folderOf(filter)}/filter`, filter.rules, 'rule') })),
    transformers: byConnector(entry.transformers.map(withoutRowId))
      .map((transformer) => ({ ...transformer, steps: partFiles(files, `${folderOf(transformer)}/transformer`, transformer.steps, 'step') })),
    ...(entry.testCases === undefined ? {} : { testCases: caseFiles(files, entry.testCases as readonly ImportedTestCase[]) }),
  };
}

/** The entry's credentials must be masked already, as an export's are. */
export function channelFiles(entry: ChannelExportEntry): readonly ExportedFile[] {
  const scripts = new ScriptFiles();
  const json = channelJson(entry, scripts);
  return scripts.in(`channels/${folderNameOf(entry.name, entry.id, 'channel')}`, 'channel.json', json);
}
