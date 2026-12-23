// Removes the DICOM images of deleted messages (#761, D-558, D-559). Each deletion leaves a row in
// image_removals, and this carries the rows out: a deleted or stopped channel has no listener to do it.

import { errorInfo } from '@galvanigraph/core-util';
import { actOnImage, forgetWaitingAssociations, imagesStay, storedImages, type ImageSettings } from '@galvanigraph/connectors';
import { dicomSourcePropertiesSchema, EVENT_NAME } from '@galvanigraph/core-models';
import { eq, sql, type SQL } from 'drizzle-orm';
import { tryCatch, type Result } from 'stderr-lib';
import { config } from '../config/index.js';
import { channelDeployments, channels } from '../db/schema/index.js';
import { getEngine } from '../engine.js';
import { resolveConfigReferences } from '../lib/config-references.js';
import { db } from '../lib/db.js';
import { emitEvent } from '../lib/event-emitter.js';
import { buildFileRoots } from '../lib/file-roots.js';
import logger from '../lib/logger.js';
import { ConfigMapService } from './config-map.service.js';
import { inputsLeftBehind, LEFT_BEHIND } from './input-state.js';

const RUN_EVERY_MS = 5 * 60_000;
/** A mount that is away can look like an empty folder. */
const FORGET_AFTER_MS = 7 * 24 * 60 * 60_000;
const ROWS_PER_RUN = 100_000;

/**
 * After a minute: a reprocess that had read the message before it was deleted has stored its own by then.
 * One that had to stay is looked at again after a day, since a folder can hold millions of images.
 */
const DUE = sql`created_at < now() - interval '1 minute' AND (looked_at IS NULL OR looked_at < now() - interval '1 day')`;

interface Removal {
  /** Null for the purge of the whole channel. */
  readonly messageId: number | null;
  readonly correlationId: string | null;
  readonly createdAt: Date;
  readonly firstLook: boolean;
}

interface Progress {
  /** Correlation ids. One can have several images, and be in more than one of these. */
  readonly removed: Set<string>;
  readonly waiting: Set<string>;
  readonly failed: Set<string>;
  readonly failures: string[];
  images: number;
}

interface Configured {
  readonly sourceConnectorType?: unknown;
  readonly sourceConnectorProperties?: unknown;
}

let stopping = false;

/**
 * Where the channel has its images: as it runs, else as it was deployed last, else as it is saved. Null
 * when it has no DICOM Listener in any of these.
 */
async function imageSettings(channelId: string): Promise<ImageSettings | null> {
  const [recorded] = await db.select({ channel: channelDeployments.channel }).from(channelDeployments).where(eq(channelDeployments.channelId, channelId));
  const [saved] = await db.select({ sourceConnectorType: channels.sourceConnectorType, sourceConnectorProperties: channels.sourceConnectorProperties }).from(channels).where(eq(channels.id, channelId));
  const candidates: readonly (Configured | undefined)[] = [getEngine().getRuntime(channelId)?.config, recorded?.channel, saved];
  const found = candidates.find((candidate) => candidate?.sourceConnectorType === 'DICOM');
  if (found === undefined) return null;
  const references = await ConfigMapService.references();
  if (!references.ok) throw references.error;
  const filled = resolveConfigReferences(found.sourceConnectorProperties as Record<string, unknown>, references.value);
  const { storageDir, postAction, moveToDirectory } = dicomSourcePropertiesSchema.parse(filled);
  return { channelId, storageDir, postAction, moveToDirectory, roots: buildFileRoots(config.FILE_CONNECTOR_ROOTS) };
}

