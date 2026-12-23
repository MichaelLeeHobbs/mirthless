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
import { db, type DbTransaction } from '../lib/db.js';
import { emitEvent } from '../lib/event-emitter.js';
import { buildFileRoots } from '../lib/file-roots.js';
import logger from '../lib/logger.js';
import { ConfigMapService } from './config-map.service.js';
import { EventService } from './event.service.js';
import { inputsLeftBehind, LEFT_BEHIND } from './input-state.js';

const RUN_EVERY_MS = 5 * 60_000;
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
  /** An earlier run was cut off while it removed its images, and did not record how many. */
  readonly cutOff: boolean;
  /** Its images were not found for so long that they are not looked for any more. */
  readonly givenUp: boolean;
}

interface Run {
  readonly settings: ImageSettings;
  readonly rowsOf: ReadonlyMap<string, readonly Removal[]>;
  readonly purge: Removal | undefined;
  readonly ofPurge: Readonly<Record<string, unknown>>;
  /** The correlation ids of the images that were found. */
  readonly found: Set<string>;
  readonly failures: string[];
  images: number;
  waiting: boolean;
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
  const { rows } = await db.execute<{ message_id: string | null; correlation_id: string | null; created_at: string; first_look: boolean; removing: boolean; given_up: boolean }>(sql`
    SELECT message_id, correlation_id, created_at, looked_at IS NULL AS first_look, removing, coalesce(missing_since < now() - interval '7 days', false) AS given_up
    FROM image_removals WHERE channel_id = ${channelId} AND ${DUE} ORDER BY message_id NULLS FIRST LIMIT ${ROWS_PER_RUN}
  `);
  return rows.map((row) => ({
    messageId: row.message_id === null ? null : Number(row.message_id), correlationId: row.correlation_id, createdAt: new Date(row.created_at),
    firstLook: row.first_look, cutOff: row.removing, givenUp: row.given_up,
  }));
}

/** A purge is told by its time too: the channel can have been brought back, deleted and purged again since. */
function theseRows(channelId: string, rows: readonly Removal[]): SQL {
  const messageIds = `{${rows.flatMap(({ messageId }) => messageId ?? []).join(',')}}`;
  const purge = rows.find(({ messageId }) => messageId === null);
  const isPurge = purge === undefined ? sql`false` : sql`(message_id IS NULL AND date_trunc('milliseconds', created_at) = ${purge.createdAt.toISOString()}::timestamptz)`;
  return sql`channel_id = ${channelId} AND (message_id = ANY(${messageIds}::bigint[]) OR ${isPurge})`;
}

type Executor = Pick<typeof db, 'execute'>;

async function endRows(executor: Executor, channelId: string, rows: readonly Removal[]): Promise<void> {
  if (rows.length > 0) await executor.execute(sql`DELETE FROM image_removals WHERE ${theseRows(channelId, rows)}`);
}

async function lookAgainTomorrow(executor: Executor, channelId: string, rows: readonly Removal[], images: 'waiting' | 'missing'): Promise<void> {
  if (rows.length === 0) return;
  const missingSince = images === 'missing' ? sql`coalesce(missing_since, now())` : sql`NULL`;
  await executor.execute(sql`UPDATE image_removals SET looked_at = now(), missing_since = ${missingSince} WHERE ${theseRows(channelId, rows)}`);
}

/** False when the purge among them is not there any more, because the channel was brought back. */
async function beginRemoving(channelId: string, rows: readonly Removal[]): Promise<boolean> {
  const { rows: begun } = await db.execute<{ message_id: string | null }>(sql`UPDATE image_removals SET removing = true WHERE ${theseRows(channelId, rows)} RETURNING message_id`);
  return !rows.some(({ messageId }) => messageId === null) || begun.some(({ message_id: id }) => id === null);
}

async function tellRemoved(tx: DbTransaction, { settings, ofPurge }: Run, images: number, rows: readonly Removal[]): Promise<void> {
  await EventService.createInTx(tx, {
    // Under DELETE and MOVE an image that was still there may not have reached every destination.
    level: 'WARN', name: EVENT_NAME.DICOM_IMAGES_REMOVED, outcome: 'SUCCESS',
    userId: null, channelId: settings.channelId, serverId: null, ipAddress: null,
    attributes: {
      images, action: settings.postAction === 'MOVE' ? 'moved' : 'deleted', postAction: settings.postAction,
      messageIds: rows.flatMap(({ messageId }) => messageId ?? []), ...ofPurge, ...(rows.some(({ cutOff }) => cutOff) ? { cutOff: true } : {}),
    },
  });
}

