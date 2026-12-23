import { CONTENT_TYPE, MESSAGE_STORAGE_MODE, RESPONSE_MODE, type MessageStorageMode } from '@galvanigraph/core-models';

const ERROR_CONTENT_TYPES: ReadonlySet<number> = new Set([
  CONTENT_TYPE.ERROR, CONTENT_TYPE.RESPONSE_ERROR, CONTENT_TYPE.PROCESSING_ERROR,
]);

/**
 * PRODUCTION stores everything needed to deliver, view, recover, and reprocess a
 * message — RAW and SOURCE_MAP (reprocess), SENT (queued delivery + crash recovery), the
 * transformed/encoded/response bodies (message browser), and all errors. It omits
 * only the debug-only PROCESSED copy. RAW must be present or crash recovery and reprocess
 * break; SOURCE_MAP or they filter and route the message differently from the first time (D-567);
 * SENT and a queued destination's variables (CHANNEL_MAP) must be present
 * or the queue cannot deliver what was routed; DESTINATION_MAPS must be present
 * or the response transformer of such a delivery fails, and the script of a JavaScript destination.
 */
const PRODUCTION_CONTENT_TYPES: ReadonlySet<number> = new Set([
  CONTENT_TYPE.RAW, CONTENT_TYPE.SOURCE_MAP, CONTENT_TYPE.TRANSFORMED, CONTENT_TYPE.ENCODED,
  CONTENT_TYPE.SENT, CONTENT_TYPE.RESPONSE, CONTENT_TYPE.RESPONSE_TRANSFORMED,
  CONTENT_TYPE.RESPONSE_SENT, CONTENT_TYPE.CHANNEL_MAP, CONTENT_TYPE.SCRIPT_LOG,
  CONTENT_TYPE.DESTINATION_MAPS, ...ERROR_CONTENT_TYPES,
]);

/** RAW mode keeps only the raw inbound content and its source map (enough to reprocess), plus errors and what scripts logged. */
const RAW_CONTENT_TYPES: ReadonlySet<number> = new Set([
  CONTENT_TYPE.RAW, CONTENT_TYPE.SOURCE_MAP, CONTENT_TYPE.SCRIPT_LOG, ...ERROR_CONTENT_TYPES,
]);

const READ_ONLY_CONTENT_TYPES: ReadonlySet<number> = new Set([
  CONTENT_TYPE.RESPONSE, CONTENT_TYPE.RESPONSE_TRANSFORMED, ...ERROR_CONTENT_TYPES,
]);

/** Kept for people to read. Nothing sends or runs it again, so it may differ from the original where the original cannot be stored. */
export function isReadOnlyContent(contentType: number): boolean {
  return READ_ONLY_CONTENT_TYPES.has(contentType);
}

/** Never for what is sent on, or run again, from the store (D-367). */
export function shownNul(text: string): string {
  return text.replaceAll('\u0000', '\u2400');
}

export function shouldStoreContent(mode: MessageStorageMode, contentType: number): boolean {
  if (mode === MESSAGE_STORAGE_MODE.DEVELOPMENT) return true;
  if (mode === MESSAGE_STORAGE_MODE.PRODUCTION) return PRODUCTION_CONTENT_TYPES.has(contentType);
  if (mode === MESSAGE_STORAGE_MODE.RAW) return RAW_CONTENT_TYPES.has(contentType);
  return false;
}

/**
 * A storage mode stores enough content to deliver a queued message and recover it
 * after a crash (needs RAW + SENT). RAW does not store SENT and METADATA/DISABLED
 * store neither, so a queued destination on such a channel would lose 100% of
 * messages. Used to reject the combination at deploy time.
 */
export function storageModeSupportsQueue(mode: MessageStorageMode): boolean {
  return shouldStoreContent(mode, CONTENT_TYPE.SENT) && shouldStoreContent(mode, CONTENT_TYPE.RAW);
}

interface StoredChannel {
  readonly messageStorageMode: string;
  readonly responseMode: string;
  readonly destinations: ReadonlyArray<{ readonly queueMode: string }>;
}

const modesThat = (can: (mode: MessageStorageMode) => boolean): string => Object.values(MESSAGE_STORAGE_MODE).filter(can).join(' or ');
const storesRaw = (mode: MessageStorageMode): boolean => shouldStoreContent(mode, CONTENT_TYPE.RAW);

/**
 * Why the channel cannot do its work with what its storage mode keeps, or null. Deploy refuses such a
 * channel, and the Mirth importer holds it: Mirth deploys some of them.
 */
export function storageRefusal(channel: StoredChannel): string | null {
  const mode = channel.messageStorageMode as MessageStorageMode;
  if (channel.destinations.some((d) => d.queueMode !== 'NEVER') && !storageModeSupportsQueue(mode)) {
    return `it has a queued destination but message storage mode is ${mode}, which does not persist the RAW/SENT content required to deliver and recover queued messages. `
      + `Use ${modesThat(storageModeSupportsQueue)} storage, or set every destination queue mode to NEVER`;
  }
  if (channel.responseMode === RESPONSE_MODE.AUTO_BEFORE && !storesRaw(mode)) {
    return `it answers on receipt and processes the message afterwards, from what is stored, but message storage mode ${mode} stores no message. `
      + `Use ${modesThat(storesRaw)} storage, or another response mode`;
  }
  return null;
}