async function dueRemovals(channelId: string): Promise<readonly Removal[]> {
  const { rows } = await db.execute<{ message_id: string | null; correlation_id: string | null; created_at: string; first_look: boolean }>(sql`
    SELECT message_id, correlation_id, created_at, looked_at IS NULL AS first_look FROM image_removals
    WHERE channel_id = ${channelId} AND ${DUE} ORDER BY message_id NULLS FIRST LIMIT ${ROWS_PER_RUN}
  `);
  return rows.map((row) => ({
    messageId: row.message_id === null ? null : Number(row.message_id), correlationId: row.correlation_id, createdAt: new Date(row.created_at), firstLook: row.first_look,
  }));
}

function theseRows(channelId: string, rows: readonly Removal[]): SQL {
  const messageIds = `{${rows.flatMap(({ messageId }) => messageId ?? []).join(',')}}`;
  const purge = rows.some(({ messageId }) => messageId === null);
  return sql`channel_id = ${channelId} AND (message_id = ANY(${messageIds}::bigint[]) OR (${purge} AND message_id IS NULL))`;
}

async function endRows(channelId: string, ended: readonly Removal[], stay: readonly Removal[]): Promise<void> {
  if (ended.length > 0) await db.execute(sql`DELETE FROM image_removals WHERE ${theseRows(channelId, ended)}`);
  if (stay.length > 0) await db.execute(sql`UPDATE image_removals SET looked_at = now() WHERE ${theseRows(channelId, stay)}`);
}

function tellRemoved(settings: ImageSettings, images: number, of: Readonly<Record<string, unknown>>): void {
  emitEvent({
    // Under DELETE and MOVE an image that was still there may not have reached every destination.
    level: 'WARN', name: EVENT_NAME.DICOM_IMAGES_REMOVED, outcome: 'SUCCESS',
    userId: null, channelId: settings.channelId, serverId: null, ipAddress: null,
    attributes: { images, action: settings.postAction === 'MOVE' ? 'moved' : 'deleted', postAction: settings.postAction, ...of },
  });
}

async function removeBatch(settings: ImageSettings, images: ReadonlyMap<string, readonly string[]>, progress: Progress): Promise<{ readonly ids: readonly string[]; readonly count: number }> {
  const states = await inputsLeftBehind(settings.channelId, [...images.keys()]);
  if (!states.ok) throw states.error;
  const goes = (id: string): boolean => {
    const state = states.value.get(id);
    return state === LEFT_BEHIND.NO_MESSAGE || (state === LEFT_BEHIND.DONE && settings.postAction !== 'WITH_MESSAGE');
  };
  const results = await Promise.all([...images].map(async ([id, files]) => {
    if (!goes(id)) {
      progress.waiting.add(id);
      return 0;
    }
    const failures = (await Promise.all(files.map((file) => actOnImage(file, settings)))).filter((failure) => failure !== null);
    if (failures.length > 0) progress.failed.add(id);
    progress.failures.push(...failures.map(({ message }) => message));
    if (failures.length < files.length) progress.removed.add(id);
    return files.length - failures.length;
  }));
  const ids = [...images.keys()].filter((_id, i) => (results[i] ?? 0) > 0);
  return { ids, count: results.reduce((sum, n) => sum + n, 0) };
}

/** Which rows are carried out, and which stay to be looked at again. One of which an image failed is due in the next run. */
function sortRows(rows: readonly Removal[], { removed, waiting, failed }: Progress): { readonly ended: readonly Removal[]; readonly stay: readonly Removal[]; readonly forgotten: readonly Removal[] } {
  const groups = { ended: [] as Removal[], stay: [] as Removal[], forgotten: [] as Removal[] };
  const has = (ids: ReadonlySet<string>, { correlationId }: Removal): boolean => (correlationId === null ? ids.size > 0 : ids.has(correlationId));
  for (const row of rows) {
    if (has(failed, row)) continue;
    if (has(waiting, row)) groups.stay.push(row);
    else if (has(removed, row)) groups.ended.push(row);
    else if (row.createdAt.getTime() < Date.now() - FORGET_AFTER_MS) groups.forgotten.push(row);
    else groups.stay.push(row);
  }
  return groups;
}

