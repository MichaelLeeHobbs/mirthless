// How a Mirth channel runs: when its source answers, how its queues try again, what it stores and which
// libraries it loads. What of that GalvaniGraph has, and what it does not (D-421).

import type { ChannelExportEntry } from '@galvanigraph/core-models';
import { connectorType } from './mirth-connectors.js';
import { destinationGroup, getBoolean, getNestedRecord, getNumber, getString, sourceGroup, stringEntries, stringList, toRecordList } from './mirth-xml.js';

type Storage = Pick<ChannelExportEntry, 'encryptData' | 'removeContentOnCompletion'>;

function propertiesOf(node: Record<string, unknown>): Record<string, unknown> {
  return getNestedRecord(node, 'properties') ?? {};
}

function encryptsOnlyAttachments(props: Record<string, unknown>): boolean {
  return getBoolean(props, 'encryptAttachments', false) && !getBoolean(props, 'encryptData', false);
}

function removesOnlyFiltered(props: Record<string, unknown>): boolean {
  return getBoolean(props, 'removeContentOnCompletion', false) && getBoolean(props, 'removeOnlyFilteredOnCompletion', false);
}

/** Attachments stay inside the message here, so encrypting them means encrypting it (see {@link storageHolds} for DICOM). */
export function storageSettings(props: Record<string, unknown>): Storage {
  return {
    encryptData: getBoolean(props, 'encryptData', false) || encryptsOnlyAttachments(props),
    removeContentOnCompletion: getBoolean(props, 'removeContentOnCompletion', false) && !removesOnlyFiltered(props),
  };
}

/** What Mirth encrypts and GalvaniGraph would store readable. */
export function storageHolds(mirthChannel: Record<string, unknown>): string[] {
  const props = propertiesOf(mirthChannel);
  // Mirth encrypts only text columns.
  const columns = toRecordList(getNestedRecord(props, 'metaDataColumns')?.['metaDataColumn'])
    .filter((column) => (getString(column, 'type') ?? 'STRING') === 'STRING').map((column) => getString(column, 'name') ?? '');
  return [
    ...(getBoolean(props, 'encryptCustomMetaData', false) && columns.length > 0
      ? [`it encrypts its custom metadata columns ${columns.join(', ')} in Mirth, and GalvaniGraph would store them readable`] : []),
    ...(getBoolean(props, 'encryptAttachments', false) && connectorType(sourceOf(mirthChannel)) === 'DICOM'
      ? ['it encrypts its DICOM images in Mirth, and GalvaniGraph would write them as plain files to the storage folder'] : []),
  ];
}

function sourceOf(mirthChannel: Record<string, unknown>): Record<string, unknown> {
  return getNestedRecord(mirthChannel, 'sourceConnector') ?? {};
}

const DEFAULT_LIBRARY = 'Default Resource';

/** Before Mirth 3.4 an export has the IDs alone. */
function librariesOf(settings: Record<string, unknown> | null): readonly string[] {
  const ids = settings?.['resourceIds'];
  const named = stringEntries(ids).filter(([id]) => id !== DEFAULT_LIBRARY).map(([id, name]) => (name === '' ? id : name));
  return [...named, ...stringList(ids).filter((id) => id !== DEFAULT_LIBRARY && id !== '')];
}

export function runWarnings(mirthChannel: Record<string, unknown>, destinations: readonly Record<string, unknown>[], channelName: string): string[] {
  const props = propertiesOf(mirthChannel);
  const source = sourceOf(mirthChannel);
  const libraries = new Set([
    ...librariesOf(props),
    ...librariesOf(sourceGroup(propertiesOf(source))),
    ...destinations.flatMap((dest) => librariesOf(destinationGroup(propertiesOf(dest)))),
  ]);
  return [
    ...(libraries.size === 0 ? []
      : [`it loads the libraries ${[...libraries].join(', ')} in Mirth; GalvaniGraph runs no Java, so a script that uses a class of theirs fails`]),
    ...(getBoolean(props, 'clearGlobalChannelMap', true) ? []
      : ['it keeps its global channel map when it is deployed again in Mirth; here that map is empty after each deploy, so keep what must last in the global map or a collection']),
    ...(encryptsOnlyAttachments(props) && connectorType(source) !== 'DICOM'
      ? ['it encrypts only its attachments in Mirth; they stay inside the message here, so its messages are encrypted, which needs CONTENT_ENCRYPTION_KEY on the server'] : []),
    ...(removesOnlyFiltered(props)
      ? ['it removes only the content of filtered messages in Mirth; here all content is kept until it is pruned'] : []),
    ...storageHolds(mirthChannel),
    ...sourceRunWarnings(source),
  ].map((what) => `Channel "${channelName}": ${what}`);
}

export const RESPONDS_ON_RECEIPT = 'Auto-generate (Before processing)';

