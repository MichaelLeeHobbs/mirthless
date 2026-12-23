// The settings of a Mirth Database Reader that GalvaniGraph has nothing for (D-421), and the names in its
// update statement that nothing may fill (D-517), or a statement for all rows at once (D-561).

import { DATABASE_VENDOR, resultColumns, skipsLockedRows, unpollable, type DatabaseVendor } from '@galvanigraph/connectors';
import { urlVendor } from './mirth-database-url.js';
import { isVariableName, referenceNames } from './mirth-references.js';
import { RESPONDS_ON_RECEIPT } from './mirth-running.js';
import { getBoolean, getString, sourceGroup } from './mirth-xml.js';

/** How Mirth runs the query, and its default. It uses the fetch size only for results it does not cache. */
const RUN_DEFAULTS: Readonly<Record<string, string>> = { cacheResults: 'true', fetchSize: '1000', retryCount: '3', retryInterval: '10000', keepConnectionOpen: 'true' };

const AGGREGATES = 'hands over all rows of a poll as one message in Mirth, and GalvaniGraph would make a message of each row';

export function databaseReaderHold(propsNode: Record<string, unknown>): string | null {
  return getBoolean(propsNode, 'aggregateResults', false) ? `its Database Reader ${AGGREGATES}` : null;
}

const UNMARKED = 'no row is marked as read, and a restart sends the rows again';

const named = (names: readonly string[]): string => names.map((name) => `\${${name}}`).join(', ');

const marksOnce = (propsNode: Record<string, unknown>): boolean => getString(propsNode, 'updateMode') === '2';

function vendorOf(propsNode: Record<string, unknown>): DatabaseVendor {
  const vendor = urlVendor(getString(propsNode, 'url') ?? '');
  return Object.values(DATABASE_VENDOR).find((known) => known === vendor) ?? DATABASE_VENDOR.POSTGRESQL;
}

function onceWarnings(propsNode: Record<string, unknown>, prefix: string): string[] {
  const names = [...new Set(referenceNames(getString(propsNode, 'update') ?? ''))];
  const vendor = vendorOf(propsNode);
  const mysql = vendor === DATABASE_VENDOR.MYSQL;
  const sqlServer = vendor === DATABASE_VENDOR.SQLSERVER;
  const skips = sqlServer ? 'READPAST' : 'SKIP LOCKED';
  const meanwhile = mysql || sqlServer ? `, and so is one that is added, changed or falls due while the poll runs${sqlServer ? ', unless the database allows snapshots (ALTER DATABASE ... SET ALLOW_SNAPSHOT_ISOLATION ON)' : ''}` : '';
  return [
    ...(names.length === 0 ? []
      : [`${prefix} names ${named(names)} in an update statement that runs once for all rows of a poll. There is no row or message to take a value from, so the deploy refuses it: write the value or a function of the database in the statement`]),
    ...(skipsLockedRows(getString(propsNode, 'select') ?? '', vendor)
      ? [`${prefix} has a query with ${skips} and an update statement that runs once for all rows of a poll, which would mark the rows that the query skips. The deploy refuses it: take ${skips} out of the query`] : []),
    `${prefix} marks all rows of a poll with one statement, as in Mirth: a row that the statement marks and the query did not return is never sent${meanwhile}. Unlike in Mirth, the statement does not run when the query returns no row, or when a row could not be stored. The safe choice is to mark each row by its key, with update mode ON_SUCCESS and a statement that ends in one like WHERE id = \${id}`,
    mysql
      ? `${prefix} reads all rows of a poll into memory at once, because it marks them with one statement. When very many rows wait, work them off before you start the channel, or mark each row by its key and put a LIMIT in the query`
      : `${prefix} sends a row again when a column of its query changes while the poll runs${sqlServer ? ', where the database allows snapshots' : ''}. If this channel writes to the rows it reads, leave the columns it writes out of the query, or each poll sends the rows again and marks none`,
  ];
}

function unpollableWarnings(propsNode: Record<string, unknown>, prefix: string): string[] {
  const once = marksOnce(propsNode);
  const found = unpollable(getString(propsNode, 'select') ?? '', vendorOf(propsNode), once ? 'ONCE' : 'EACH_ROW');
  return found === null ? []
    : [`${prefix} reads with a statement (${found.word}) that is not a query, and has an update statement that runs ${once ? 'once per poll' : 'after each row'}. The database cannot run the two together here, so the deploy refuses it. ${found.whatWorks}`];
}

function updateWarnings(propsNode: Record<string, unknown>, prefix: string): string[] {
  if ((getString(propsNode, 'updateMode') ?? '1') === '1' || getBoolean(propsNode, 'useScript', false)) return [];
  return [...unpollableWarnings(propsNode, prefix), ...(marksOnce(propsNode) ? onceWarnings : eachRowWarnings)(propsNode, prefix)];
}

/** Mirth binds the text of a name that nothing fills, so there the row is marked all the same. */
function eachRowWarnings(propsNode: Record<string, unknown>, prefix: string): string[] {
  const select = getString(propsNode, 'select') ?? '';
  const columns = resultColumns(select, vendorOf(propsNode));
  const others = [...new Set(referenceNames(getString(propsNode, 'update') ?? ''))].filter((name) => columns?.includes(name.toLowerCase()) !== true);
  const never = others.filter((name) => !isVariableName(name));
  const variables = columns === null ? [] : others.filter(isVariableName);
  const onReceipt = getString(sourceGroup(propsNode) ?? {}, 'responseVariable') === RESPONDS_ON_RECEIPT;
  const tooEarly = 'The channel answers on receipt, before a script can set a variable';
  return [
    ...(never.length === 0 ? []
      : [`${prefix} names ${named(never)} in its update statement, which GalvaniGraph cannot fill unless the query returns a column of that name: ${UNMARKED}. ${onReceipt ? `${tooEarly}: choose another response, then set` : 'Set'} a map variable in a script and name that`]),
    ...(variables.length === 0 ? []
      : [`${prefix} names ${named(variables)} in its update statement, which its query does not return as a column. ${onReceipt
        ? `${tooEarly}, so ${UNMARKED}: choose another response`
        : `GalvaniGraph takes it from the maps that scripts set once the row's message has run, or from the configuration map; when none has it, the row is not marked, where Mirth writes the name itself. Set it in a script for every message, a filtered one too`}`]),
  ];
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
    ...updateWarnings(propsNode, prefix),
    ...(changed.length === 0 ? []
      : [`${prefix} runs its query with settings GalvaniGraph does not have (${changed.join(', ')}): here it reads ${marksOnce(propsNode) ? 'all rows of a poll' : 'the rows of a poll, at most as many as the connector reference says,'} over pooled connections, and a poll that fails is tried again at the next one`]),
  ];
}
