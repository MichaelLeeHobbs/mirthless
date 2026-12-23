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

async function isLink(target: string): Promise<boolean> {
  return fs.readlink(target).then(() => true, () => false);
}

/**
 * A path that does not exist yet (a folder a File destination will create) resolves
 * its nearest existing ancestor and keeps the missing names after it. What is being
 * deleted counts as missing, so `real` is where it was, and `deleting` is true.
 */
async function locate(target: string): Promise<{ readonly real: string; readonly deleting: boolean }> {
  let existing = path.resolve(target);
  let deleting = false;
  const missing: string[] = [];
  for (;;) {
    const parent = path.dirname(existing);
    try {
      const real = await realPath(existing);
      // The top of a drive letter that stands for a folder, or a link, does not say where the deleted folder was.
      if (!isBeingDeleted(real) || parent === existing || await isLink(existing)) return { real: path.join(real, ...missing), deleting };
      deleting = true;
    } catch (err) {
      if (!isMissing(err) || parent === existing) throw err;
    }
    missing.unshift(path.basename(existing));
    existing = parent;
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
