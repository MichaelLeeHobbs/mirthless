import * as fs from 'node:fs/promises';
import { retryWhileInUse } from '../file-in-use.js';
import { sameVersion, type FileVersion } from '../quarantine-ledger.js';
import { isMissing } from './file-roots.js';

/** Null when the file is gone. */
export async function versionOf(fullPath: string): Promise<FileVersion | null> {
  try {
    const stat = await fs.stat(fullPath);
    return { modifyTime: stat.mtimeMs, size: stat.size };
  } catch (err) {
    if (isMissing(err)) return null;
    throw err;
  }
}

/** {@link retryWhileInUse} for an `act` that takes away or replaces `file`: not once another one is there. */
export async function retryUnlessWritten(file: string, act: () => Promise<void>, signal?: AbortSignal): Promise<void> {
  let first: FileVersion | null | undefined;
  await retryWhileInUse(async () => {
    const now = await versionOf(file);
    if (first === undefined) first = now;
    else if (now !== null && (first === null || !sameVersion(first, now))) {
      throw new Error('The file was in use and has been written again since, so it was left as it is');
    }
    await act();
  }, signal);
}
