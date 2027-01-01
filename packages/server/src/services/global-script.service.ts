import { assertScriptCompiles } from './script-validation.service.js';
import { assertGlobalScriptsTypeCheck } from './script-type-gate.service.js';
import { CodeTemplateService } from './code-template.service.js';
import { tryCatch, type Result } from 'stderr-lib';
import { and, eq, sql } from 'drizzle-orm';
import type { ScriptLanguageCode, UpdateGlobalScriptsInput } from '@galvanigraph/core-models';
import { GLOBAL_SCRIPT_TYPE, toScriptLanguage } from '@galvanigraph/core-models';
import { emitEvent, type AuditContext } from '../lib/event-emitter.js';
import { db, type DbReader } from '../lib/db.js';
import { NEVER_SAVED_REVISION } from '../lib/never-saved-revision.js';
import { ServiceError } from '../lib/service-error.js';
import { globalScripts } from '../db/schema/index.js';

type GlobalScriptKey = 'deploy' | 'undeploy' | 'preprocessor' | 'postprocessor';

export interface GlobalScriptsData {
  readonly deploy: string;
  readonly undeploy: string;
  readonly preprocessor: string;
  readonly postprocessor: string;
  readonly languages: Readonly<Record<GlobalScriptKey, ScriptLanguageCode>>;
}

export interface StoredGlobalScripts extends GlobalScriptsData {
  readonly revisions: Readonly<Record<GlobalScriptKey, number>>;
}

/** What a deployment and a backup keep. A deployment stored before there were revisions has none (D-328). */
export function withoutRevisions({ revisions: _revisions, ...scripts }: StoredGlobalScripts): GlobalScriptsData {
  return scripts;
}

const ENTRIES: ReadonlyArray<{ readonly key: string; readonly field: GlobalScriptKey }> = [
  { key: GLOBAL_SCRIPT_TYPE.DEPLOY, field: 'deploy' },
  { key: GLOBAL_SCRIPT_TYPE.UNDEPLOY, field: 'undeploy' },
  { key: GLOBAL_SCRIPT_TYPE.PREPROCESSOR, field: 'preprocessor' },
  { key: GLOBAL_SCRIPT_TYPE.POSTPROCESSOR, field: 'postprocessor' },
];

/**
 * A script with no row, as the editor starts every new script. A first save that leaves
 * the language out stores this, the language the script was type-checked in (#228).
 */
const NEVER_SAVED_LANGUAGE: ScriptLanguageCode = 'TYPESCRIPT';

/** A saved script keeps its language even when empty (#183). */
async function readAll(reader: DbReader = db): Promise<StoredGlobalScripts> {
  const rows = await reader.select().from(globalScripts);
  const byType = new Map(rows.map((r) => [r.scriptType, r]));
  const script = (key: string): string => byType.get(key)?.script ?? '';
  const language = (key: string): ScriptLanguageCode => {
    const row = byType.get(key);
    return row ? toScriptLanguage(row.language) : NEVER_SAVED_LANGUAGE;
  };
  const revision = (key: string): number => byType.get(key)?.revision ?? NEVER_SAVED_REVISION;
  return {
    deploy: script(GLOBAL_SCRIPT_TYPE.DEPLOY),
    undeploy: script(GLOBAL_SCRIPT_TYPE.UNDEPLOY),
    preprocessor: script(GLOBAL_SCRIPT_TYPE.PREPROCESSOR),
    postprocessor: script(GLOBAL_SCRIPT_TYPE.POSTPROCESSOR),
    languages: {
      deploy: language(GLOBAL_SCRIPT_TYPE.DEPLOY),
      undeploy: language(GLOBAL_SCRIPT_TYPE.UNDEPLOY),
      preprocessor: language(GLOBAL_SCRIPT_TYPE.PREPROCESSOR),
      postprocessor: language(GLOBAL_SCRIPT_TYPE.POSTPROCESSOR),
    },
    revisions: {
      deploy: revision(GLOBAL_SCRIPT_TYPE.DEPLOY),
      undeploy: revision(GLOBAL_SCRIPT_TYPE.UNDEPLOY),
      preprocessor: revision(GLOBAL_SCRIPT_TYPE.PREPROCESSOR),
      postprocessor: revision(GLOBAL_SCRIPT_TYPE.POSTPROCESSOR),
    },
  };
}

