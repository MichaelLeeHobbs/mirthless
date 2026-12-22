// How a Mirth channel runs: when its source answers, how its queues try again, what it stores and which
// libraries it loads. What of that GalvaniGraph has, and what it does not (D-421).

import type { ChannelExportEntry } from '@galvanigraph/core-models';
import { connectorType } from './mirth-connectors.js';
import { getBoolean, getNestedRecord, getNumber, getString, stringEntries, stringList } from './mirth-xml.js';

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

/** Attachments stay inside the message here, so encrypting them means encrypting it. */
export function storageSettings(props: Record<string, unknown>): Storage {
  return {
    encryptData: getBoolean(props, 'encryptData', false) || encryptsOnlyAttachments(props),
    removeContentOnCompletion: getBoolean(props, 'removeContentOnCompletion', false) && !removesOnlyFiltered(props),
  };
}

export function readableColumnsHold(mirthChannel: Record<string, unknown>): string | null {
  const props = propertiesOf(mirthChannel);
  const columns = getNestedRecord(props, 'metaDataColumns')?.['metaDataColumn'];
  return getBoolean(props, 'encryptCustomMetaData', false) && columns !== undefined
    ? 'it encrypts its custom metadata columns in Mirth, and GalvaniGraph would store them readable' : null;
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
  const source = getNestedRecord(mirthChannel, 'sourceConnector') ?? {};
  const libraries = new Set([
    ...librariesOf(props),
    ...librariesOf(getNestedRecord(propertiesOf(source), 'sourceConnectorProperties')),
    ...destinations.flatMap((dest) => librariesOf(getNestedRecord(propertiesOf(dest), 'destinationConnectorProperties'))),
  ]);
  const columns = readableColumnsHold(mirthChannel);
  return [
    ...(libraries.size === 0 ? []
      : [`it loads the libraries ${[...libraries].join(', ')} in Mirth; GalvaniGraph runs no Java, so a script that uses a class of theirs fails`]),
    ...(getBoolean(props, 'clearGlobalChannelMap', true) ? []
      : ['it keeps its global channel map when it is deployed again in Mirth; here that map is empty after each deploy, so keep what must last in the global map or a collection']),
    ...(encryptsOnlyAttachments(props)
      ? ['it encrypts only its attachments in Mirth; they stay inside the message here, so its messages are encrypted, which needs CONTENT_ENCRYPTION_KEY on the server'] : []),
    ...(removesOnlyFiltered(props)
      ? ['it removes only the content of filtered messages in Mirth; here all content is kept until it is pruned'] : []),
    ...(columns === null ? [] : [columns]),
    ...sourceRunWarnings(source),
  ].map((what) => `Channel "${channelName}": ${what}`);
}

/** The sources whose sender waits for an answer. */
const ANSWERS: ReadonlySet<string> = new Set(['TCP_MLLP', 'HTTP', 'DICOM', 'CHANNEL']);

function sourceRunWarnings(source: Record<string, unknown>): string[] {
  const settings = getNestedRecord(propertiesOf(source), 'sourceConnectorProperties') ?? {};
  const answers = ANSWERS.has(connectorType(source) ?? '');
  const threads = getNumber(settings, 'processingThreads', 1);
  return [
    ...(answers && !getBoolean(settings, 'respondAfterProcessing', true)
      ? ['its source answers before it processes a message in Mirth; here the sender waits for the destinations, so give a slow one a queue'] : []),
    ...(threads > 1
      ? [`its source processes up to ${String(threads)} messages at once in Mirth; here it takes one at a time from each connection or poll`] : []),
    ...(answers && getBoolean(settings, 'processBatch', false) && getBoolean(settings, 'firstResponse', false)
      ? ['its source answers a batch as its first message in Mirth; here a failure of any message in it decides the answer, and otherwise the last one'] : []),
  ];
}

function queueSettings(dest: Record<string, unknown>): Record<string, unknown> | null {
  const settings = getNestedRecord(propertiesOf(dest), 'destinationConnectorProperties');
  return settings !== null && getBoolean(settings, 'queueEnabled', false) ? settings : null;
}

/** The variable that keeps messages in order over several threads, or null when nothing does. */
function orderedBy(settings: Record<string, unknown>): string | null {
  const variable = (getString(settings, 'threadAssignmentVariable') ?? '').trim();
  return variable !== '' && getNumber(settings, 'threadCount', 1) > 1 ? variable : null;
}

/** GalvaniGraph gives a message to any free thread, so only one keeps the order. */
export function queueThreads(dest: Record<string, unknown>, threads: number): number {
  const settings = queueSettings(dest);
  return settings !== null && orderedBy(settings) !== null ? 1 : threads;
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
  const variable = orderedBy(settings);
  const refills = getBoolean(settings, 'regenerateTemplate', false) && !getBoolean(settings, 'includeFilterTransformer', false);
  return [
    ...destinationChanges(dest),
    ...(refills ? ['fills its settings again at each try in Mirth; here a try sends what the first one was filled with'] : []),
    ...(variable === null ? []
      : [`keeps messages with the same "${variable}" in order over ${String(getNumber(settings, 'threadCount', 1))} threads in Mirth; here it has one thread, which keeps all of them in order`]),
  ];
}
