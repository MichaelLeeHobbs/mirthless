import { asc } from 'drizzle-orm';
import { tryCatch, type Result } from 'stderr-lib';
import { toScriptLanguage } from '@galvanigraph/core-models';
import { codeTemplateLibraries, codeTemplates } from '../db/schema/index.js';
import { gitArchive } from '../lib/channel-files/git-archive.js';
import { libraryFiles, type LibraryToExport } from '../lib/channel-files/library-files.js';
import { linksInScope, type ChannelScope } from '../lib/channel-scope.js';
import { db } from '../lib/db.js';
import { ServiceError } from '../lib/service-error.js';

/** In one snapshot: a library deleted between two reads would be exported without its templates. */
function readLibraries(): Promise<readonly LibraryToExport[]> {
  return db.transaction(async (tx) => {
    const libraries = await tx.select().from(codeTemplateLibraries).orderBy(asc(codeTemplateLibraries.id));
    const templates = await tx.select().from(codeTemplates).orderBy(asc(codeTemplates.id));
    return libraries.map((library) => ({
      ...library,
      channelIds: library.channelIds ?? null,
      templates: templates.filter((t) => t.libraryId === library.id).map((t) => ({ ...t, language: toScriptLanguage(t.language) })),
    }));
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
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
      const libraries = await readLibraries();
      refuseHiddenLinks(libraries, scope);
      return gitArchive('libraries', libraries.flatMap(libraryFiles));
    });
  }
}
