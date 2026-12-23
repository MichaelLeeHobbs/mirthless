// The channels of an export for Git (D-622), as the JSON export has them.

import { createHash } from 'node:crypto';
import { channelExportEntrySchema, importedTestCaseSchema, type ChannelExportEntry } from '@galvanigraph/core-models';
import { isPlainObject } from '@galvanigraph/core-util';
import { codeSettingsOf } from './channel-files.js';
import { readArchive } from './read-archive.js';
import { assertOnce, each, foldersOf, parsedAs, readFolder, type Json, type ScriptReader } from './read-json.js';

function hashOf(...parts: readonly string[]): string {
  return createHash('sha256').update(parts.join('\0')).digest('hex');
}

/** A UUID of version 8, which is for ids that are made in a way of one's own (RFC 9562). */
function uuidOf(seed: string): string {
  const hex = hashOf(seed);
  return [hex.slice(0, 8), hex.slice(8, 12), `8${hex.slice(13, 16)}`, `8${hex.slice(17, 20)}`, hex.slice(20, 32)].join('-');
}

/**
 * A rule or step that somebody wrote by hand has no key. It gets one from the file, and not from
 * chance, so that each server that imports the file has the same and exports it the same.
 */
function keysOf(parts: unknown, seed: string): (index: number) => string {
  const taken = new Set(Array.isArray(parts) ? parts.map((part: unknown) => (isPlainObject(part) ? part['key'] : undefined)) : []);
  return (index) => {
    let key = hashOf(seed, String(index)).slice(0, 8);
    for (let n = 1; taken.has(key); n++) key = hashOf(seed, String(index), String(n)).slice(0, 8);
    taken.add(key);
    return key;
  };
}

function withParts(connector: Json, list: 'rules' | 'steps', channelId: string, scripts: ScriptReader): Json {
  const parts = connector[list];
  const newKey = keysOf(parts, `${channelId}/${list}/${String(connector['metaDataId'] ?? 'source')}`);
  return {
    connectorId: null, ...connector,
    [list]: each(parts, (part, i) => ({ ...part, key: part['key'] ?? newKey(i), script: scripts.text(part['script'], part['language']) })),
  };
}

function withCode(connectorType: unknown, properties: unknown, scripts: ScriptReader): unknown {
  if (!isPlainObject(properties)) return properties;
  const { names, language } = codeSettingsOf(String(connectorType), properties);
  return Object.fromEntries(Object.entries(properties).map(([key, value]) => [key, names.has(key) ? scripts.text(value, language) : value]));
}

function entryJson(json: Json, scripts: ScriptReader): Json {
  const id = String(json['id']);
  return {
    revision: 1, ...json,
    scripts: each(json['scripts'], (s) => ({ ...s, script: scripts.text(s['script'], s['language']) })),
    sourceConnectorProperties: withCode(json['sourceConnectorType'], json['sourceConnectorProperties'], scripts),
    destinations: each(json['destinations'], (d) => ({
      id: uuidOf(`${id}/${String(d['metaDataId'])}`), ...d,
      properties: withCode(d['connectorType'], d['properties'], scripts),
      responseTransformer: scripts.text(d['responseTransformer'], d['responseTransformerLanguage']),
    })),
    filters: each(json['filters'], (f) => withParts(f, 'rules', id, scripts)),
    transformers: each(json['transformers'], (t) => withParts(t, 'steps', id, scripts)),
    ...('testCases' in json ? { testCases: each(json['testCases'], (c) => ({ ...scripts.part(c, importedTestCaseSchema) })) } : {}),
  };
}

export async function readChannels(tar: Buffer): Promise<readonly ChannelExportEntry[]> {
  const channels = foldersOf('channels', await readArchive(tar, 'channels', 'channel.json'))
    .map((folder) => ({ path: folder.path, entry: parsedAs(channelExportEntrySchema, `${folder.path}/channel.json`, readFolder(folder, 'channel.json', entryJson)) }));
  assertOnce(channels.map(({ path, entry }) => [entry.id, path]), 'channel id');
  assertOnce(channels.flatMap(({ path, entry }) => entry.destinations.map((d): [string, string] => [d.id ?? '', `${path}, destination "${d.name}",`])), 'destination id');
  return channels.map(({ entry }) => entry);
}
