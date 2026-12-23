import { asc, eq, inArray, or } from 'drizzle-orm';
import { tryCatch, type Result } from 'stderr-lib';
import { PERMISSIONS, type CodeTemplateFilesImportQuery, type ImportResult } from '@galvanigraph/core-models';
import { codeTemplateLibraries, codeTemplates, type CodeTemplate, type CodeTemplateLibrary } from '../db/schema/index.js';
import { readLibraries, type LibraryFile } from '../lib/channel-files/read-libraries.js';
import { db, type DbTransaction } from '../lib/db.js';
import { emitEvent, type AuditContext } from '../lib/event-emitter.js';
import { uniqueConstraint } from '../lib/pg-error.js';
import { ServiceError } from '../lib/service-error.js';
import { assertLinksHeld, CodeTemplateService, writerGrants } from './code-template.service.js';
import { lockAccess } from './grant.service.js';
import { assertScriptCompiles } from './script-validation.service.js';

type Tx = DbTransaction;
type Mode = CodeTemplateFilesImportQuery['collisionMode'];

interface Import {
  readonly file: LibraryFile;
  readonly here: CodeTemplateLibrary | undefined;
}

function refuse(reason: string, code: 'CONFLICT' | 'FORBIDDEN' = 'CONFLICT'): ServiceError {
  return new ServiceError(code, `Nothing was imported: ${reason}`);
}

/** By id, and then by name, which is unique: two servers can each have made a library of that name. */
function match(files: readonly LibraryFile[], stored: readonly CodeTemplateLibrary[], mode: Mode): readonly Import[] {
  const inFiles = new Set(files.map((f) => f.id));
  return files.map((file) => {
    const byId = stored.find((s) => s.id === file.id);
    const byName = stored.find((s) => s.name === file.name && !inFiles.has(s.id));
    if (byId && byName && mode === 'OVERWRITE') throw refuse(`library "${byId.name}" is named "${file.name}" in the file, and another library here has that name`);
    return { file, here: byId ?? byName };
  });
}

/** The rows of the libraries first and in id order, then the access lock (D-333). */
async function lockLibraries(tx: Tx, files: readonly LibraryFile[]): Promise<readonly CodeTemplateLibrary[]> {
  if (files.length === 0) return [];
  const rows = await tx.select().from(codeTemplateLibraries)
    .where(or(inArray(codeTemplateLibraries.id, files.map((f) => f.id)), inArray(codeTemplateLibraries.name, files.map((f) => f.name))))
    .orderBy(asc(codeTemplateLibraries.id)).for('update');
  await lockAccess(tx);
  return rows;
}

async function templatesOf(tx: Tx, libraries: readonly CodeTemplateLibrary[]): Promise<readonly CodeTemplate[]> {
  if (libraries.length === 0) return [];
  return tx.select().from(codeTemplates).where(inArray(codeTemplates.libraryId, libraries.map((l) => l.id))).orderBy(asc(codeTemplates.id));
}

/** As for the library editor, and as for a deleted template when the file lacks one. */
async function assertMayWrite(tx: Tx, imports: readonly Import[], removed: readonly CodeTemplate[], context: AuditContext): Promise<void> {
  const allowed = await CodeTemplateService.assertCanWriteLinks(imports.map(({ file, here }) => ({ after: file.channelIds, ...(here ? { before: here.channelIds ?? null } : {}) })), context, tx);
  if (!allowed.ok) throw allowed.error;
  const grants = await writerGrants(tx, context);
  for (const { here } of imports) {
    if (here && removed.some((t) => t.libraryId === here.id)) await assertLinksHeld(tx, grants, PERMISSIONS.CODE_TEMPLATES_DELETE, here.channelIds ?? null);
  }
}

