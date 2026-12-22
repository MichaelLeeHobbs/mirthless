// The settings of a Mirth Database Reader that GalvaniGraph has nothing for (D-421).

import { getBoolean, getString } from './mirth-xml.js';

/** How Mirth runs the query, and its default. It uses the fetch size only for results it does not cache. */
const RUN_DEFAULTS: Readonly<Record<string, string>> = { cacheResults: 'true', fetchSize: '1000', retryCount: '3', retryInterval: '10000', keepConnectionOpen: 'true' };

const AGGREGATES = 'hands over all rows of a poll as one message in Mirth, and GalvaniGraph would make a message of each row';

export function databaseReaderHold(propsNode: Record<string, unknown>): string | null {
  return getBoolean(propsNode, 'aggregateResults', false) ? `its Database Reader ${AGGREGATES}` : null;
}

export function databaseReaderWarnings(propsNode: Record<string, unknown>, channelName: string): string[] {
  const prefix = `Channel "${channelName}": the Database Reader`;
  const cached = getBoolean(propsNode, 'cacheResults', true);
  const changed = Object.entries(RUN_DEFAULTS).filter(([key]) => key !== 'fetchSize' || !cached).flatMap(([key, usual]) => {
    const value = getString(propsNode, key)?.trim() ?? usual;
    return value === '' || value === usual ? [] : [`${key} ${value}`];
  });
  return [
    ...(databaseReaderHold(propsNode) === null ? [] : [`${prefix} ${AGGREGATES}`]),
    ...(changed.length === 0 ? []
      : [`${prefix} runs its query with settings GalvaniGraph does not have (${changed.join(', ')}): here it reads all rows of a poll at once over pooled connections and processes no more than the row limit in the connector reference, and a poll that fails is tried again at the next one`]),
  ];
}