async function removeOf(channelId: string): Promise<void> {
  const rows = await dueRemovals(channelId);
  const settings = await imageSettings(channelId);
  if (settings === null || await imagesStay(settings)) {
    await endRows(channelId, rows, []);
    return;
  }
  const messagesOf = new Map<string, number[]>();
  for (const { correlationId, messageId } of rows) {
    if (correlationId !== null && messageId !== null) messagesOf.set(correlationId, [...messagesOf.get(correlationId) ?? [], messageId]);
  }
  const purge = rows.find(({ messageId }) => messageId === null);
  const ofPurge = purge === undefined ? {} : { purge: true, waitingAssociations: await forgetWaitingAssociations(settings, purge.createdAt) };
  const progress: Progress = { removed: new Set(), waiting: new Set(), failed: new Set(), failures: [], images: 0 };
  for await (const images of storedImages(settings, { correlationIds: new Set(messagesOf.keys()), writtenBefore: purge?.createdAt })) {
    if (stopping) return;
    const { ids, count } = await removeBatch(settings, images, progress);
    progress.images += count;
    if (count > 0) tellRemoved(settings, count, { messageIds: ids.flatMap((id) => messagesOf.get(id) ?? []), ...ofPurge });
  }
  // A purge that found nothing is told too, so that it shows that it was carried out.
  if (purge?.firstLook === true && progress.images === 0 && progress.failures.length === 0) tellRemoved(settings, 0, ofPurge);
  const { ended, stay, forgotten } = sortRows(rows, progress);
  await endRows(channelId, [...ended, ...forgotten], stay);
  if (settings.postAction === 'WITH_MESSAGE' && forgotten.length > 0) {
    logger.warn({ channelId, messageIds: forgotten.map(({ messageId }) => messageId) }, 'The DICOM images of deleted messages were not in the storage directory in 7 days, and are not looked for any more');
  }
  if (progress.failures.length > 0) throw new Error(`${String(progress.failures.length)} DICOM image(s) could not be removed: ${progress.failures.slice(0, 5).join('; ')}`);
}

/** Channels whose failure was told, until a run of theirs works again. */
const failing = new Set<string>();

function tellFailure(channelId: string, error: Error): void {
  logger.error({ channelId, ...errorInfo(error) }, 'The DICOM images of deleted messages could not be removed; they are kept, and it is tried again');
  if (failing.has(channelId)) return;
  failing.add(channelId);
  emitEvent({
    level: 'ERROR', name: EVENT_NAME.DICOM_IMAGES_REMOVED, outcome: 'FAILURE',
    userId: null, channelId, serverId: null, ipAddress: null,
    attributes: { errorMessage: error.message },
  });
}

/** One run over every channel with rows that are due. A channel that fails does not hold up the others. */
export async function removeImagesOfDeleted(): Promise<Result<void>> {
  return tryCatch(async () => {
    const { rows } = await db.execute<{ channel_id: string }>(sql`SELECT DISTINCT channel_id FROM image_removals WHERE ${DUE}`);
    for (const { channel_id: channelId } of rows) {
      if (stopping) return;
      const run = await tryCatch(removeOf(channelId));
      if (run.ok) failing.delete(channelId);
      else tellFailure(channelId, run.error);
    }
  });
}

let timer: ReturnType<typeof setInterval> | undefined;
let running: Promise<void> | null = null;

function run(): void {
  running ??= removeImagesOfDeleted().then((result) => {
    if (!result.ok) logger.error(errorInfo(result.error), 'Whether DICOM images of deleted messages are left could not be read; tried again');
  }).finally(() => { running = null; });
}

export function startImageRemoval(): void {
  stopping = false;
  run();
  timer ??= setInterval(run, RUN_EVERY_MS).unref();
}

/** Resolves once nothing of it is under way. */
export async function stopImageRemoval(): Promise<void> {
  stopping = true;
  clearInterval(timer);
  timer = undefined;
  await running;
}
