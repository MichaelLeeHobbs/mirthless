import { Readable } from 'node:stream';
import { text } from 'node:stream/consumers';
import { extract } from 'tar-stream';
import { toTar } from '../src/lib/channel-files/tar.js';

/** The files of a tar, by path. */
export async function filesOf(tar: Buffer): Promise<Readonly<Record<string, string>>> {
  const files: Record<string, string> = {};
  for await (const entry of Readable.from([tar]).pipe(extract())) files[entry.header.name] = await text(entry);
  return files;
}

/** `change`: undefined leaves the file out. */
export async function changedTar(tar: Buffer, change: (path: string, text: string) => string | undefined): Promise<Buffer> {
  return toTar(Object.entries(await filesOf(tar)).flatMap(([path, content]) => {
    const changed = change(path, content);
    return changed === undefined ? [] : [{ path, text: changed }];
  }));
}
