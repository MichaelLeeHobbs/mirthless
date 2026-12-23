// What the process of a test is given: the channel, compiled as a deploy compiles it, with the case's values.

import { createDestinationConnector, type DestinationConnectorRuntime } from '@galvanigraph/connectors';
import { placeholderNames } from '@galvanigraph/core-util';
import { tryCatch } from 'stderr-lib';
import type { ChannelTestCase, MessageStorageMode } from '@galvanigraph/core-models';
import type { ChannelDestination, ChannelDetail } from '../services/channel.service.js';
import type { DeploymentBundle } from '../services/deployment-record.service.js';
import { compileChannel } from '../lib/channel-program.js';
import { configLookup, resolveConfigReferences, type ConfigEntry } from '../lib/config-references.js';
import { ServiceError } from '../lib/service-error.js';
import { storageRefusal } from '../lib/storage-mode.js';
import { TEST_MESSAGE_ID } from './case-store.js';
import type { CaseJob } from './run-case.js';

/** An entry of the configuration map, without its value: that can be a secret. */
export type ConfigName = Pick<ConfigEntry, 'category' | 'name'>;

function givenEntries(configuration: ChannelTestCase['maps']['configuration']): readonly ConfigEntry[] {
  return Object.entries(configuration).map(([key, value]) => {
    const dot = key.indexOf('.');
    return { category: key.slice(0, Math.max(dot, 0)), name: key.slice(dot + 1), value };
  });
}

/** Building a connector opens nothing. Null for settings that cannot be read, as when a port is a reference with no value. */
async function variablesOf(channelId: string, { connectorType, properties: { tls: _tls, ...properties }, metaDataId }: ChannelDestination): Promise<readonly string[] | null> {
  // Its script reads the message's maps, and has no settings to fill.
  if (connectorType === 'JAVASCRIPT') return [];
  const names = await tryCatch(async () => {
    const connector: DestinationConnectorRuntime = createDestinationConnector(connectorType, properties);
    return connector.variablesUsed({ channelId, messageId: TEST_MESSAGE_ID, metaDataId, content: '', dataType: 'RAW' });
  });
  return names.ok ? names.value : null;
}

export async function caseJob(bundle: DeploymentBundle, given: ChannelTestCase, httpAllowedHosts: readonly string[]): Promise<CaseJob> {
  const unstorable = storageRefusal(bundle.channel);
  if (unstorable !== null) throw new ServiceError('INVALID_INPUT', `Channel ${bundle.channel.name}: ${unstorable}`);
  const lookup = configLookup(givenEntries(given.maps.configuration));
  const channel: ChannelDetail = {
    ...bundle.channel,
    destinations: bundle.channel.destinations.map((d) => ({ ...d, properties: resolveConfigReferences(d.properties, lookup) })),
  };
  return {
    channel: {
      id: channel.id,
      name: channel.name,
      scriptTimeoutSeconds: channel.scriptTimeoutSeconds,
      responseMode: channel.responseMode,
      messageStorageMode: channel.messageStorageMode as MessageStorageMode,
      encryptData: channel.encryptData,
      sourceVariables: placeholderNames(JSON.stringify(channel.sourceConnectorProperties)),
      destinations: await Promise.all(channel.destinations.map(async (d) => ({
        metaDataId: d.metaDataId, retryCount: d.retryCount, variables: await variablesOf(channel.id, d),
      }))),
    },
    program: await compileChannel({ ...bundle, channel }),
    case: given,
    httpAllowedHosts,
  };
}

/** Entries of the server's configuration map that the channel names and the case gives no value for. By its text, so in doubt one is named, but not one whose name a script puts together. */
export function configurationNotGiven({ channel, templates, globalScripts }: DeploymentBundle, given: ChannelTestCase, entries: readonly ConfigName[]): readonly string[] {
  // Its source does not run.
  const text = JSON.stringify({ ...channel, sourceConnectorProperties: null, templates, globalScripts });
  const holds = (name: string): boolean => text.includes(JSON.stringify(name).slice(1, -1));
  return entries
    .filter(({ category, name }) => !Object.hasOwn(given.maps.configuration, `${category}.${name}`) && (holds(`${category}.${name}`) || holds(`\${${name}}`)))
    .map(({ category, name }) => `${category}.${name}`);
}
