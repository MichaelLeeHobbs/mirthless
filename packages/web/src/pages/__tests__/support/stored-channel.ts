const AT = '2026-11-25T12:00:00Z';

/** A channel with one destination, as the server answers a read of it. */
export const storedChannel = (id: string, name: string): Record<string, unknown> => ({
  id, name, description: '', enabled: true, revision: 3, inboundDataType: 'RAW', outboundDataType: 'RAW',
  sourceConnectorType: 'JAVASCRIPT', sourceConnectorProperties: { script: 'return [];' }, createdAt: AT, updatedAt: AT,
  responseMode: 'AUTO_AFTER_DESTINATIONS', responseConnectorName: null, initialState: 'STOPPED', messageStorageMode: 'DEVELOPMENT',
  encryptData: false, removeContentOnCompletion: false, removeAttachmentsOnCompletion: false, pruningEnabled: false,
  pruningMaxAgeDays: null, pruningArchiveEnabled: false, scriptTimeoutSeconds: 30,
  scripts: [], metadataColumns: [], tags: [], filters: [], transformers: [],
  destinations: [{
    id: 'd1', metaDataId: 1, name: 'To the lab', enabled: true, connectorType: 'JAVASCRIPT', properties: { script: '' }, queueMode: 'NEVER',
    retryCount: 0, retryIntervalMs: 1000, rotateQueue: false, queueThreadCount: 1, waitForPrevious: false,
    responseTransformer: null, responseTransformerLanguage: 'JAVASCRIPT',
  }],
});
