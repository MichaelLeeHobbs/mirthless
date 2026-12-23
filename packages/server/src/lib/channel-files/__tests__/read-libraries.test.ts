import { describe, it, expect } from 'vitest';
import { changedTar } from '../../../../test/tar-files.js';
import { gitArchive } from '../git-archive.js';
import { libraryFiles, type LibraryToExport } from '../library-files.js';
import { readLibraries } from '../read-libraries.js';

const CHANNEL = '00000000-0000-4000-8000-000000000001';

const LIBRARY: LibraryToExport = {
  id: '91bd04c7-0000-4000-8000-000000000001', name: 'HL7 helpers', description: null, channelIds: [CHANNEL],
  templates: [
    { id: '11111111-0000-4000-8000-000000000001', name: 'Age', description: '', type: 'CODE_BLOCK', language: 'JAVASCRIPT', code: '', contexts: [] },
    { id: '22222222-0000-4000-8000-000000000001', name: 'Format name', description: 'a\nb', type: 'FUNCTION', language: 'TYPESCRIPT', code: 'f();\r\n', contexts: ['CHANNEL_DEPLOY', 'SOURCE_RECEIVER'] },
  ],
};

const OTHER: LibraryToExport = { id: '3f2a9c1e-0000-4000-8000-000000000001', name: 'For all', description: 'x', channelIds: null, templates: [] };

const archive = (...libraries: readonly LibraryToExport[]): Promise<Buffer> => gitArchive('libraries', libraries.flatMap(libraryFiles));

describe('reading the files of code template libraries', () => {
  it('gives back exactly what was exported', async () => {
    expect(await readLibraries(await archive(LIBRARY, OTHER))).toEqual(expect.arrayContaining([LIBRARY, OTHER]));
  });

  it.each<[string, readonly LibraryToExport[], (path: string, text: string) => string | undefined, string]>([
    ['a template without its file', [LIBRARY], (path, text) => (path.endsWith('.ts') ? undefined : text), 'format-name.ts is named in the JSON'],
    ['a context that no script has', [LIBRARY], (_path, text) => text.replace('SOURCE_RECEIVER', 'NOWHERE'), 'library.json cannot be used'],
    ['a library without its links, which could mean every channel', [LIBRARY], (_path, text) => text.replace('"channelIds"', '"channelId"'), 'channelIds'],
    ['two libraries with one name', [LIBRARY, { ...OTHER, name: LIBRARY.name }], (_path, text) => text, 'have the same library name, HL7 helpers'],
    ['two libraries with one id', [LIBRARY, { ...OTHER, id: LIBRARY.id }], (_path, text) => text, 'have the same library id'],
    ['a template in two libraries', [LIBRARY, { ...OTHER, templates: LIBRARY.templates }], (_path, text) => text, 'have the same template id'],
  ])('refuses %s', async (_what, libraries, change, reason) => {
    await expect(archive(...libraries).then((tar) => changedTar(tar, change)).then(readLibraries)).rejects.toThrow(reason);
  });
});
