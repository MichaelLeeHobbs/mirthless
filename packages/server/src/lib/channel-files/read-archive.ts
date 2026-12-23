import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { extract, type Extract, type Header } from 'tar-stream';
import { refuse } from './refuse.js';
import type { ExportedFile } from './tar.js';

/** Far more than a script or a channel.json needs. */
const MAX_FILE_BYTES = 10 * 1024 * 1024;

/** Two blocks of zeros end a tar. tar-stream reads one that was cut off between two entries as a whole one. */
const END_BYTES = 1024;

type TarEntry = Extract extends AsyncIterable<infer E> ? E : never;

interface Entry {
  readonly path: string;
  readonly type: Header['type'];
  readonly data: Buffer;
}

/** Anywhere in the archive, also outside what is read: an archive with such a path was not made by an export or by Git. */
function pathProblem(path: string): string | null {
  if ([...path].some((c) => c === '\\' || c < ' ')) return 'has a backslash or a control character in its path';
  if (path.startsWith('/') || /^[a-z]:/i.test(path)) return 'has an absolute path';
  return path.split('/').includes('..') ? 'has ".." in its path' : null;
}

function plainPath(path: string): string {
  return path.split('/').filter((part) => part !== '' && part !== '.').join('/');
}

/** What tar-stream says of a broken archive, in an entry too, is the sender's mistake and not the server's. */
async function* entriesIn(tar: Buffer): AsyncIterable<{ readonly header: Header; readonly data: Buffer }> {
  try {
    const entries: AsyncIterable<TarEntry> = Readable.from([tar]).pipe(extract());
    for await (const entry of entries) yield { header: entry.header, data: await buffer(entry) };
  } catch (err) {
    throw refuse('the archive is not a tar that can be read', { cause: err });
  }
}

async function entriesOf(tar: Buffer): Promise<readonly Entry[]> {
  if (tar.length < END_BYTES || tar.subarray(-END_BYTES).some((byte) => byte !== 0)) throw refuse('the archive is not a tar, or its end is missing. Unpack a .tar.gz or a ZIP first');
  const entries: Entry[] = [];
  for await (const { header: { name, type }, data } of entriesIn(tar)) {
    const problem = pathProblem(name);
    if (problem) throw refuse(`an entry of the archive, ${JSON.stringify(name)}, ${problem}`);
    entries.push({ path: plainPath(name), type, data });
  }
  return entries;
}

/** The folders that have `channels/<folder>/channel.json` in them; `git archive` can put any prefix before it. */
function prefixesOf(paths: readonly string[], root: string, jsonName: string): readonly string[] {
  const found = new Set<string>();
  for (const path of paths) {
    const parts = path.split('/');
    if (parts.at(-1) === jsonName && parts.at(-3) === root) found.add(parts.slice(0, -3).map((part) => `${part}/`).join(''));
  }
  return [...found];
}

function textOf({ path, data }: Entry): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
  } catch (err) {
    throw refuse(`${path} is not UTF-8`, { cause: err });
  }
}

function assertUsable(entry: Entry, seen: Set<string>): void {
  if (entry.type !== 'file' && entry.type !== 'contiguous-file') throw refuse(`${entry.path} is a ${String(entry.type)}, not a file`);
  if (entry.data.length > MAX_FILE_BYTES) throw refuse(`${entry.path} has more than ${String(MAX_FILE_BYTES)} bytes`);
  const same = entry.path.toLowerCase();
  if (seen.has(same)) throw refuse(`the archive has ${entry.path} twice`);
  seen.add(same);
}

/** The files under `root`, by their path in it. What is beside it is not read, but its paths are checked. */
export async function readArchive(tar: Buffer, root: 'channels' | 'libraries', jsonName: string): Promise<readonly ExportedFile[]> {
  const entries = await entriesOf(tar);
  const [prefix, ...others] = prefixesOf(entries.map((e) => e.path), root, jsonName);
  if (prefix === undefined) throw refuse(`the archive has no ${root}/<folder>/${jsonName}`);
  if (others.length > 0) throw refuse(`the archive has more than one ${root} folder: ${[prefix, ...others].map((p) => `${p}${root}`).join(', ')}`);
  const inside = entries.filter((e) => e.path.startsWith(`${prefix}${root}/`) && e.type !== 'directory');
  const seen = new Set<string>();
  return inside.map((entry) => {
    assertUsable(entry, seen);
    return { path: entry.path.slice(prefix.length + root.length + 1), text: textOf(entry) };
  });
}
