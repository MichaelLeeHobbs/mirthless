import { Readable } from 'node:stream';
import { extract, type Header } from 'tar-stream';
import { describe, it, expect } from 'vitest';
import { isServiceError } from '../../service-error.js';
import { gitArchive } from '../git-archive.js';
import { libraryFiles, type LibraryToExport } from '../library-files.js';

async function headersOf(archive: Buffer): Promise<readonly Header[]> {
  const headers: Header[] = [];
  for await (const entry of Readable.from([archive]).pipe(extract())) {
    headers.push(entry.header);
    entry.resume();
  }
  return headers;
}

const LIBRARY: LibraryToExport = {
  id: '91bd04c7-0000-4000-8000-000000000001', name: 'HL7 helpers', description: null, channelIds: ['b', 'a'],
  templates: [
    { id: '22222222-0000-4000-8000-000000000001', name: 'Format name', description: 'x', type: 'FUNCTION', language: 'TYPESCRIPT', code: 'f();', contexts: ['b', 'a'] },
    { id: '11111111-0000-4000-8000-000000000001', name: 'format-name', description: 'x', type: 'FUNCTION', language: 'JAVASCRIPT', code: 'g();', contexts: [] },
    { id: '33333333-0000-4000-8000-000000000001', name: 'Age', description: 'x', type: 'FUNCTION', language: 'JAVASCRIPT', code: '', contexts: [] },
  ],
};

describe('an archive for Git', () => {
  it('has the files by path, with the rule that keeps their line ends, and the library with its templates', async () => {
    const headers = await headersOf(await gitArchive('libraries', libraryFiles(LIBRARY)));
    expect(headers.map((h) => [h.name, h.type, h.mode, h.uid, h.gid])).toEqual([
      ['libraries/.gitattributes', 'file', 0o644, 0, 0],
      ['libraries/hl7-helpers-91bd04c7/format-name-11111111.js', 'file', 0o644, 0, 0],
      ['libraries/hl7-helpers-91bd04c7/format-name-22222222.ts', 'file', 0o644, 0, 0],
      ['libraries/hl7-helpers-91bd04c7/library.json', 'file', 0o644, 0, 0],
    ]);
  });

  it('is the same whatever order the database returned a library in', async () => {
    const other = { ...LIBRARY, channelIds: ['a', 'b'], templates: [...LIBRARY.templates].reverse().map((t) => ({ ...t, contexts: [...t.contexts].reverse() })) };
    expect((await gitArchive('libraries', libraryFiles(LIBRARY))).equals(await gitArchive('libraries', libraryFiles(other)))).toBe(true);
  });

  it('dates a file by its content, so that Git sees an edit that keeps the size', async () => {
    const dates = async (text: string): Promise<readonly (Date | undefined)[]> =>
      (await headersOf(await gitArchive('channels', [{ path: 'channels/a/x.js', text }, { path: 'channels/a/y.js', text: 'y' }]))).map((h) => h.mtime);
    const [, x3, y3] = await dates('retry(3);');
    const [, x5, y5] = await dates('retry(5);');
    expect(x3).not.toEqual(x5);
    expect(y3).toEqual(y5);
    expect(await dates('retry(3);')).toEqual(await dates('retry(3);'));
  });

  it('refuses two that would be written to one folder, and names it', async () => {
    const file = { path: 'channels/adt-3f2a9c1e/channel.json', text: '{}' };
    const refused = await gitArchive('channels', [file, file]).then(() => null, (err: unknown) => err);
    expect(isServiceError(refused, 'CONFLICT')).toBe(true);
    expect(String((refused as Error).message)).toContain('channels/adt-3f2a9c1e/channel.json');
  });
});