/** The sources whose sender waits until its message is processed. A DICOM one waits only until it is stored. */
const ANSWERS: ReadonlySet<string> = new Set(['TCP_MLLP', 'HTTP', 'CHANNEL']);

/** Mirth 3.0 had it only on a TCP Listener, among that one's own settings. */
function batchOfMirth30(propsNode: Record<string, unknown>): boolean {
  return getString(sourceGroup(propsNode), 'processBatch') === null && getBoolean(propsNode, 'processBatch', false);
}

export function splitsBatches(propsNode: Record<string, unknown>): boolean {
  return batchOfMirth30(propsNode) || getBoolean(sourceGroup(propsNode), 'processBatch', false);
}

function sourceRunWarnings(source: Record<string, unknown>): string[] {
  const propsNode = propertiesOf(source);
  const settings = sourceGroup(propsNode) ?? {};
  const answers = ANSWERS.has(connectorType(source) ?? '');
  const threads = getNumber(settings, 'processingThreads', 1);
  const queued = !getBoolean(settings, 'respondAfterProcessing', true);
  const onReceipt = getString(settings, 'responseVariable') === RESPONDS_ON_RECEIPT;
  return [
    ...(answers && queued && !onReceipt
      ? ['its source answers before it processes a message in Mirth; here the sender waits for the destinations, so give a slow one a queue'] : []),
    ...(answers && !queued && onReceipt
      ? ['its sender waits in Mirth until the message is processed, and is told of no failure; here it is answered as soon as the message is stored, so it can send faster than the channel works'] : []),
    ...(threads > 1
      ? [`its source processes up to ${String(threads)} messages at once in Mirth; here it ${onReceipt ? 'works on one at a time' : 'takes one at a time from each connection, sender or poll'}`] : []),
    ...(answers && !onReceipt && splitsBatches(propsNode) && getBoolean(settings, 'firstResponse', batchOfMirth30(propsNode))
      ? ['its source answers a batch as its first message in Mirth; here a failure of any message in it decides the answer, and otherwise the last one'] : []),
  ];
}

function queueSettings(dest: Record<string, unknown>): Record<string, unknown> | null {
  const settings = destinationGroup(propertiesOf(dest));
  return settings !== null && getBoolean(settings, 'queueEnabled', false) ? settings : null;
}

/** The variable whose equal values Mirth keeps in order over several threads, or an empty text. */
function orderedBy(settings: Record<string, unknown>): string {
  return (getString(settings, 'threadAssignmentVariable') ?? '').trim();
}

/** The channel cannot keep the variable, so a count that is applied one day (ROADMAP N7) must not break its order. */
export function queueThreads(settings: Record<string, unknown>): number {
  return orderedBy(settings) === '' ? Math.max(1, getNumber(settings, 'threadCount', 1)) : 1;
}

function destinationChanges(dest: Record<string, unknown>): readonly string[] {
  const variables = connectorType(dest) === 'CHANNEL' ? stringList(propertiesOf(dest)['mapVariables']) : [];
  const settings = queueSettings(dest) ?? {};
  return [
    ...(variables.length === 0 ? []
      : [`hands ${variables.join(', ')} to the source map of its target channel in Mirth, and the target would not find them here`]),
    ...(getBoolean(settings, 'regenerateTemplate', false) && getBoolean(settings, 'includeFilterTransformer', false)
      ? ['runs its filter and transformer again at each try in Mirth, and GalvaniGraph would send what they made the first time'] : []),
  ];
}

export function destinationRunHolds(dest: Record<string, unknown>): string[] {
  return destinationChanges(dest).map((change) => `the destination "${getString(dest, 'name') ?? ''}" ${change}`);
}

export function destinationRunWarnings(dest: Record<string, unknown>): string[] {
  const settings = queueSettings(dest) ?? {};
  const threads = getNumber(settings, 'threadCount', 1);
  const variable = orderedBy(settings);
  const rotates = getBoolean(settings, 'rotate', false);
  const refills = getBoolean(settings, 'regenerateTemplate', false) && !getBoolean(settings, 'includeFilterTransformer', false);
  return [
    ...destinationChanges(dest),
    ...(refills ? ['fills its settings again at each try in Mirth; here a try sends what the first one was filled with'] : []),
    ...(threads > 1
      ? [`sends from its queue over ${String(threads)} threads in Mirth${variable === '' ? '' : `, those with the same "${variable}" in order`}; here it sends one message at a time${rotates ? '' : ', all in order'}, so a busy queue can fall behind`] : []),
    ...(rotates && getBoolean(settings, 'sendFirst', false)
      ? ['holds a new message back in Mirth while others wait in its queue; here, as it skips past a failed message, the new one is sent at once, ahead of them. Set its queue to Always to hold it back'] : []),
  ];
}