/** False when the run has to end. */
async function removeBatch(run: Run, images: ReadonlyMap<string, readonly string[]>): Promise<boolean> {
  const { settings, rowsOf, purge } = run;
  const { channelId } = settings;
  const states = await inputsLeftBehind(channelId, [...images.keys()]);
  if (!states.ok) throw states.error;
  const goes = (id: string): boolean => {
    const state = states.value.get(id);
    return state === LEFT_BEHIND.NO_MESSAGE || (state === LEFT_BEHIND.DONE && settings.postAction !== 'WITH_MESSAGE');
  };
  const rowsWith = (ids: readonly string[]): Removal[] => ids.flatMap((id) => rowsOf.get(id) ?? []);
  const ids = [...images.keys()];
  for (const id of ids) run.found.add(id);
  const going = ids.filter(goes);
  run.waiting ||= going.length < ids.length;
  await lookAgainTomorrow(db, channelId, rowsWith(ids.filter((id) => !goes(id))), 'waiting');
  if (going.length === 0) return true;

  const begun = [...rowsWith(going), ...(purge === undefined ? [] : [purge])];
  if (!(await beginRemoving(channelId, begun))) return false;
  const failedIds = new Set<string>();
  let removed = 0;
  await Promise.all(going.flatMap((id) => (images.get(id) ?? []).map(async (file) => {
    const failure = await actOnImage(file, settings);
    if (failure === null) removed += 1;
    else {
      failedIds.add(id);
      run.failures.push(failure.message);
    }
  })));
  run.images += removed;
  await db.transaction(async (tx) => {
    if (removed > 0) await tellRemoved(tx, run, removed, begun);
    await endRows(tx, channelId, rowsWith(going.filter((id) => !failedIds.has(id))));
    await tx.execute(sql`UPDATE image_removals SET removing = false, missing_since = NULL WHERE ${theseRows(channelId, begun)}`);
  });
  return true;
}

/** The rows whose images were not in the folder. */
async function settleMissing(run: Run): Promise<void> {
  const { settings: { channelId, postAction }, rowsOf, found } = run;
  const rows = [...rowsOf].flatMap(([id, of]) => (found.has(id) ? [] : of));
  const cutOff = rows.filter((row) => row.cutOff);
  const givenUp = rows.filter((row) => !row.cutOff && row.givenUp);
  await db.transaction(async (tx) => {
    if (cutOff.length > 0) await tellRemoved(tx, run, 0, cutOff);
    await endRows(tx, channelId, [...cutOff, ...givenUp]);
    await lookAgainTomorrow(tx, channelId, rows.filter((row) => !row.cutOff && !row.givenUp), 'missing');
  });
  if (postAction === 'WITH_MESSAGE' && givenUp.length > 0) {
    logger.warn({ channelId, messageIds: givenUp.map(({ messageId }) => messageId) }, 'The DICOM images of deleted messages were not in the storage directory in 7 days, and are not looked for any more');
  }
}

async function settlePurge(run: Run, purge: Removal): Promise<void> {
  const { settings: { channelId } } = run;
  // Due again in the next run.
  if (run.failures.length > 0) return;
  await db.transaction(async (tx) => {
    // Told also when it found nothing, so that it shows that it was carried out.
    if (run.images === 0 && (purge.firstLook || purge.cutOff)) await tellRemoved(tx, run, 0, [purge]);
    if (run.waiting) await lookAgainTomorrow(tx, channelId, [purge], 'waiting');
    else if (run.images > 0 || purge.cutOff || purge.givenUp) await endRows(tx, channelId, [purge]);
    else await lookAgainTomorrow(tx, channelId, [purge], 'missing');
  });
}

async function removeOf(channelId: string): Promise<void> {
  const rows = await dueRemovals(channelId);
  const settings = await imageSettings(channelId);
  if (settings === null || await imagesStay(settings)) {
    await endRows(db, channelId, rows);
    return;
  }
  const rowsOf = new Map<string, Removal[]>();
  for (const row of rows) {
    if (row.correlationId !== null) rowsOf.set(row.correlationId, [...rowsOf.get(row.correlationId) ?? [], row]);
  }
  const purge = rows.find(({ messageId }) => messageId === null);
  const ofPurge = purge === undefined ? {} : { purge: true, waitingAssociations: await forgetWaitingAssociations(settings, purge.createdAt) };
  const run: Run = { settings, rowsOf, purge, ofPurge, found: new Set(), failures: [], images: 0, waiting: false };
  for await (const images of storedImages(settings, { correlationIds: new Set(rowsOf.keys()), writtenBefore: purge?.createdAt })) {
    if (stopping || !(await removeBatch(run, images))) return;
  }
  await settleMissing(run);
  if (purge !== undefined) await settlePurge(run, purge);
  if (run.failures.length > 0) throw new Error(`${String(run.failures.length)} DICOM image(s) could not be removed: ${run.failures.slice(0, 5).join('; ')}`);
}

/** Channels whose failure was told, until a run of theirs works again. */
const failing = new Set<string>();

function tellFailure(channelId: string, error: Error): void {
  logger.error({ channelId, ...errorInfo(error) }, 'Not every DICOM image of the deleted messages could be removed; it is tried again');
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
