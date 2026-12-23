// Stored messages through the deployed and the saved version of a channel (D-607). What it gives is PHI: the
// caller records the read before it answers.

import { isDeepStrictEqual } from 'node:util';
import { tryCatch, type Result } from 'stderr-lib';
import { and, desc, eq } from 'drizzle-orm';
import type {
  ChannelReplay, ChannelTestResult, ReplayedMessage, ReplayedMessageDetail, ReplayedVersions, ReplayInput, ReplayReason, ReplayVerdict, TestDifference,
} from '@galvanigraph/core-models';
import { QUEUE_MODE } from '@galvanigraph/core-models';
import { resultDifferences } from '@galvanigraph/core-util';
import { isAsStored, mapsOf, storedCase, type LiveMaps } from '../channel-test/stored-case.js';
import { messages } from '../db/schema/index.js';
import { db } from '../lib/db.js';
import { foundOrThrow, ServiceError, valueOrThrow } from '../lib/service-error.js';
import { RunTime, runUnlessBusy, tested, type Tested } from './channel-test-run.js';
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
  /** Of either version, whatever the message. */
  readonly unread: ReadonlySet<'CONFIGURATION' | 'GLOBAL_MAP' | 'GLOBAL_CHANNEL_MAP'>;
  readonly readsAnswerStatus: boolean;
  /** The destinations of the deployed version that have a queue. */
  readonly queued: ReadonlySet<number>;
}

/** One message, with all that came out. */
interface Replayed {
  readonly message: ReplayedMessage;
  readonly differences: readonly TestDifference[];
  readonly deployed: ChannelTestResult | null;
  readonly saved: ChannelTestResult | null;
}

interface Code {
  readonly atDeploy: string;
  readonly ofMessages: string;
}

/** Every text in it, a line each, so that a quote is a quote. */
function textsIn(value: unknown): string {
  const texts: string[] = [];
  JSON.stringify(value, (_key, part: unknown) => {
    if (typeof part === 'string') texts.push(part);
    return part;
  });
  return texts.join('\n');
}

function codeOf({ channel, templates, globalScripts: { deploy, preprocessor, postprocessor } }: DeploymentBundle): Code {
  const own = channel.scripts.filter((s) => s.scriptType === 'DEPLOY');
  return {
    atDeploy: textsIn([deploy, own]),
    ofMessages: textsIn([
      templates, preprocessor, postprocessor, channel.scripts.filter((s) => s.scriptType !== 'DEPLOY' && s.scriptType !== 'UNDEPLOY'), channel.filters, channel.transformers,
      channel.destinations.map((d) => [d.responseTransformer, d.connectorType === 'JAVASCRIPT' ? d.properties : null]),
    ]),
  };
}

/** By their text, so in doubt they do. */
const readsAnswerStatus = ({ ofMessages }: Code): boolean => /statusCode|headers/.test(ofMessages);
const usesConfiguration = ({ atDeploy, ofMessages }: Code): boolean => /\$cfg\b|configMap/.test(`${atDeploy}\n${ofMessages}`);

const READ_OF_GLOBAL_CHANNEL_MAP = /(?:\$gc|globalChannelMap\.get)\(\s*(['"])([^'"\\]+)\1\s*\)/g;

/** Not for a table that the deploy scripts fill and the others only read, each entry by its name. */
function needsEarlierMessages({ atDeploy, ofMessages }: Code): boolean {
  const others = ofMessages.replace(READ_OF_GLOBAL_CHANNEL_MAP, '');
  const isFilled = (key: string): boolean => atDeploy.includes(`'${key}'`) || atDeploy.includes(`"${key}"`);
  return /\$gc\b|globalChannelMap|GLOBAL_CHANNEL/.test(others) || Array.from(ofMessages.matchAll(READ_OF_GLOBAL_CHANNEL_MAP), (m) => m[2] ?? '').some((key) => !isFilled(key));
}

async function versionsOf(channelId: string, reads: MapsToRead): Promise<Versions> {
  const [deployed, saved, globalMap] = await Promise.all([tested(channelId, 'DEPLOYED'), tested(channelId, 'SAVED'), GlobalMapService.list()]);
  const rows = valueOrThrow(globalMap);
  // One reading of the map for both. An entry without a value cannot be given, so a channel that names it is not comparable.
  const { entries } = deployed;
  const given = entries.flatMap(({ value, ...name }) => (value === null ? [] : [{ ...name, value }]));
  const code = [codeOf(deployed.bundle), codeOf(saved.bundle)];
  const unread: ReadonlyArray<readonly ['CONFIGURATION' | 'GLOBAL_MAP' | 'GLOBAL_CHANNEL_MAP', boolean]> = [
    // The names that a script puts together are in no text.
    ['CONFIGURATION', !reads.configuration && entries.length > 0 && code.some(usesConfiguration)],
    ['GLOBAL_MAP', !reads.globalMap && rows.length > 0],
    ['GLOBAL_CHANNEL_MAP', code.some(needsEarlierMessages)],
  ];
  return {
    deployed, saved: { ...saved, entries },
    live: { configuration: reads.configuration ? given : null, global: reads.globalMap ? rows : null },
    unread: new Set(unread.filter(([, is]) => is).map(([reason]) => reason)),
    readsAnswerStatus: code.some(readsAnswerStatus),
    queued: new Set(deployed.bundle.channel.destinations.filter((d) => d.queueMode !== QUEUE_MODE.NEVER).map((d) => d.metaDataId)),
  };
}

function versionsInfo({ deployed: { bundle: { channel: before } }, saved: { bundle: { channel: after } } }: Versions): ReplayedVersions {
  const source = [before, after].map((c) => [c.sourceConnectorType, c.sourceConnectorProperties]);
  const changed = after.destinations.filter((d) => {
    const was = before.destinations.find((b) => b.metaDataId === d.metaDataId);
    return was !== undefined && !(was.connectorType === d.connectorType && was.queueMode === d.queueMode && isDeepStrictEqual(was.properties, d.properties));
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
    ['CONFIGURATION', versions.unread.has('CONFIGURATION') || any((r) => r.missing.configuration.length > 0)],
    ['GLOBAL_MAP', versions.unread.has('GLOBAL_MAP')],
    ['GLOBAL_CHANNEL_MAP', versions.unread.has('GLOBAL_CHANNEL_MAP')],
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
  const one = storedCase(message, mapsOf(versions.live), versions.queued);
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
      // What the run lacked can be all that is different.
      asStored: reasonsOf(versions, [[versions.deployed, deployed]]).length > 0 ? null : isAsStored(message, deployed),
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
