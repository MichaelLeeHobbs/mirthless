// A stored message as a case, for a replay (D-607): what came in, when, and what each partner answered then.

import { globalMapValue, parseStoredVariables } from '@galvanigraph/engine';
import type { ChannelTestCase, ChannelTestResult, ReplayReason } from '@galvanigraph/core-models';
import type { ConnectorDetail, MessageDetail } from '../services/message-query.service.js';
import type { CaseToRun } from '../services/channel-test-run.js';

/** The live maps, or null for one that the caller may not read. */
export interface LiveMaps {
  readonly configuration: ReadonlyArray<{ readonly category: string; readonly name: string; readonly value: string }> | null;
  readonly global: ReadonlyArray<{ readonly key: string; readonly value: string | null; readonly isJson: boolean }> | null;
}

export function mapsOf({ configuration, global }: LiveMaps): ChannelTestCase['maps'] {
  return {
    configuration: Object.fromEntries((configuration ?? []).map(({ category, name, value }) => [`${category}.${name}`, value])),
    global: Object.fromEntries((global ?? []).map((row) => [row.key, globalMapValue(row)])),
    // Of the running channel, and nobody stores it. The deploy scripts fill it.
    globalChannel: {},
  };
}

const DONE: ReadonlySet<string> = new Set(['SENT', 'FILTERED', 'ERROR']);

const destinationsOf = ({ connectors }: MessageDetail): readonly ConnectorDetail[] => connectors.filter((c) => c.metaDataId > 0);

/** Undefined when the partner was not asked, or what it answered is not known: the run then says that the answer is missing. */
function answerOf({ metaDataId, status, content }: ConnectorDetail): ChannelTestCase['answers'][number] | undefined {
  const { response, error, responseError } = content;
  // It could not be read whole then, and a script is told so.
  if (responseError !== undefined) return undefined;
  if (status === 'SENT') return response === undefined ? undefined : { metaDataId, status, content: response, final: false };
  // `error` is of the send; a script that failed before it has `processingError`. Final, because the queue has given up.
  return status === 'ERROR' && error !== undefined ? { metaDataId, status, content: response ?? '', error, final: true } : undefined;
}

export function storedCase(message: MessageDetail, maps: ChannelTestCase['maps']): CaseToRun | ReplayReason {
  const destinations = destinationsOf(message);
  if (!message.processed || !destinations.every((d) => DONE.has(d.status))) return 'NOT_FINISHED';
  const { raw, sourceMap } = message.connectors.find((c) => c.metaDataId === 0)?.content ?? {};
  const read = parseStoredVariables(sourceMap ?? null);
  if (raw === undefined || read === undefined || read === 'INVALID') return 'NOT_KEPT';
  // A loop that is gone is over (D-433).
  const { channelHops: _hops, ...rest } = read;
  return {
    given: { input: raw, sourceMap: rest, time: message.receivedAt, maps, answers: destinations.flatMap((d) => answerOf(d) ?? []), calls: [] },
    replayOf: { messageId: message.messageId, correlationId: message.correlationId },
  };
}

/** Whether the run gave what is stored for each destination, or null when that was not kept. */
export function isAsStored(message: MessageDetail, { outcome, destinations }: ChannelTestResult): boolean | null {
  const stored = destinationsOf(message);
  if (stored.some(({ status, content }) => status === 'SENT' && (content['sent'] === undefined || content['response'] === undefined))) return null;
  const source = message.connectors.find((c) => c.metaDataId === 0)?.status;
  const isLikeStored = ({ metaDataId, status, content }: ConnectorDetail): boolean => {
    const run = destinations.find((d) => d.metaDataId === metaDataId);
    return run?.status === status && run.content === (content['sent'] ?? null) && run.response === (content['responseTransformed'] ?? content['response'] ?? null);
  };
  return (source === 'FILTERED') === (outcome === 'FILTERED')
    && stored.every(isLikeStored)
    && destinations.every((d) => d.status === 'NOT_ROUTED' || stored.some((s) => s.metaDataId === d.metaDataId));
}
