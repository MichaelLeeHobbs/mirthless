// Stored messages through the deployed and the saved version of a channel (D-607). What it gives is PHI: the
// caller records the read before it answers.

import { isDeepStrictEqual } from 'node:util';
import { tryCatch, type Result } from 'stderr-lib';
import { and, desc, eq } from 'drizzle-orm';
import type {
  ChannelReplay, ChannelTestResult, ReplayedMessage, ReplayedMessageDetail, ReplayedVersions, ReplayInput, ReplayReason, ReplayVerdict, TestDifference,
} from '@galvanigraph/core-models';
import { resultDifferences } from '@galvanigraph/core-util';
import { isAsStored, mapsOf, storedCase, type LiveMaps } from '../channel-test/stored-case.js';
import { messages } from '../db/schema/index.js';
import { db } from '../lib/db.js';
import { foundOrThrow, ServiceError } from '../lib/service-error.js';
import { RunTime, runUnlessBusy, tested, valueOf, type Tested } from './channel-test-run.js';
import type { DeploymentBundle } from './deployment-record.service.js';
import { GlobalMapService } from './global-map.service.js';
import { MessageQueryService } from './message-query.service.js';

/** Which of the live maps the caller may read. */
export interface MapsToRead {
  readonly configuration: boolean;
  readonly globalMap: boolean;
}

interface Versions {
  readonly deployed: Tested;
  readonly saved: Tested;
  readonly live: LiveMaps;
  readonly globalMapUnread: boolean;
  readonly readsAnswerStatus: boolean;
}

/** One message, with all that came out. */
interface Replayed {
  readonly message: ReplayedMessage;
  readonly differences: readonly TestDifference[];
  readonly deployed: ChannelTestResult | null;
  readonly saved: ChannelTestResult | null;
}

/** By their text, so in doubt they do. */
function readsAnswerStatus({ channel, templates, globalScripts }: DeploymentBundle): boolean {
  const code = {
    templates, globalScripts, scripts: channel.scripts, filters: channel.filters, transformers: channel.transformers,
    destinations: channel.destinations.map((d) => [d.responseTransformer, d.connectorType === 'JAVASCRIPT' ? d.properties : null]),
  };
  return /statusCode|headers/.test(JSON.stringify(code));
}

async function versionsOf(channelId: string, reads: MapsToRead): Promise<Versions> {
  const [deployed, saved, globalMap] = await Promise.all([tested(channelId, 'DEPLOYED'), tested(channelId, 'SAVED'), GlobalMapService.list()]);
  const rows = valueOf(globalMap);
  // One reading of the map for both. A script reads an entry without a value as one that is not there.
  const entries = deployed.entries.flatMap(({ value, ...name }) => (value === null ? [] : [{ ...name, value }]));
  return {
    deployed: { ...deployed, entries }, saved: { ...saved, entries },
    live: { configuration: reads.configuration ? entries : null, global: reads.globalMap ? rows : null },
    globalMapUnread: !reads.globalMap && rows.length > 0,
    readsAnswerStatus: readsAnswerStatus(deployed.bundle) || readsAnswerStatus(saved.bundle),
  };
}

function versionsInfo({ deployed: { bundle: { channel: before } }, saved: { bundle: { channel: after } } }: Versions): ReplayedVersions {
  const source = [before, after].map((c) => [c.sourceConnectorType, c.sourceConnectorProperties]);
  const changed = after.destinations.filter((d) => {
    const was = before.destinations.find((b) => b.metaDataId === d.metaDataId);
    return was !== undefined && !(was.connectorType === d.connectorType && isDeepStrictEqual(was.properties, d.properties));
  });
  return {
    deployedRevision: before.revision, savedRevision: after.revision,
    settingsChanged: [...(isDeepStrictEqual(source[0], source[1]) ? [] : [0]), ...changed.map((d) => d.metaDataId)],
  };
}

const overHttp = ({ bundle }: Tested): ReadonlySet<number> =>
  new Set(bundle.channel.destinations.filter((d) => d.connectorType === 'HTTP' || d.connectorType === 'FHIR').map((d) => d.metaDataId));

