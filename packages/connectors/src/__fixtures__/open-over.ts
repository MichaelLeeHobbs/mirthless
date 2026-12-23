import { constants } from 'node:fs';
import type { appendFile, FileHandle, writeFile } from 'node:fs/promises';

/** An `open` for a test that replaces the file system: what is written to its files goes to these two, with the path. */
export function openOver(fs: { readonly writeFile: typeof writeFile; readonly appendFile?: typeof appendFile }) {
  return async (file: string, flags: number): Promise<FileHandle> => ({
    fd: 3,
    truncate: async (): Promise<void> => undefined,
    close: async (): Promise<void> => undefined,
    writeFile: async (data: Buffer | string): Promise<void> => ((flags & constants.O_APPEND) !== 0 && fs.appendFile ? fs.appendFile : fs.writeFile)(file, data),
  }) as unknown as FileHandle;
}
