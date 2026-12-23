import * as fs from 'node:fs/promises';
import type { FileVersion } from '../quarantine-ledger.js';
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
