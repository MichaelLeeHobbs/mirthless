import { errorInfo } from '@galvanigraph/core-util';
import { tryCatch, type Result } from 'stderr-lib';
import { eq, inArray, sql, type SQL } from 'drizzle-orm';
import { idSchema, isQueueCheckSeconds, QUEUE_CHECK_SECONDS, QUEUE_CHECK_SETTING, type UpsertSettingInput } from '@galvanigraph/core-models';
import { ServiceError } from '../lib/service-error.js';
import { emitSuccessEvent, type AuditContext } from '../lib/event-emitter.js';
import logger from '../lib/logger.js';
import { NEVER_SAVED_REVISION } from '../lib/never-saved-revision.js';
import { SCRIPT_LOG_SETTING, setScriptLogging } from '../lib/script-log.js';
import { REDACTED, redactSettingValue } from '../lib/secret-redaction.js';
import { db, type DbTransaction } from '../lib/db.js';
import { systemSettings } from '../db/schema/index.js';
import { changeSettings, type PrunerSchedule } from './pruner-schedule.js';

export interface SettingDetail {
  readonly id: string;
  readonly key: string;
  readonly value: string | null;
  readonly type: string;
  readonly description: string | null;
  readonly category: string | null;
  readonly revision: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

function toDetail(row: typeof systemSettings.$inferSelect): SettingDetail {
  return {
    id: row.id,
    key: row.key,
    value: row.value ?? null,
    type: row.type,
    description: row.description ?? null,
    category: row.category ?? null,
    revision: row.revision,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** Secrets masked: settings:read must never see them. */
function toReadDetail(row: typeof systemSettings.$inferSelect): SettingDetail {
  const detail = toDetail(row);
  return { ...detail, value: redactSettingValue(detail.key, detail.type, detail.value) };
}

/** They say which server gets the password: the CA is who may vouch for the host. */
const SMTP_CA = 'smtp.ca_cert_id';
const SMTP_SERVER: readonly string[] = ['smtp.host', SMTP_CA];
const SMTP_PASSWORD = 'smtp.auth_pass';

const nextRevision = (): SQL => sql`${systemSettings.revision} + 1`;

/**
 * One change of settings at a time, taken before any row: a setting that does not exist cannot be locked, so two first
 * saves could both pass the check of their revision (D-697), and a host saved beside a password being saved would keep it (D-332).
 */
async function lockSettings(tx: DbTransaction): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('settings'))`);
}

/** Under the lock, so that no other save comes between this and the write. */
async function refuseOutdated(tx: DbTransaction, inputs: readonly UpsertSettingInput[]): Promise<void> {
  const read = inputs.filter(({ revision }) => revision !== undefined);
  if (read.length === 0) return;
  const rows = await tx.select({ key: systemSettings.key, revision: systemSettings.revision }).from(systemSettings).where(inArray(systemSettings.key, read.map(({ key }) => key)));
  const stored = new Map(rows.map((row) => [row.key, row.revision]));
  const outdated = new Set(read.filter(({ key, revision }) => revision !== (stored.get(key) ?? NEVER_SAVED_REVISION)).map(({ key }) => `"${key}"`));
  if (outdated.size === 0) return;
  throw new ServiceError('CONFLICT', `${outdated.size === 1 ? 'Setting' : 'Settings'} ${[...outdated].join(', ')} ${outdated.size === 1 ? 'has' : 'have'} been modified by another user`);
}

/** A change of the mail server raises the password's revision, also when none is stored (D-697). */
async function clearPassword(tx: DbTransaction): Promise<void> {
  await tx.update(systemSettings).set({ value: '', revision: nextRevision(), updatedAt: new Date() }).where(eq(systemSettings.key, SMTP_PASSWORD));
}

/**
 * The password was typed for the server that was there: kept, a settings writer who never sees it
 * could have it sent to a server of theirs (D-332). A save that sets the password too keeps that one.
 * True when there was one to clear.
 */
async function clearPasswordOfChangedServer(tx: DbTransaction, inputs: readonly Pick<UpsertSettingInput, 'key' | 'value'>[]): Promise<boolean> {
  const server = inputs.filter(({ key }) => SMTP_SERVER.includes(key));
  if (server.length === 0 || inputs.some((i) => i.key === SMTP_PASSWORD)) return false;
  const rows = await tx.select({ key: systemSettings.key, value: systemSettings.value }).from(systemSettings).where(inArray(systemSettings.key, [...SMTP_SERVER, SMTP_PASSWORD]));
  const stored = new Map(rows.map((row) => [row.key, row.value]));
  if (server.every(({ key, value }) => (value ?? '') === (stored.get(key) ?? ''))) return false;
  await clearPassword(tx);
  return Boolean(stored.get(SMTP_PASSWORD));
}

/**
 * For a change of a stored certificate: another one under the id that the setting names changes who may vouch for the
 * mail server, and leaves the setting as it is (D-598). Refused while a password is stored and not cleared, or a renewed
 * CA would end alert email without a word.
 */
export async function onCaReplaced(tx: DbTransaction, certificateId: string): Promise<void> {
  await lockSettings(tx);
  const rows = await tx.select({ key: systemSettings.key, value: systemSettings.value }).from(systemSettings).where(inArray(systemSettings.key, [SMTP_CA, SMTP_PASSWORD]));
  const stored = new Map(rows.map((row) => [row.key, row.value]));
  if (stored.get(SMTP_CA)?.toLowerCase() !== certificateId.toLowerCase()) return;
  if (!stored.get(SMTP_PASSWORD)) return clearPassword(tx);
  throw new ServiceError('CONFLICT', 'Alert email signs in to the mail server that this CA vouches for. Add the new CA as a certificate of its own, then pick it as Trust CA on the Settings page and type the password again');
}

/** Drizzle skips what is undefined: a stored setting keeps it, a new one takes the column's default. */
async function upsertRow(tx: DbTransaction, input: UpsertSettingInput): Promise<SettingDetail> {
  const { key, value, type, description, category } = input;
  const [row] = await tx
    .insert(systemSettings)
    .values({ key, value, type, description, category })
    .onConflictDoUpdate({ target: systemSettings.key, set: { value, type, description, category, revision: nextRevision(), updatedAt: new Date() } })
    .returning();
  return toDetail(row!);
}

/** A setting read with its value masked, then sent back, would lose it. */
function refuseMasked(inputs: readonly UpsertSettingInput[]): void {
  const masked = inputs.find((i) => i.value === REDACTED);
  if (masked) throw new ServiceError('INVALID_INPUT', `Setting "${masked.key}" holds a masked value (${REDACTED}). Enter the value, or leave the setting out.`);
}

/** The engine would go by another time than the setting shows. */
function refuseBadQueueCheck(inputs: readonly UpsertSettingInput[]): void {
  if (inputs.every(({ key, value }) => key !== QUEUE_CHECK_SETTING || !value || isQueueCheckSeconds(value))) return;
  throw new ServiceError('INVALID_INPUT', `${QUEUE_CHECK_SETTING} must be whole seconds from ${String(QUEUE_CHECK_SECONDS.min)} to ${String(QUEUE_CHECK_SECONDS.max)}`);
}

/** The text would be repeated in the error of each alert email, where a pasted key would be shown. */
function refuseBadCa(inputs: readonly UpsertSettingInput[]): void {
  if (inputs.every(({ key, value }) => key !== SMTP_CA || !value || idSchema.safeParse(value).success)) return;
  throw new ServiceError('INVALID_INPUT', `${SMTP_CA} must be the id of a stored certificate`);
}

async function saveAll(inputs: readonly UpsertSettingInput[]): Promise<{ readonly detail: readonly SettingDetail[]; readonly cleared: boolean; readonly schedule: PrunerSchedule | null }> {
  refuseMasked(inputs);
  refuseBadQueueCheck(inputs);
  refuseBadCa(inputs);
  const keys = inputs.map((i) => i.key);
  const { value, schedule } = await changeSettings(keys, async (tx) => {
    await lockSettings(tx);
    await refuseOutdated(tx, inputs);
    const cleared = await clearPasswordOfChangedServer(tx, inputs);
    const detail: SettingDetail[] = [];
    for (const input of inputs) detail.push(await upsertRow(tx, input));
    return { detail, cleared };
  });
  return { ...value, schedule };
}

/** One read after the other, so the last one sees the last change. */
let applying: Promise<void> = Promise.resolve();

async function readScriptLogging(): Promise<void> {
  const stored = await SettingsService.getStoredValues([SCRIPT_LOG_SETTING]);
  if (!stored.ok) logger.error({ key: SCRIPT_LOG_SETTING, ...errorInfo(stored.error) }, 'Whether scripts log to the server log could not be read: they do not');
  setScriptLogging(stored.ok && stored.value.get(SCRIPT_LOG_SETTING) === 'true');
}

function clearedAttribute(cleared: boolean): { readonly cleared?: string } {
  return cleared ? { cleared: SMTP_PASSWORD } : {};
}

/** Who can read what scripts write depends on it, so the record says which way it was set: the last one is stored. */
function scriptLogAttribute(inputs: readonly UpsertSettingInput[]): Record<string, unknown> {
  const set = inputs.filter(({ key }) => key === SCRIPT_LOG_SETTING).at(-1);
  return set === undefined ? {} : { [SCRIPT_LOG_SETTING]: set.value };
}

function recordChange(attributes: Record<string, unknown>, schedule: PrunerSchedule | null, context: AuditContext | undefined): void {
  emitSuccessEvent('SETTINGS_CHANGED', context, attributes);
  if (schedule) emitSuccessEvent('DATA_PRUNER_SCHEDULE_UPDATED', context, { ...schedule });
}

export class SettingsService {
  static async list(query?: { readonly category?: string }): Promise<Result<readonly SettingDetail[]>> {
    return tryCatch(async () => {
      const q = db.select().from(systemSettings);

      const rows = query?.category !== undefined
        ? await q.where(eq(systemSettings.category, query.category))
        : await q;

      return rows.map(toReadDetail);
    });
  }

  static async getByKey(key: string): Promise<Result<SettingDetail>> {
    return tryCatch(async () => {
      const [row] = await db
        .select()
        .from(systemSettings)
        .where(eq(systemSettings.key, key));

      if (!row) {
        throw new ServiceError('NOT_FOUND', `Setting "${key}" not found`);
      }

      return toReadDetail(row);
    });
  }

  /** Unmasked, so for the server's own use and never in a response. Read at one moment; a key not set is left out. */
  static async getStoredValues(keys: readonly string[]): Promise<Result<ReadonlyMap<string, string>>> {
    return tryCatch(async () => {
      const rows = await db
        .select()
        .from(systemSettings)
        .where(inArray(systemSettings.key, [...keys]));
      return new Map(rows.flatMap((r) => (r.value === null ? [] : [[r.key, r.value] as const])));
    });
  }

  /** Puts what is stored into force: for these settings, or at start for all that are. */
  static async applied(keys: readonly string[] = [SCRIPT_LOG_SETTING]): Promise<void> {
    if (!keys.includes(SCRIPT_LOG_SETTING)) return;
    applying = applying.then(readScriptLogging);
    await applying;
  }

  /** CONFLICT, and nothing saved, when it was changed since the revision it names. */
  static async upsert(input: UpsertSettingInput, context?: AuditContext): Promise<Result<SettingDetail>> {
    return tryCatch(async () => {
      const { detail, cleared, schedule } = await saveAll([input]);
      await SettingsService.applied([input.key]);
      recordChange({ key: input.key, ...scriptLogAttribute([input]), ...clearedAttribute(cleared) }, schedule, context);
      return detail[0]!;
    });
  }

  /** All or none: CONFLICT when one of them was changed since the revision it names. */
  static async bulkUpsert(inputs: readonly UpsertSettingInput[], context?: AuditContext): Promise<Result<readonly SettingDetail[]>> {
    return tryCatch(async () => {
      const { detail, cleared, schedule } = await saveAll(inputs);
      await SettingsService.applied(inputs.map((i) => i.key));
      recordChange({ keys: inputs.map((i) => i.key), ...scriptLogAttribute(inputs), ...clearedAttribute(cleared) }, schedule, context);
      return detail;
    });
  }

  static async delete(key: string, context?: AuditContext): Promise<Result<void>> {
    return tryCatch(async () => {
      const [existing] = await db
        .select({ id: systemSettings.id })
        .from(systemSettings)
        .where(eq(systemSettings.key, key));

      if (!existing) {
        throw new ServiceError('NOT_FOUND', `Setting "${key}" not found`);
      }

      const { value: cleared, schedule } = await changeSettings([key], async (tx) => {
        await lockSettings(tx);
        const clears = await clearPasswordOfChangedServer(tx, [{ key, value: '' }]);
        await tx.delete(systemSettings).where(eq(systemSettings.key, key));
        return clears;
      });
      await SettingsService.applied([key]);
      recordChange({ key, action: 'delete', ...clearedAttribute(cleared) }, schedule, context);
    });
  }
}
