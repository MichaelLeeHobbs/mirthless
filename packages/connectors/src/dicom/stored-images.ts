// For the server, which removes the images of deleted messages: a deleted or stopped channel has no listener (D-559).

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { resolveWithinRoots } from '../file/file-roots.js';
import { createConnectorLogger } from '../logger.js';
import { withoutImage, type ImageSettings } from './image-action.js';
import { ASSOCIATION_PREFIX, correlationIdOf, isKept } from './image-name.js';
import { PendingAssociations } from './pending-associations.js';

/** One lookup in the database answers for this many. */
const IMAGES_PER_BATCH = 500;

export interface WantedImages {
  /** The correlation ids of their messages. An image that a waiting association names is left out. */
  readonly correlationIds: ReadonlySet<string>;
  /** Also every image of the channel that was written before this, a waiting association's too. */
  readonly writtenBefore?: Date | undefined;
}

/**
 * The images that a channel stored, by the correlation id of their message, some at a time. An image that
 * was stored to stay is never among them. Throws when the folder is not there.
 */
export async function* storedImages(settings: ImageSettings, { correlationIds, writtenBefore }: WantedImages): AsyncGenerator<ReadonlyMap<string, readonly string[]>> {
  let batch = new Map<string, string[]>();
  let size = 0;
  try {
    const dir = await resolveWithinRoots(settings.storageDir, settings.roots);
    const pending = new Set(await new PendingAssociations({ ...settings, logger: createConnectorLogger('DICOM') }).ids());
    const isWanted = async (id: string, file: string): Promise<boolean> => {
      if (correlationIds.has(id) && !pending.has(`${ASSOCIATION_PREFIX}${id}`)) return true;
      return writtenBefore !== undefined && fs.stat(file).then(({ mtime }) => mtime < writtenBefore, () => false);
    };
    for await (const { name } of await fs.opendir(dir)) {
      const file = path.join(dir, name);
      const id = correlationIdOf(file, settings.channelId);
      if (id === null || isKept(file) || !(await isWanted(id, file))) continue;
      batch.set(id, [...batch.get(id) ?? [], file]);
      size += 1;
      if (size < IMAGES_PER_BATCH) continue;
      yield batch;
      batch = new Map();
      size = 0;
    }
  } catch (err) {
    throw withoutImage(err, settings);
  }
  if (size > 0) yield batch;
}

/** Forget the associations of a channel that waited for their message before then. How many there were. */
export async function forgetWaitingAssociations(settings: ImageSettings, before: Date): Promise<number> {
  try {
    return await new PendingAssociations({ ...settings, logger: createConnectorLogger('DICOM') }).forget(before);
  } catch (err) {
    throw withoutImage(err, settings);
  }
}
