import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { moveWithoutReplacing } from '../file/file-move.js';
import { isMissing, resolveWithinRoots, type FileRoots } from '../file/file-roots.js';
import { folderWithinRoots } from '../file/file-write.js';
import { retryWhileInUse } from '../file-in-use.js';
import { fileHash, resolveImage, withoutPath } from './image-path.js';
import { pendingDirectory } from './pending-associations.js';

export const DICOM_POST_ACTION = {
  DELETE: 'DELETE',
  MOVE: 'MOVE',
  /** An image goes once no message about it is left, and not before (D-558). */
  WITH_MESSAGE: 'WITH_MESSAGE',
  NONE: 'NONE',
} as const;
export type DicomPostAction = typeof DICOM_POST_ACTION[keyof typeof DICOM_POST_ACTION];

/** Where a DICOM Listener has its images, and what becomes of them. */
export interface ImageSettings {
  readonly channelId: string;
  readonly storageDir: string;
  readonly postAction: DicomPostAction;
  readonly moveToDirectory: string;
  /** The directories storageDir and moveToDirectory must be in (FILE_CONNECTOR_ROOTS). */
  readonly roots: FileRoots;
}

/**
 * The actions under way, by file. Process-wide because a redeployed channel's listener starts while
 * the old one may still be deleting, and the server removes the images of deleted messages.
 */
const acting = new Map<string, { readonly channelId: string; readonly work: Promise<Error | null> }>();

/** An error about an image or its folder, without the name of the image (D-386). */
export function withoutImage(err: unknown, { moveToDirectory, roots, ...of }: ImageSettings): Error {
  // The storage directory is above the pending one.
  return withoutPath(err, [pendingDirectory(of), moveToDirectory, ...roots.allowed, ...roots.denied]);
}

/** Also with a move into the directory where they are. One that cannot be resolved fails each image, which raises the alert. */
export async function imagesStay({ postAction, storageDir, moveToDirectory, roots }: ImageSettings): Promise<boolean> {
  if (postAction !== DICOM_POST_ACTION.MOVE) return postAction === DICOM_POST_ACTION.NONE;
  const [from, to] = await Promise.all([storageDir, moveToDirectory].map((dir) => resolveWithinRoots(dir, roots).catch(() => null)));
  return from !== null && from === to;
}

/** The real path of a stored file. Throws for one that is not directly in the storage directory, as a link is not. */
async function storedFile(filePath: string, { storageDir, roots }: ImageSettings): Promise<string> {
  const dir = await resolveWithinRoots(storageDir, roots);
  const file = await resolveImage(filePath, roots);
  if (path.dirname(file) !== dir) {
    throw new Error(`DICOM file ${fileHash(filePath)} is not a file in the DICOM storage directory`);
  }
  return file;
}

async function deleteOrMove(file: string, { postAction, moveToDirectory, roots }: ImageSettings): Promise<void> {
  if (postAction === DICOM_POST_ACTION.NONE) throw new Error('The channel keeps its DICOM images');
  if (postAction !== DICOM_POST_ACTION.MOVE) {
    await retryWhileInUse(() => fs.unlink(file));
    return;
  }
  const target = await folderWithinRoots(moveToDirectory, roots);
  if (target === path.dirname(file)) return;
  await retryWhileInUse(() => moveWithoutReplacing(file, path.join(target, path.basename(file))));
}

/**
 * Delete or move one stored file, as the settings say. Null when that is done, or an earlier action did
 * it; with an error the file is where it was.
 *
 * Several can find an image done with at once. The second gets the result of the first, since Windows
 * gives no sound answer about a file that is being deleted (#742).
 */
export function actOnImage(filePath: string, settings: ImageSettings): Promise<Error | null> {
  const underWay = acting.get(filePath);
  if (underWay !== undefined) return underWay.work;
  const work = storedFile(filePath, settings)
    .then((file) => deleteOrMove(file, settings))
    .then(() => null, (err: unknown) => (isMissing(err) ? null : withoutImage(err, settings)))
    .finally(() => { acting.delete(filePath); });
  acting.set(filePath, { channelId: settings.channelId, work });
  return work;
}

export async function actionsEnd(channelId: string): Promise<void> {
  await Promise.all([...acting.values()].filter((action) => action.channelId === channelId).map(({ work }) => work));
}
