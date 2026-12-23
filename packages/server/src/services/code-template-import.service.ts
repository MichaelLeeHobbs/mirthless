import { asc, eq, inArray, notInArray, or } from 'drizzle-orm';
import { tryCatch, type Result } from 'stderr-lib';
import { PERMISSIONS, type CodeTemplateFilesImportQuery, type ImportPreview, type ImportResult } from '@galvanigraph/core-models';
import { codeTemplateLibraries, codeTemplates, type CodeTemplate, type CodeTemplateLibrary } from '../db/schema/index.js';
import { changedFiles } from '../lib/channel-files/changed-files.js';
import { libraryFiles } from '../lib/channel-files/library-files.js';
import { readLibraries, type LibraryFile } from '../lib/channel-files/read-libraries.js';
import { refuse } from '../lib/channel-files/refuse.js';
import { db, type DbTransaction } from '../lib/db.js';
import { dryRun } from '../lib/dry-run.js';
import { emitEvent, type AuditContext } from '../lib/event-emitter.js';
import { uniqueConstraint } from '../lib/pg-error.js';
import { librariesToExport, libraryToExport } from './code-template-export.service.js';
import { assertLinksHeld, CodeTemplateService, writerGrants } from './code-template.service.js';
import { lockAccess } from './grant.service.js';
import { assertScriptCompiles } from './script-validation.service.js';

type Tx = DbTransaction;
type Mode = CodeTemplateFilesImportQuery['collisionMode'];

interface Import {
  readonly file: LibraryFile;
  readonly here: CodeTemplateLibrary | undefined;
}

/**
 * By id, and then by name, which is unique: two servers can each have made a library of that name. One that
 * the import writes too gives its name up, so only a `SKIP` finds that by its name.
 */
