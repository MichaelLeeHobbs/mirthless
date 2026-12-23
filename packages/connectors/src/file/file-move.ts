import * as fs from 'node:fs/promises';
import { retryWhileInUse } from '../file-in-use.js';
import { isMissing } from './file-roots.js';

/** With the properties of Node's own errors, by which the DICOM source keeps the paths out of its log lines (D-386). */
function nameTaken(from: string, to: string): Error {
  return Object.assign(new Error(`"${to}" already exists, so "${from}" was not moved there`), { code: 'EEXIST', syscall: 'move', path: to });
}

function isTaken(err: unknown): boolean {
  return err instanceof Error && 'code' in err && err.code === 'EEXIST';
}

/** Two names of one file, as a move that was cut off leaves it. One name reached by two paths (a folder mounted twice) has one link. */
async function areLinksOfOneFile(a: string, b: string): Promise<boolean> {
  const first = await fs.lstat(a, { bigint: true });
  const second = await fs.lstat(b, { bigint: true }).catch((err: unknown) => {
    if (isMissing(err)) return null;
    throw err;
  });
  return second !== null && first.ino === second.ino && first.dev === second.dev && first.nlink > 1n;
}

/** Takes the empty file away again, unless the rename that reported a failure did put `from` there. */
async function removeClaim(from: string, to: string): Promise<void> {
  await fs.lstat(from);
  if ((await fs.lstat(to)).size === 0) await retryWhileInUse(() => fs.unlink(to));
}

/** Where there are no hard links (FAT, some network shares, another user's file). A rename would replace a name taken since a check, so an empty file claims it. */
async function claimThenRename(from: string, to: string): Promise<void> {
  // On Windows the exclusive open can follow a link, and make the file it leads to.
  if (await fs.lstat(to).then(() => true, () => false)) throw nameTaken(from, to);
  try {
    await (await fs.open(to, 'wx')).close();
  } catch (err) {
    throw isTaken(err) ? nameTaken(from, to) : err;
  }
  try {
    await fs.rename(from, to);
  } catch (err) {
    await removeClaim(from, to).catch(() => undefined);
    throw err;
  }
}

/** Rejects with EEXIST, leaving both files as they are, when `to` exists: a rename would replace it. */
export async function moveWithoutReplacing(from: string, to: string): Promise<void> {
  try {
    await fs.link(from, to);
  } catch (err) {
    if (isTaken(err)) {
      // Unless an earlier move got as far as the link, the name is another file's.
      if (from === to || !await areLinksOfOneFile(from, to)) throw nameTaken(from, to);
    } else if (isMissing(err)) {
      throw err;
    } else {
      await claimThenRename(from, to);
      return;
    }
  }
  try {
    await fs.unlink(from);
  } catch (err) {
    // Gone under its old name already: it is where it should be.
    if (isMissing(err)) return;
    // Two names of one file: a later write to one would change the other. Only a copy that
    // still has its first name is taken away.
    if (await areLinksOfOneFile(from, to).catch(() => false)) await fs.unlink(to);
    throw err;
  }
}