/** Checks the scripts as they will be after the save; a language switch alone counts as a change. */
async function assertTouchedScriptsTypeCheck(input: UpdateGlobalScriptsInput): Promise<void> {
  const touched = ENTRIES.map((e) => e.field).filter((f) => input[f] !== undefined || input.languages?.[f] !== undefined);
  if (touched.length === 0) return;
  const current = await readAll();
  const next: GlobalScriptsData = {
    deploy: input.deploy ?? current.deploy,
    undeploy: input.undeploy ?? current.undeploy,
    preprocessor: input.preprocessor ?? current.preprocessor,
    postprocessor: input.postprocessor ?? current.postprocessor,
    languages: {
      deploy: input.languages?.deploy ?? current.languages.deploy,
      undeploy: input.languages?.undeploy ?? current.languages.undeploy,
      preprocessor: input.languages?.preprocessor ?? current.languages.preprocessor,
      postprocessor: input.languages?.postprocessor ?? current.languages.postprocessor,
    },
  };
  if (!touched.some((f) => next.languages[f] === 'TYPESCRIPT')) return;
  // Global scripts run for every channel, so every template they could see is in scope.
  const templates = await CodeTemplateService.listTemplates();
  if (!templates.ok) throw templates.error;
  await assertGlobalScriptsTypeCheck(next, touched, templates.value);
}

/** False when the script is no longer at the revision it was read at. */
async function saveScript(
  tx: Pick<typeof db, 'insert' | 'update'>,
  scriptType: string,
  read: number | undefined,
  changes: { readonly script?: string; readonly language?: ScriptLanguageCode },
): Promise<boolean> {
  if (read === undefined) return false;
  const saved = read === NEVER_SAVED_REVISION
    ? await tx.insert(globalScripts)
      .values({ scriptType, script: '', language: NEVER_SAVED_LANGUAGE, ...changes })
      .onConflictDoNothing()
      .returning({ revision: globalScripts.revision })
    : await tx.update(globalScripts)
      .set({ ...changes, revision: sql`${globalScripts.revision} + 1`, updatedAt: new Date() })
      .where(and(eq(globalScripts.scriptType, scriptType), eq(globalScripts.revision, read)))
      .returning({ revision: globalScripts.revision });
  return saved.length > 0;
}

export class GlobalScriptService {
  /** A deploy passes its transaction, so the scripts are read with the channel. */
  static async getAll(reader: DbReader = db): Promise<Result<StoredGlobalScripts>> {
    return tryCatch(() => readAll(reader));
  }

  /**
   * Refuses a script that does not compile or has type errors: global scripts run for
   * every channel, so they are not left to fail each channel's deploy (D-285).
   * CONFLICT, and nothing saved, when one of them was changed since it was read (D-442).
   */
  static async update(
    input: UpdateGlobalScriptsInput,
    context?: AuditContext,
  ): Promise<Result<StoredGlobalScripts>> {
    return tryCatch(async () => {
      // Check every script before saving any, so a bad one changes nothing.
      for (const entry of ENTRIES) {
        const value = input[entry.field];
        if (value !== undefined) await assertScriptCompiles(value, `The global ${entry.field} script`);
      }
      await assertTouchedScriptsTypeCheck(input);

      await db.transaction(async (tx) => {
        for (const { key, field } of ENTRIES) {
          const script = input[field];
          const language = input.languages?.[field];
          if (script === undefined && language === undefined) continue;
          const changes = { ...(script !== undefined ? { script } : {}), ...(language !== undefined ? { language } : {}) };
          if (!(await saveScript(tx, key, input.revisions?.[field], changes))) {
            throw new ServiceError('CONFLICT', `The global ${field} script has been modified by another user`);
          }
        }
      });

      emitEvent({
        level: 'INFO', name: 'GLOBAL_SCRIPT_UPDATED', outcome: 'SUCCESS',
        userId: context?.userId ?? null, channelId: null,
        serverId: null, ipAddress: context?.ipAddress ?? null,
        attributes: { updatedScripts: ENTRIES.map((e) => e.field).filter((f) => input[f] !== undefined || input.languages?.[f] !== undefined) },
      });

      return readAll();
    });
  }
}
