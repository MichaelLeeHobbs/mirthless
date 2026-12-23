// A channel author picks the directory, so without a limit a deployer could read the
// server's .env or overwrite its code (GHSA-r434-hwqg-cvcw, D-315).

import * as fs from 'node:fs/promises';
import * as path from 'node:path';

export interface FileRoots {
  readonly allowed: readonly string[];
  /** Directories refused even inside an allowed root: the server's install and configuration. */
  readonly denied: readonly string[];
}

export const NO_FILE_ROOTS: FileRoots = { allowed: [], denied: [] };

/** Kernel and device trees, refused whatever the roots say. `/proc/self/environ` holds the server's secrets. */
const SYSTEM_DENIED: readonly string[] = ['/proc', '/sys', '/dev'];

/** True when a filesystem call failed because the path does not exist. */
export function isMissing(err: unknown): boolean {
  return err instanceof Error && 'code' in err && err.code === 'ENOENT';
}

/**
 * Windows moves what is being deleted to a folder of the volume's own, and `realpath` can give that
 * path while something still has it open (#784).
 */
function isBeingDeleted(real: string): boolean {
  return process.platform === 'win32' && isWithin(real, path.join(path.parse(real).root, '$Extend', '$Deleted'));
}

/**
 * On Windows `realpath` fails with EBADF for what goes away between its two steps, opening it and
 * asking its name (#784). A second look says what became of it.
 */
async function realPath(target: string): Promise<string> {
  try {
    return await fs.realpath(target);
  } catch (err) {
    if (process.platform !== 'win32' || !(err instanceof Error && 'code' in err && err.code === 'EBADF')) throw err;
    return fs.realpath(target);
  }
}

/** Linux's own limit. A longer chain is a ring that was closed while it was followed. */
const MAX_LINKS = 40;

/** Where a link leads, whether or not anything is there. Null for what is no link. */
async function linkTarget(link: string): Promise<string | null> {
  let to: string;
  try {
    to = await fs.readlink(link);
  } catch (err) {
    if (isMissing(err) || (err instanceof Error && 'code' in err && err.code === 'EINVAL')) return null;
    throw err;
  }
  const folder = await realPath(path.dirname(link));
  if (process.platform === 'win32') return path.resolve(folder, to);
  // Not joined: that would take a `..` before the links ahead of it, and the system takes it after them.
  return path.isAbsolute(to) ? to : `${folder}/${to}`;
}

/** Null when nothing is there. */
async function realPathOrNull(target: string): Promise<string | null> {
  try {
    return await realPath(target);
  } catch (err) {
    if (isMissing(err) && path.dirname(target) !== target) return null;
    throw err;
  }
}

/**
 * A path that does not exist yet (a folder a File destination will create) resolves
 * its nearest existing ancestor and keeps the missing names after it. A link to what does not exist
 * is followed, since a write would make it there. What is being deleted counts as missing, so
 * `real` is where it was, and `deleting` is true.
 */
async function locate(target: string): Promise<{ readonly real: string; readonly deleting: boolean }> {
  let deleting = false;
  let links = 0;
  let real = target;
  let before: number;
  do {
    before = links;
    const found = await follow(real, () => { links += 1; if (links > MAX_LINKS) throw new Error('The path leads through too many links'); });
    real = found.real;
    deleting ||= found.deleting;
  } while (links > before);
  return { real, deleting };
}

/** One pass of {@link locate}. When it followed a link, `real` can hold another: a `..` in it can take away a name that does not exist, and leave one that was not looked at. */
async function follow(target: string, followed: () => void): Promise<{ readonly real: string; readonly deleting: boolean }> {
  let existing = path.resolve(target);
  let deleting = false;
  const missing: string[] = [];
  for (;;) {
    const real = await realPathOrNull(existing);
    const parent = path.dirname(existing);
    // The top of a drive letter that stands for a folder does not say where the deleted folder was, and nor does a path that was asked for there.
    if (real !== null && (!isBeingDeleted(real) || parent === existing || isBeingDeleted(existing))) return { real: path.join(real, ...missing), deleting };
    deleting ||= real !== null;
    const to = await linkTarget(existing);
    if (to === null) {
      missing.unshift(path.basename(existing));
      existing = parent;
    } else {
      followed();
      existing = to;
    }
  }
}

async function realPathOf(target: string): Promise<string> {
  return (await locate(target)).real;
}

export function isWithin(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * Call it at deploy and again before each read, move or write, so a directory
 * later swapped for a symlink is caught. `name` is what its errors call the path.
 */
export async function resolveWithinRoots(target: string, roots: FileRoots, name = `File connector path "${target}"`): Promise<string> {
  if (!path.isAbsolute(target)) {
    throw new Error(`${name} must be absolute`);
  }
  const { real, deleting } = await locate(target);
  const denied = await Promise.all([...SYSTEM_DENIED, ...roots.denied].map(realPathOf));
  if (denied.some((dir) => isWithin(real, dir))) {
    throw new Error(`${name} is in one of the server's own directories, which File connectors may not use`);
  }
  if (roots.allowed.length === 0) {
    throw new Error('File connectors are turned off: FILE_CONNECTOR_ROOTS is not set. List the directories File connectors may use in it.');
  }
  const allowed = await Promise.all(roots.allowed.map(realPathOf));
  if (!allowed.some((dir) => isWithin(real, dir))) {
    throw new Error(`${name} is outside FILE_CONNECTOR_ROOTS`);
  }
  if (deleting) {
    // Without the code ENOENT: callers take that as nothing left to do, and this is a refusal.
    throw new Error(`${name} is gone (ENOENT): Windows is still deleting it, or a folder it is in`);
  }
  return real;
}
