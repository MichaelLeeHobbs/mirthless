// A channel as the services read it, for tests that compile or run one without a database.

import type {
  ChannelDestination, ChannelDetail, ChannelFilterRuleDetail, ChannelTransformerStepDetail,
} from '../src/services/channel.service.js';

const CHANNEL_ID = '00000000-0000-4000-8000-000000000001';

/** Of the source, or of a destination by its `metaDataId`. */
export interface DetailScripts {
  readonly filter?: string;
  readonly transformer?: string;
}

export interface DetailFields {
  readonly channel?: Partial<ChannelDetail>;
  readonly source?: DetailScripts;
  /** Numbered from 1 in their order. */
  readonly destinations?: ReadonlyArray<Partial<ChannelDestination> & DetailScripts>;
  readonly scripts?: Readonly<Record<string, string>>;
}

const destinationId = (metaDataId: number): string => `00000000-0000-4000-8000-0000000001${String(metaDataId).padStart(2, '0')}`;

function rule(script: string): ChannelFilterRuleDetail {
  return { id: 'r', key: 'rule', sequenceNumber: 0, enabled: true, name: null, operator: 'AND', type: 'JAVASCRIPT', script, language: 'JAVASCRIPT', field: null, condition: null, values: null };
}

function step(script: string): ChannelTransformerStepDetail {
  return {
    id: 's', key: 'step', sequenceNumber: 0, enabled: true, name: null, type: 'JAVASCRIPT', script, language: 'JAVASCRIPT',
    sourceField: null, targetField: null, defaultValue: null, targetMap: null, replacements: null,
  };
}

/** RAW text in and out, processed before the sender is answered, with only the scripts given. */
export function channelDetail({ channel = {}, source = {}, destinations = [], scripts = {} }: DetailFields): ChannelDetail {
  const owners = [{ connectorId: null, ...source }, ...destinations.map((d, i) => ({ connectorId: destinationId(i + 1), filter: d.filter, transformer: d.transformer }))];
  const type = channel.inboundDataType ?? 'RAW';
  return {
    id: CHANNEL_ID, name: 'Tested', description: null, enabled: true, revision: 1,
    inboundDataType: type, outboundDataType: type, sourceConnectorType: 'TCP_MLLP', sourceConnectorProperties: {},
    responseMode: 'AUTO_AFTER_DESTINATIONS', responseConnectorName: null, initialState: 'STARTED',
    messageStorageMode: 'DEVELOPMENT', encryptData: false, removeContentOnCompletion: false, removeAttachmentsOnCompletion: false,
    scriptTimeoutSeconds: 5,
    scripts: Object.entries(scripts).map(([scriptType, script]) => ({ id: scriptType, scriptType, script, language: 'JAVASCRIPT' })),
    destinations: destinations.map(({ filter: _filter, transformer: _transformer, ...d }, i) => ({
      id: destinationId(i + 1), metaDataId: i + 1, name: `Destination ${String(i + 1)}`, enabled: true, connectorType: 'TCP_MLLP', properties: {},
      queueMode: 'NEVER', retryCount: 0, retryIntervalMs: 1_000, rotateQueue: false, queueThreadCount: 1, waitForPrevious: false,
      responseTransformer: null, responseTransformerLanguage: 'JAVASCRIPT', ...d,
    })),
    filters: owners.flatMap(({ connectorId, filter }) => (filter === undefined ? [] : [{ id: `f${String(connectorId)}`, connectorId, rules: [rule(filter)] }])),
    transformers: owners.flatMap(({ connectorId, transformer }) => (transformer === undefined ? [] : [{
      id: `t${String(connectorId)}`, connectorId, inboundDataType: type, outboundDataType: type, inboundProperties: {}, outboundProperties: {},
      inboundTemplate: null, outboundTemplate: null, steps: [step(transformer)],
    }])),
    metadataColumns: [], tags: [],
    ...channel,
  } as unknown as ChannelDetail;
}