function match(files: readonly LibraryFile[], stored: readonly CodeTemplateLibrary[], mode: Mode): readonly Import[] {
  const inFiles = new Set(files.map((f) => f.id));
  return files.map((file) => {
    const byId = stored.find((s) => s.id === file.id);
    const byName = stored.find((s) => s.name === file.name && (mode === 'SKIP' || !inFiles.has(s.id)));
    if (byId && byName && mode === 'OVERWRITE') throw refuse(`library "${byId.name}" is named "${file.name}" in the file, and another library here has that name`, { code: 'CONFLICT' });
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

/** A template that its library has here and not in the file. Channels that use that library lose it, also when it has moved to another. */
function templatesLeaving(imports: readonly Import[], templates: readonly CodeTemplate[]): readonly CodeTemplate[] {
  const staying = new Map(imports.map(({ file, here }) => [here?.id, new Set(file.templates.map((t) => t.id))]));
  return templates.filter((t) => staying.get(t.libraryId)?.has(t.id) !== true);
}

function leavingNotice(imports: readonly Import[], template: CodeTemplate): string {
  const from = imports.find(({ here }) => here?.id === template.libraryId)?.file;
  const to = imports.find(({ file }) => file.templates.some((t) => t.id === template.id))?.file;
  const what = `Template "${template.name}" `;
  if (to) return `${what}has moved from the library "${from?.name ?? ''}" to "${to.name}": channels that use only the first no longer have it`;
  if (from?.templates.some((t) => t.name === template.name)) return `${what}of the library "${from.name}" was replaced by the one of that name in the file, which has another id`;
  return `${what}was removed from the library "${from?.name ?? ''}": the file does not have it`;
}

/** As in the editor, where a template leaves its library only when it is deleted. */
async function assertMayWrite(tx: Tx, imports: readonly Import[], leaving: readonly CodeTemplate[], context: AuditContext): Promise<void> {
  const allowed = await CodeTemplateService.assertCanWriteLinks(imports.map(({ file, here }) => ({ after: file.channelIds, ...(here ? { before: here.channelIds ?? null } : {}) })), context, tx);
  if (!allowed.ok) throw allowed.error;
  const grants = await writerGrants(tx, context);
  for (const { here } of imports) {
    if (here && leaving.some((t) => t.libraryId === here.id)) await assertLinksHeld(tx, grants, PERMISSIONS.CODE_TEMPLATES_DELETE, here.channelIds ?? null);
  }
}

async function assertNotElsewhere(tx: Tx, imports: readonly Import[]): Promise<void> {
  const ids = imports.flatMap(({ file }) => file.templates.map((t) => t.id));
  if (ids.length === 0) return;
  const [other] = await tx.select({ name: codeTemplates.name, library: codeTemplateLibraries.name }).from(codeTemplates)
    .innerJoin(codeTemplateLibraries, eq(codeTemplates.libraryId, codeTemplateLibraries.id)).where(inArray(codeTemplates.id, ids)).limit(1);
  if (other) throw refuse(`template "${other.name}" is in the library "${other.library}" here, which this import does not write`, { code: 'CONFLICT' });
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

interface Imported {
  readonly result: ImportResult;
  /** For the audit log. */
  readonly written: { readonly libraries: readonly string[]; readonly leavingTemplates: readonly string[] };
}

/** Once the libraries are written. `all`: those that the import skips too. */
async function previewOf(tx: Tx, all: readonly Import[], imports: readonly Import[], before: readonly CodeTemplate[]): Promise<ImportPreview> {
  const old = new Map(imports.map(({ file, here }) => [file.id, here ? libraryFiles(libraryToExport(here, before)) : []]));
  const written = await librariesToExport(tx, [...old.keys()]);
  const known = all.flatMap(({ file, here }) => [file.id, ...(here ? [here.id] : [])]);
  return {
    changes: written.map((l) => ({ id: l.id, name: l.name, files: changedFiles(old.get(l.id) ?? [], libraryFiles(l)) })).filter(({ files }) => files.length > 0),
    onlyHere: await tx.select({ id: codeTemplateLibraries.id, name: codeTemplateLibraries.name }).from(codeTemplateLibraries)
      .where(notInArray(codeTemplateLibraries.id, known)).orderBy(asc(codeTemplateLibraries.name)),
  };
}

interface Request {
  readonly files: readonly LibraryFile[];
  readonly mode: Mode;
  readonly context: AuditContext;
  readonly dryRun: boolean;
}

async function importInto(tx: Tx, { files, mode, context, dryRun: preview }: Request): Promise<Imported> {
  const all = match(files, await lockLibraries(tx, files), mode);
  if (preview && !(await writerGrants(tx, context)).has(PERMISSIONS.CODE_TEMPLATES_READ)) throw refuse('a dry run shows what is here, which needs code_templates:read', { code: 'FORBIDDEN' });
  const imports = mode === 'SKIP' ? all.filter(({ here }) => here === undefined) : all;
  const templates = await templatesOf(tx, imports.flatMap(({ here }) => here ?? []));
  const leaving = templatesLeaving(imports, templates);
  await assertMayWrite(tx, imports, leaving, context);
  await writeLibraries(tx, imports, templates);
  const created = imports.filter(({ here }) => here === undefined).length;
  return {
    result: {
      created, updated: imports.length - created, skipped: all.length - imports.length, errors: [],
      notices: leaving.map((t) => leavingNotice(imports, t)),
      ...(preview ? { preview: await previewOf(tx, all, imports, templates) } : {}),
    },
    written: { libraries: imports.map(({ file }) => file.name), leavingTemplates: leaving.map((t) => t.id) },
  };
}

const inTransaction = <T>(work: (tx: Tx) => Promise<T>): Promise<T> => db.transaction(work);

export class CodeTemplateImportService {
  /**
   * `tar`: libraries as an export wrote them for Git (D-622). All of them or none, unlike channels: a
   * template can have moved from one library to another, and must not be in neither.
   */
  static async importFiles(tar: Buffer, { collisionMode: mode, dryRun: isDryRun }: CodeTemplateFilesImportQuery, context: AuditContext): Promise<Result<ImportResult>> {
    return tryCatch(async () => {
      const files = await readLibraries(tar);
      // Before the transaction, so that no lock is held through a type check.
      for (const { name, templates } of files) {
        for (const t of templates) if (t.type === 'FUNCTION') await assertScriptCompiles(t.code, `Code template "${t.name}" of the library "${name}"`);
      }
      const { result, written } = await (isDryRun ? dryRun : inTransaction)((tx) => importInto(tx, { files, mode, context, dryRun: isDryRun })).catch((err: unknown) => {
        throw uniqueConstraint(err) === null ? err : refuse('somebody else made a library or a template of the same name or id meanwhile; import again', { code: 'CONFLICT' });
      });
      if (isDryRun) return result;
      emitEvent({
        level: 'INFO', name: 'CODE_TEMPLATE_UPDATED', outcome: 'SUCCESS',
        userId: context.userId ?? null, channelId: null, serverId: null, ipAddress: context.ipAddress ?? null,
        attributes: { action: 'import', created: result.created, updated: result.updated, skipped: result.skipped, ...written },
      });
      return result;
    });
  }
}
