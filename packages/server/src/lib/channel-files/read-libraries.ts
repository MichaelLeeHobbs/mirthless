// The code template libraries of an export for Git (D-622).

import { createCodeTemplateLibrarySchema, createCodeTemplateSchema, idSchema } from '@galvanigraph/core-models';
import { z } from 'zod/v4';
import { readArchive } from './read-archive.js';
import { assertOnce, each, foldersOf, parsedAs, readFolder, type Json, type ScriptReader } from './read-json.js';

const libraryFileSchema = createCodeTemplateLibrarySchema.extend({
  id: idSchema,
  description: z.string().nullable(),
  channelIds: createCodeTemplateLibrarySchema.shape.channelIds.unwrap(),
  templates: z.array(createCodeTemplateSchema.omit({ libraryId: true }).extend({ id: idSchema, description: z.string().nullable() })),
});

export type LibraryFile = z.infer<typeof libraryFileSchema>;

function withCode(json: Json, scripts: ScriptReader): Json {
  return { ...json, templates: each(json['templates'], (t) => ({ ...t, code: scripts.text(t['code'], t['language']) })) };
}

export async function readLibraries(tar: Buffer): Promise<readonly LibraryFile[]> {
  const libraries = foldersOf('libraries', await readArchive(tar, 'libraries', 'library.json')).map((folder) => {
    const path = `${folder.path}/library.json`;
    return { path, library: parsedAs(libraryFileSchema, path, readFolder(folder, 'library.json', withCode)) };
  });
  assertOnce(libraries.map(({ path, library }) => [library.id, path]), 'library id');
  assertOnce(libraries.map(({ path, library }) => [library.name, path]), 'library name');
  assertOnce(libraries.flatMap(({ path, library }) => library.templates.map((t): [string, string] => [t.id, `${path}, template "${t.name}",`])), 'template id');
  return libraries.map(({ library }) => library);
}