async function assertNotElsewhere(tx: Tx, imports: readonly Import[]): Promise<void> {
  const ids = imports.flatMap(({ file }) => file.templates.map((t) => t.id));
  if (ids.length === 0) return;
  const [other] = await tx.select({ name: codeTemplates.name, library: codeTemplateLibraries.name }).from(codeTemplates)
    .innerJoin(codeTemplateLibraries, eq(codeTemplates.libraryId, codeTemplateLibraries.id)).where(inArray(codeTemplates.id, ids)).limit(1);
  if (other) throw refuse(`template "${other.name}" is in the library "${other.library}" here, which this import does not write`);
}

/**
 * Written anew and not changed row by row: two libraries can have swapped names, which are unique, and a
 * template can have moved between them. The revision goes up, so an editor opened before gets a conflict.
 */
async function writeLibraries(tx: Tx, imports: readonly Import[], templates: readonly CodeTemplate[]): Promise<void> {
  const replaced = imports.flatMap(({ here }) => here?.id ?? []);
  if (replaced.length > 0) await tx.delete(codeTemplateLibraries).where(inArray(codeTemplateLibraries.id, replaced));
  await assertNotElsewhere(tx, imports);
  const before = new Map(templates.map((t) => [t.id, t]));
  for (const { file: { templates: inFile, ...library }, here } of imports) {
    await tx.insert(codeTemplateLibraries).values({ ...library, revision: (here?.revision ?? 0) + 1, ...(here ? { createdAt: here.createdAt } : {}) });
    if (inFile.length === 0) continue;
    await tx.insert(codeTemplates).values(inFile.map((t) => {
      const old = before.get(t.id);
      return { ...t, libraryId: library.id, revision: (old?.revision ?? 0) + 1, createdAt: old?.createdAt ?? new Date() };
    }));
  }
}

async function importInto(tx: Tx, files: readonly LibraryFile[], mode: Mode, context: AuditContext): Promise<ImportResult> {
  const all = match(files, await lockLibraries(tx, files), mode);
  const imports = mode === 'SKIP' ? all.filter(({ here }) => here === undefined) : all;
  const templates = await templatesOf(tx, imports.flatMap(({ here }) => here ?? []));
  const kept = new Set(imports.flatMap(({ file }) => file.templates.map((t) => t.id)));
  const removed = templates.filter((t) => !kept.has(t.id));
  await assertMayWrite(tx, imports, removed, context);
  await writeLibraries(tx, imports, templates);
  const created = imports.filter(({ here }) => here === undefined).length;
  return {
    created, updated: imports.length - created, skipped: all.length - imports.length, errors: [],
    notices: removed.map((t) => `Template "${t.name}" was removed from the library "${imports.find(({ here }) => here?.id === t.libraryId)?.file.name ?? ''}": the file does not have it`),
  };
}

export class CodeTemplateImportService {
  /**
   * `tar`: libraries as an export wrote them for Git (D-622). All of them or none, unlike channels: a
   * template can have moved from one library to another, and must not be in neither.
   */
  static async importFiles(tar: Buffer, mode: Mode, context: AuditContext): Promise<Result<ImportResult>> {
    return tryCatch(async () => {
      const files = await readLibraries(tar);
      // Before the transaction, so that no lock is held through a type check.
      for (const { name, templates } of files) {
        for (const t of templates) if (t.type === 'FUNCTION') await assertScriptCompiles(t.code, `Code template "${t.name}" of the library "${name}"`);
      }
      const result = await db.transaction((tx) => importInto(tx, files, mode, context)).catch((err: unknown) => {
        throw uniqueConstraint(err) === null ? err : refuse('somebody else made a library or a template of the same name or id meanwhile; import again');
      });
      emitEvent({
        level: 'INFO', name: 'CODE_TEMPLATE_UPDATED', outcome: 'SUCCESS',
        userId: context.userId ?? null, channelId: null, serverId: null, ipAddress: context.ipAddress ?? null,
        attributes: { action: 'import', created: result.created, updated: result.updated, skipped: result.skipped, libraries: files.map((f) => f.name) },
      });
      return result;
    });
  }
}