function reasonsOf(versions: Versions, runs: ReadonlyArray<readonly [Tested, ChannelTestResult]>): readonly ReplayReason[] {
  const any = (is: (result: ChannelTestResult, version: Tested) => boolean): boolean => runs.some(([version, result]) => is(result, version));
  const found: ReadonlyArray<readonly [ReplayReason, boolean]> = [
    ['STOPPED', any((r) => r.outcome === 'NOT_RUN')],
    ['CALL', any((r) => r.missing.calls.length > 0)],
    ['ANSWER', any((r) => r.missing.answers.length > 0)],
    ['ANSWER_STATUS', versions.readsAnswerStatus && any((r, version) => r.destinations.some((d) => d.status === 'SENT' && overHttp(version).has(d.metaDataId)))],
    ['CONFIGURATION', any((r) => r.missing.configuration.length > 0)],
    ['GLOBAL_MAP', versions.globalMapUnread],
    ['SETTINGS', any((r) => r.destinations.some((d) => d.variables === null))],
  ];
  return found.filter(([, is]) => is).map(([reason]) => reason);
}

function verdictOf(differences: readonly TestDifference[], reasons: readonly ReplayReason[]): ReplayVerdict {
  if (reasons.includes('STOPPED')) return 'NOT_COMPARABLE';
  if (differences.length > 0) return 'DIFFERS';
  return reasons.length > 0 ? 'NOT_COMPARABLE' : 'SAME';
}

function without(messageId: number, verdict: ReplayVerdict, more: Partial<ReplayedMessage> = {}): Replayed {
  return { message: { messageId, receivedAt: null, verdict, reasons: [], differences: [], asStored: null, durationMs: 0, ...more }, differences: [], deployed: null, saved: null };
}

async function replayMessage(channelId: string, messageId: number, versions: Versions, time: RunTime): Promise<Replayed> {
  // Not read either, when there is no time to run it.
  if (time.msLeft === 0) return without(messageId, 'NOT_RUN');
  const message = foundOrThrow(await MessageQueryService.getMessageDetail(channelId, messageId));
  if (message === null) return without(messageId, 'NOT_COMPARABLE', { reasons: ['GONE'] });
  const { receivedAt } = message;
  const one = storedCase(message, mapsOf(versions.live));
  if (typeof one === 'string') return without(messageId, 'NOT_COMPARABLE', { receivedAt, reasons: [one] });

  const before = await runUnlessBusy(versions.deployed, one, time);
  if (!('result' in before)) return without(messageId, 'NOT_RUN', { receivedAt });
  const after = await runUnlessBusy(versions.saved, one, time);
  if (!('result' in after)) return without(messageId, 'NOT_RUN', { receivedAt });
  const [deployed, saved] = [before.result, after.result];
  const reasons = reasonsOf(versions, [[versions.deployed, deployed], [versions.saved, saved]]);
  const differences = reasons.includes('STOPPED') ? [] : resultDifferences(deployed, saved);
  return {
    message: {
      messageId, receivedAt, verdict: verdictOf(differences, reasons), reasons,
      differences: differences.map(({ metaDataId, what }) => ({ metaDataId, what })),
      asStored: deployed.outcome === 'NOT_RUN' ? null : isAsStored(message, deployed),
      durationMs: deployed.durationMs + saved.durationMs,
    },
    differences, deployed, saved,
  };
}

async function newest(channelId: string, last: number): Promise<readonly number[]> {
  const rows = await db.select({ id: messages.id }).from(messages)
    .where(and(eq(messages.channelId, channelId), eq(messages.processed, true)))
    .orderBy(desc(messages.id)).limit(last);
  return rows.map(({ id }) => id);
}

export class ChannelReplayService {
  /** Each message waits its turn twice, so other people's tests run between them. */
  static async replay(channelId: string, { messageIds, last }: ReplayInput, reads: MapsToRead, signal: AbortSignal): Promise<Result<ChannelReplay>> {
    return tryCatch(async () => {
      const versions = await versionsOf(channelId, reads);
      const time = new RunTime(signal);
      const replayed: ReplayedMessage[] = [];
      for (const id of new Set(messageIds ?? await newest(channelId, last ?? 0))) {
        replayed.push((await replayMessage(channelId, id, versions, time)).message);
      }
      return { ...versionsInfo(versions), messages: replayed };
    });
  }

  static async replayOne(channelId: string, messageId: number, reads: MapsToRead, signal: AbortSignal): Promise<Result<ReplayedMessageDetail>> {
    return tryCatch(async () => {
      const versions = await versionsOf(channelId, reads);
      const one = await replayMessage(channelId, messageId, versions, new RunTime(signal));
      if (one.message.reasons.includes('GONE')) throw new ServiceError('NOT_FOUND', `Message not found: ${String(messageId)}`);
      return { ...versionsInfo(versions), ...one };
    });
  }
}
