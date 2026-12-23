import { createHash } from 'node:crypto';
import { buffer } from 'node:stream/consumers';
import { Readable } from 'node:stream';
import { pack } from 'tar-stream';
import { byText } from './by-text.js';

export interface ExportedFile {
  readonly path: string;
  readonly text: string;
}

const YEAR_2000 = Date.UTC(2000, 0, 1);
const TWENTY_YEARS_IN_SECONDS = 20 * 365 * 24 * 60 * 60;

/** From the content: Git takes a file of the same size and the same date for one that has not changed (D-622). */
function dateOf(text: string): Date {
  const seconds = createHash('sha256').update(text).digest().readUInt32BE(0) % TWENTY_YEARS_IN_SECONDS;
  return new Date(YEAR_2000 + seconds * 1000);
}

/** Equal files give equal bytes: entries go by path, and nothing tells who made the archive or when. */
export async function toTar(files: readonly ExportedFile[]): Promise<Buffer> {
  const archive = pack();
  const written = buffer(Readable.from(archive));
  for (const { path, text } of byText(files, (file) => file.path)) {
    archive.entry({ name: path, mtime: dateOf(text), mode: 0o644, uid: 0, gid: 0 }, text);
  }
  archive.finalize();
  return written;
}
