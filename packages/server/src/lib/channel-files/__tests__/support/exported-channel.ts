// Parts of an exported channel, for the tests of its files.

import type { ChannelExportEntry, ImportedTestCase } from '@galvanigraph/core-models';

type Step = ChannelExportEntry['transformers'][number]['steps'][number];
type Rule = ChannelExportEntry['filters'][number]['rules'][number];

export const ID = '3f2a9c1e-0000-4000-8000-000000000001';
export const FOLDER = 'channels/adt-inbound-3f2a9c1e';

export function step(name: string | null, script: string | null, language: Step['language'] = 'JAVASCRIPT', key = '7be01c44'): Step {
  return { key, enabled: true, name, type: 'JAVASCRIPT', script, language, sourceField: null, targetField: null, defaultValue: null, targetMap: null, replacements: null };
}

export function rule(name: string | null, script: string | null): Rule {
  return { key: 'aaaa1111', enabled: true, name, operator: 'AND', type: 'JAVASCRIPT', script, language: 'JAVASCRIPT', field: null, condition: null, values: null };
}

export function transformer(metaDataId: number | null, steps: readonly Step[]): ChannelExportEntry['transformers'][number] {
  return {
    connectorId: metaDataId === null ? null : `row-${String(metaDataId)}`, metaDataId,
    inboundDataType: 'HL7V2', outboundDataType: 'HL7V2', inboundProperties: {}, outboundProperties: {},
    inboundTemplate: null, outboundTemplate: null, steps: [...steps],
  };
}

export function destination(metaDataId: number, over: Partial<ChannelExportEntry['destinations'][number]> = {}): ChannelExportEntry['destinations'][number] {
  return {
    id: `3f2a9c1e-0000-4000-8000-00000000010${String(metaDataId)}`, metaDataId, name: `Destination ${String(metaDataId)}`, enabled: true,
    connectorType: 'FILE', properties: { directory: '/out' }, queueMode: 'NEVER', retryCount: 0, retryIntervalMs: 10_000,
    rotateQueue: false, queueThreadCount: 1, waitForPrevious: false, responseTransformer: null, responseTransformerLanguage: 'JAVASCRIPT', ...over,
  };
}

export function testCase(name: string, sourceMap: ImportedTestCase['case']['sourceMap'] = {}): ImportedTestCase {
  return {
    name, description: '',
    case: { input: 'MSH|a\rPID|b\r', time: '2026-12-01T10:00:00Z', sourceMap, maps: { global: {}, globalChannel: {}, configuration: {} }, answers: [], calls: [] },
    expected: { outcome: 'PROCESSED' },
  };
}

export function entry(over: Partial<ChannelExportEntry> = {}): ChannelExportEntry {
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
