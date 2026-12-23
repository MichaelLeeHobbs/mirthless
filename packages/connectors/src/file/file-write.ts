import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import { resolveWithinRoots, type FileRoots } from './file-roots.js';

// Windows has no O_NOFOLLOW.
const OPEN = constants.O_WRONLY | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0);

const FLAGS = {
  append: OPEN | constants.O_APPEND,
  // Emptied only once it is known which file was opened.
  replace: OPEN,
  /** Rejects with EEXIST when the name is taken. */
  new: OPEN | constants.O_EXCL,
} as const;

/** Linux tells which file is open, whatever its path leads to by now. Null elsewhere. */
async function pathOfOpen(file: fs.FileHandle): Promise<string | null> {
  if (process.platform !== 'linux') return null;
  return fs.readlink(`/proc/self/fd/${String(file.fd)}`).catch(() => null);
}

/**
 * Opens a file to write, and checks it against the roots again once it is open and before anything
 * is in it, since its folder can be swapped for a link after the first check (D-564). `name` is as
 * for {@link resolveWithinRoots}. The caller closes the file.
 */
export async function openWithinRoots(target: string, how: keyof typeof FLAGS, roots: FileRoots, name?: string): Promise<fs.FileHandle> {
  const real = await resolveWithinRoots(target, roots, name);
  const file = await fs.open(real, FLAGS[how]).catch(async (err: unknown) => {
    // The name became a link since: say where it leads, if that is outside.
    if (err instanceof Error && 'code' in err && err.code === 'ELOOP') await resolveWithinRoots(target, roots, name);
    throw err;
  });
  try {
    const opened = await pathOfOpen(file) ?? real;
    // A mount without case can name a folder in another case than the roots do.
    await resolveWithinRoots(opened.toLowerCase() === real.toLowerCase() ? real : opened, roots, name);
    if (how === 'replace') await file.truncate(0);
    return file;
  } catch (err) {
    await file.close();
    // Empty, and made here, wherever that was.
    if (how === 'new') await fs.rm(real, { force: true }).catch(() => undefined);
    throw err;
  }
}

/** {@link openWithinRoots}, all of `data`, and the close. */
export async function writeWithinRoots(target: string, data: string | Uint8Array, how: keyof typeof FLAGS, roots: FileRoots): Promise<void> {
  const file = await openWithinRoots(target, how, roots);
  try {
    await file.writeFile(data);
  } finally {
    await file.close();
  }
}

/** The real path of a folder to put files in, made when it is not there. */
export async function folderWithinRoots(target: string, roots: FileRoots): Promise<string> {
  await fs.mkdir(await resolveWithinRoots(target, roots), { recursive: true });
  return resolveWithinRoots(target, roots);
}
