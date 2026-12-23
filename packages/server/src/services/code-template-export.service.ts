import { asc, inArray } from 'drizzle-orm';
import { tryCatch, type Result } from 'stderr-lib';
import { toScriptLanguage } from '@galvanigraph/core-models';
import { codeTemplateLibraries, codeTemplates, type CodeTemplate, type CodeTemplateLibrary } from '../db/schema/index.js';
import { gitArchive } from '../lib/channel-files/git-archive.js';
import { libraryFiles, type LibraryToExport } from '../lib/channel-files/library-files.js';
import { linksInScope, type ChannelScope } from '../lib/channel-scope.js';
import { db, type DbReader } from '../lib/db.js';
import { ServiceError } from '../lib/service-error.js';

/** `templates`: in the order of their ids, and also those of other libraries. */
export function libraryToExport(library: CodeTemplateLibrary, templates: readonly CodeTemplate[]): LibraryToExport {
  return {
    ...library,
    channelIds: library.channelIds ?? null,
    templates: templates.filter((t) => t.libraryId === library.id).map((t) => ({ ...t, language: toScriptLanguage(t.language) })),
  };
}

/** Those of `ids`, or all. In one snapshot or under a lock: one deleted between the two reads would have no templates. */
export async function librariesToExport(reader: DbReader, ids?: readonly string[]): Promise<readonly LibraryToExport[]> {
  const libraries = await reader.select().from(codeTemplateLibraries)
    .where(ids && inArray(codeTemplateLibraries.id, [...ids])).orderBy(asc(codeTemplateLibraries.id));
  const templates = await reader.select().from(codeTemplates)
    .where(ids && inArray(codeTemplates.libraryId, [...ids])).orderBy(asc(codeTemplates.id));
  return libraries.map((library) => libraryToExport(library, templates));
}

/** A file with fewer links than the library has would take them away when it is imported. */
function refuseHiddenLinks(libraries: readonly LibraryToExport[], scope: ChannelScope): void {
  const hidden = libraries.filter(({ channelIds }) => channelIds !== null && linksInScope(channelIds, scope).outsideScopeCount > 0);
  if (hidden.length === 0) return;
  const names = hidden.map(({ name }) => `"${name}"`).join(', ');
  throw new ServiceError('FORBIDDEN', `Nothing was exported: ${names} also link to channels that you may not read, and a file without those links would remove them`);
}

export class CodeTemplateExportService {
  /** A tar of files for Git (D-622). */
  static async exportFiles(scope: ChannelScope): Promise<Result<Buffer>> {
    return tryCatch(async () => {
      const libraries = await db.transaction((tx) => librariesToExport(tx), { isolationLevel: 'repeatable read', accessMode: 'read only' });
      refuseHiddenLinks(libraries, scope);
      return gitArchive('libraries', libraries.flatMap(libraryFiles));
    });
  }
}
