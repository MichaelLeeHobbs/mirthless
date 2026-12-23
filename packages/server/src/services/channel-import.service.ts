import { errorInfo, isPlainObject } from '@galvanigraph/core-util';
import { tryCatch, type Result } from 'stderr-lib';
import { randomUUID } from 'node:crypto';
import { eq, inArray, isNull, and, ne, sql } from 'drizzle-orm';
import {
  EVENT_NAME,
  PERMISSIONS,
  can,
  idSchema,
  type ChannelGroupId,
  isSourceConnectorType,
  isDestinationConnectorType,
  repeatedColumnIndex,
  toScriptLanguage,
  type ChannelExportEntry,
  type ChannelImportOutcome,
  type CollisionMode,
  type ImportResult,
} from '@galvanigraph/core-models';
import { emitEvent, type AuditContext } from '../lib/event-emitter.js';
import { db, type DbReader } from '../lib/db.js';
import logger from '../lib/logger.js';
import { holdsMessageRows, messageCounts, type MessageCountRow } from '../lib/message-counts.js';
import { PartitionManagerService } from './partition-manager.service.js';
import { ChannelService, recordAccepted, type ChannelDetail } from './channel.service.js';
import { GrantService } from './grant.service.js';
import { assertCertificatesInScope } from './connector-tls-resolver.js';
import { queryUserStanding } from '../lib/principal.js';
import { logEntryFailure } from '../lib/entry-failure.js';
import { QueryError } from '../lib/query-error.js';
import { readChannels } from '../lib/channel-files/read-channels.js';
import { changedCredentials, lostCredentials, pendingCredentials, type Connector } from '../lib/pending-credentials.js';
import { numberError, planImport, type ImportedRow, type ImportPlan, type ImportTarget, type StoredDestination } from '../lib/import-destinations.js';
import { overwriteProperties, type ConnectorDirection, type ConnectorSettings } from '../lib/stored-credentials.js';
import { withCopies } from '../lib/import-copies.js';
import { endPurge } from '../lib/image-removals.js';
import { ChannelTestCaseService } from './channel-test-case.service.js';
import type { ChannelScope } from '../lib/channel-scope.js';
import { ChannelDryRun } from './import-preview.js';
import { MessageService } from './message.service.js';
import {
  channels,
  channelScripts,
  channelConnectors,
  channelMetadataColumns,
  channelFilters,
  filterRules,
  channelTransformers,
  transformerSteps,
  channelGroupMembers,
  channelDeployments,
  type PendingCredentials,
} from '../db/schema/index.js';

/**
 * Where an import puts channels (D-310): new channels join `groupId` or the
 * importer's default group (GrantService.placeNewChannel), and an overwrite
 * needs channels:write on the channel it replaces. A backup restore brings its
 * own memberships and runs under system:restore, which covers every channel,
 * so it does neither.
 *
 * `holds`: why a channel may not run until someone decides, by its id in the file (D-301).
 * An overwrite leaves the stored enabled flag alone (D-328), so one over an enabled channel is refused.
 *
 * `onOutcome` is called for each entry, in their order, with the id its channel has here.
 * `dryRun`: writes nothing, and tells what the import would do (D-625). The channels that the importer may read.
 */
export type ImportPlacement = {
  readonly groupId?: string;
  readonly holds?: Readonly<Record<string, readonly string[]>>;
  readonly onOutcome?: (outcome: ChannelImportOutcome, id: string) => void;
  readonly dryRun?: ChannelScope;
} | 'restore';

export class ChannelImportService {
  /** `tar`: channels as an export wrote them for Git (D-622). One that cannot be read refuses all of them. */
  static async importFiles(tar: Buffer, collisionMode: CollisionMode, context: AuditContext, placement: ImportPlacement): Promise<Result<ImportResult>> {
    const read = await tryCatch(readChannels(tar));
    return read.ok ? ChannelImportService.importChannels(read.value, collisionMode, context, placement) : read;
  }

  static async importChannels(
    entries: readonly ChannelExportEntry[],
    collisionMode: CollisionMode,
    context?: AuditContext,
    placement: ImportPlacement = {},
  ): Promise<Result<ImportResult>> {
    return tryCatch(async () => {
      let created = 0;
      let updated = 0;
      let skipped = 0;
      const errors: string[] = [];
      const notices: string[] = [];
      const broughtBack: string[] = [];
      const casesLeftOut: string[] = [];
      const dryRun = placement !== 'restore' && placement.dryRun !== undefined ? new ChannelDryRun(placement.dryRun) : undefined;
      // A group the importer cannot use fails the request, not each channel in it.
      if (placement !== 'restore') {
        await GrantService.newChannelGroup(db, placement.groupId, { userId: context?.userId ?? null });
        // Every certificate private key the file would put to use must already be used in the importer's channels.
        const standing = context?.userId ? await queryUserStanding(db, context.userId) : null;
        await assertCertificatesInScope(standing?.enabled === true ? standing.grants : undefined, PERMISSIONS.CHANNELS_WRITE,
          entries.flatMap((e) => [e.sourceConnectorProperties, ...e.destinations.map((d) => d.properties)]));
      }

      const channelEntries = collisionMode === 'CREATE_NEW' ? withCopies(entries, await ChannelImportService.copyIds(entries)) : entries;
      for (const entry of channelEntries) {
        const { id, result } = await importSingleChannel(entry, collisionMode, { context, placement, notices, broughtBack, casesLeftOut, dryRun });
        if (result === 'created') created++;
        else if (result === 'updated') updated++;
        else if (result === 'skipped') skipped++;
        else errors.push(result);
        if (placement !== 'restore') placement.onOutcome?.(isDone(result) ? result : 'failed', id);
      }

      const done = { created, updated, skipped, errors, notices: [...notices, ...casesLeftOut] };
      if (dryRun) return { ...done, preview: await dryRun.preview(entries.map((e) => e.id)) };
      emitEvent({
        level: 'INFO', name: 'CHANNEL_UPDATED', outcome: 'SUCCESS',
        userId: context?.userId ?? null, channelId: null,
        serverId: null, ipAddress: context?.ipAddress ?? null,
        attributes: { action: 'import', created, updated, skipped, broughtBack: broughtBack.length, testCasesLeftOut: casesLeftOut.length, errorCount: errors.length },
      });

      return done;
    });
  }

  /** New ids for the entries whose id a channel here has, a deleted one too, by the id in the file, in lower case. */
  static async copyIds(entries: readonly ChannelExportEntry[]): Promise<ReadonlyMap<string, string>> {
    return new Map((await channelsOf(entries)).map((c) => [c.id, randomUUID()]));
  }

  /** The ids of the entries whose channel is here and not deleted. */
  static async idsHere(entries: readonly ChannelExportEntry[]): Promise<ReadonlySet<string>> {
    return new Set((await channelsOf(entries)).filter((c) => c.deletedAt === null).map((c) => c.id));
  }

  /** The channels here, as they are, that an overwrite with these entries replaces, but for those the importer may not change. */
  static async overwritten(entries: readonly ChannelExportEntry[], context?: AuditContext): Promise<ReadonlyMap<string, ChannelDetail>> {
    const ids = entries.flatMap((e) => idSchema.safeParse(e.id).data ?? []);
    if (ids.length === 0) return new Map();
    const existing = await db.select({ id: channels.id }).from(channels).where(and(inArray(channels.id, ids), isNull(channels.deletedAt)));
    const found = new Map<string, ChannelDetail>();
    for (const { id } of existing) {
      if (!(await mayOverwrite(db, id, { context, placement: {} }))) continue;
      found.set(id, await detailOf(id, db));
    }
    return found;
  }
}

async function channelsOf(entries: readonly ChannelExportEntry[]): Promise<ReadonlyArray<{ readonly id: string; readonly deletedAt: Date | null }>> {
  const ids = entries.flatMap((e) => idSchema.safeParse(e.id).data ?? []);
  return ids.length === 0 ? [] : db.select({ id: channels.id, deletedAt: channels.deletedAt }).from(channels).where(inArray(channels.id, ids));
}

/** Another text is why it failed. */
type ImportOutcome = 'created' | 'updated' | 'skipped' | string;

function isDone(outcome: ImportOutcome): outcome is Exclude<ChannelImportOutcome, 'failed'> {
  return outcome === 'created' || outcome === 'updated' || outcome === 'skipped';
}

/**
 * Checked per channel (#109), so one bad channel in a backup is reported while
 * the others still import.
 */
export function connectorDirectionError(entry: ChannelExportEntry): string | null {
  if (!isSourceConnectorType(entry.sourceConnectorType)) {
    return `Channel "${entry.name}": ${entry.sourceConnectorType} cannot be a source; not imported`;
  }
  const bad = entry.destinations.find((d) => !isDestinationConnectorType(d.connectorType));
  if (bad) {
    return `Channel "${entry.name}": destination "${bad.name}" uses ${bad.connectorType}, which cannot be a destination; not imported`;
  }
  return null;
}

/** The Mirth importer and a backup restore give their channels to the import without the request schema. */
export function columnNameError(entry: ChannelExportEntry): string | null {
  const i = repeatedColumnIndex(entry.metadataColumns);
  return i < 0 ? null : `Channel "${entry.name}": two metadata columns are named "${entry.metadataColumns[i]!.name}"; not imported`;
}

interface ImportRun {
  readonly context: AuditContext | undefined;
  readonly placement: ImportPlacement;
  /** What the importer has to know of a channel that was imported. */
  readonly notices: string[];
  /** Ids of the channels that were deleted here. */
  readonly broughtBack: string[];
  /** Why a test case of a channel was not imported. */
  readonly casesLeftOut: string[];
  readonly dryRun: ChannelDryRun | undefined;
}

type ImportTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

function writeChannel<T>(channelId: string, run: ImportRun, work: (tx: ImportTx) => Promise<T>): Promise<T> {
  return run.dryRun ? run.dryRun.run(channelId, run.notices, work) : db.transaction(work);
}

async function keepRevision(tx: ImportTx, channelId: string, run: ImportRun): Promise<ChannelDetail> {
  return ChannelService.keepRevision(tx, channelId, run.placement === 'restore' ? 'Restored from a backup' : 'Imported', run.context);
}

async function importSingleChannel(
  entry: ChannelExportEntry,
  mode: CollisionMode,
  run: ImportRun,
): Promise<{ readonly id: string; readonly result: ImportOutcome }> {
  const { id } = entry;
  const unusable = connectorDirectionError(entry) ?? numberError(entry) ?? columnNameError(entry);
  if (unusable) return { id, result: unusable };
  if (run.dryRun?.repeats(entry.id)) return { id, result: `Channel "${entry.name}": the file has its ID twice, and a dry run cannot tell what the import would do with the second one` };
  try {
    const [existing] = await db
      .select({ deletedAt: channels.deletedAt })
      .from(channels)
      .where(eq(channels.id, entry.id));

    if (existing && mode !== 'CREATE_NEW') {
      // Skip leaves alone what is here, and a deleted channel is not (D-420).
      if (existing.deletedAt === null && mode === 'SKIP') return { id, result: 'skipped' };
      return { id, result: await replaceChannel(entry, run, existing.deletedAt) };
    }
    if (existing) {
      // An id the file has twice, or that came to be here since copyIds looked.
      const newId = randomUUID();
      return { id: newId, result: await createChannel({ ...entry, id: newId, destinations: entry.destinations.map(({ id: _id, ...d }) => d) }, run) };
    }

    return { id, result: await createChannel(entry, run) };
  } catch (err) {
    const what = `Error importing "${entry.name}"`;
    logEntryFailure(what, err);
    return { id, result: `${what}: ${importErrorText(err)}` };
  }
}

/** A failed statement is reported in the database's own words: no value from the channel belongs in an import's answer. */
function importErrorText(err: unknown): string {
  const reported = err instanceof QueryError ? err.cause ?? 'a database statement failed' : err;
  return reported instanceof Error ? reported.message : String(reported);
}

interface FilledSettings {
  readonly properties: Record<string, unknown>;
  readonly pending: PendingCredentials | null;
  /** The settings that had a credential here which the file neither has nor masks. */
  readonly lost: readonly string[];
  readonly changed: readonly string[];
}

interface FilledConnectors {
  readonly source: FilledSettings;
  /** In the order of the file. */
  readonly destinations: readonly FilledSettings[];
}

type StoredConnector = ConnectorSettings & { readonly pending: PendingCredentials | null };

function fillSettings(direction: ConnectorDirection, file: Connector, stored: StoredConnector | undefined): FilledSettings {
  const properties = overwriteProperties(direction, file, stored);
  const pending = pendingCredentials(file, properties);
  if (stored?.connectorType !== file.connectorType || !isPlainObject(stored.properties)) return { properties, pending, lost: [], changed: [] };
  const before = { connectorType: stored.connectorType, properties: stored.properties };
  return {
    properties, pending,
    lost: lostCredentials(before.properties, properties).filter((key) => !Object.hasOwn(pending?.settings ?? {}, key)),
    changed: changedCredentials(before, stored.pending, { connectorType: file.connectorType, properties }),
  };
}

/** The settings to store, with the credentials that stay (D-335). `source`: the one that the file's replaces. */
function fillConnectors(entry: ChannelExportEntry, rows: readonly ImportedRow[], source?: StoredConnector): FilledConnectors {
  return {
    source: fillSettings('source', { connectorType: entry.sourceConnectorType, properties: entry.sourceConnectorProperties }, source),
    destinations: entry.destinations.map((d, i) => fillSettings('destination', d, rows[i]?.stored)),
  };
}

function tellMissingCredentials(entry: ChannelExportEntry, run: ImportRun, { source, destinations }: FilledConnectors): void {
  const connectors = [{ what: 'the source', ...source }, ...destinations.map((d, i) => ({ what: `destination "${entry.destinations[i]!.name}"`, ...d }))];
  const named = (settingsOf: (filled: FilledSettings) => readonly string[]): string => connectors
    .flatMap((c) => (settingsOf(c).length === 0 ? [] : [`${c.what} (${settingsOf(c).join(', ')})`])).join('; ');
  const missing = named((c) => Object.keys(c.pending?.settings ?? {}));
  const lost = named((c) => c.lost);
  const changed = run.dryRun ? named((c) => c.changed) : '';
  if (missing !== '') run.notices.push(`Channel "${entry.name}" has no value for credentials that the file does not show: ${missing}. Enter them before you deploy it: some connectors send without one`);
  if (lost !== '') run.notices.push(`Channel "${entry.name}" no longer has credentials that it had here, because the file has none in their place: ${lost}`);
  if (changed !== '') run.notices.push(`Channel "${entry.name}" would get credentials that it does not have now, which its files do not show: ${changed}`);
}

type ImportedColumns = Omit<typeof channels.$inferInsert, 'id' | 'enabled' | 'revision' | 'createdAt' | 'updatedAt'>;

/**
 * Drizzle leaves out an undefined column, so a file with no script timeout gives
 * a new channel the default and an overwritten one keeps its own.
 */
function importedColumns(entry: ChannelExportEntry, source: FilledSettings): ImportedColumns {
  return {
    name: entry.name,
    description: entry.description,
    inboundDataType: entry.inboundDataType,
    outboundDataType: entry.outboundDataType,
    sourceConnectorType: entry.sourceConnectorType,
    sourceConnectorProperties: source.properties,
    sourcePendingCredentials: source.pending,
    responseMode: entry.responseMode,
    responseConnectorName: entry.responseConnectorName,
    initialState: entry.initialState,
    messageStorageMode: entry.messageStorageMode,
    encryptData: entry.encryptData,
    removeContentOnCompletion: entry.removeContentOnCompletion,
    removeAttachmentsOnCompletion: entry.removeAttachmentsOnCompletion,
    pruningEnabled: entry.pruningEnabled,
    pruningMaxAgeDays: entry.pruningMaxAgeDays,
    pruningArchiveEnabled: entry.pruningArchiveEnabled,
    scriptTimeoutSeconds: entry.scriptTimeoutSeconds,
  };
}

async function createChannel(
  entry: ChannelExportEntry,
  run: ImportRun,
): Promise<'created'> {
  const now = new Date();

  const { filled, casesLeftOut } = await writeChannel(entry.id, run, async (tx) => {
    const plan = importPlan(entry, { stored: [], next: 1, waiting: new Set(), takenIds: await idsOfOtherChannels(tx, entry) });
    const filled = fillConnectors(entry, plan.rows);
    await tx.insert(channels).values({
      ...importedColumns(entry, filled.source),
      id: entry.id,
      enabled: entry.enabled,
      nextMetaDataId: plan.next,
      revision: 1,
      createdAt: now,
      updatedAt: now,
    });

    const leftOut = await insertRelations(tx, entry, plan.rows, filled.destinations);
    if (run.placement !== 'restore') {
      await GrantService.placeNewChannel(tx, entry.id, run.placement.groupId, { userId: run.context?.userId ?? null, ipAddress: run.context?.ipAddress ?? null });
    }

    await keepRevision(tx, entry.id, run);
    await createPartitions(tx, entry.id, run);
    return { filled, casesLeftOut: leftOut };
  });

  run.casesLeftOut.push(...casesLeftOut);
  tellMissingCredentials(entry, run, filled);
  return 'created';
}

/**
 * In the channel's transaction: a channel without partitions would put its
 * messages in the default ones, so a failure rolls it back (#260).
 * Last, because it locks the six message tables until commit, which a dry run must not do to a running server.
 */
async function createPartitions(tx: ImportTx, channelId: string, run: ImportRun): Promise<void> {
  if (run.dryRun) return;
  const partitions = await PartitionManagerService.createPartitions(channelId, tx);
  if (!partitions.ok) {
    throw new Error(`its message partitions could not be created, so it was not imported: ${partitions.error.message}`, { cause: partitions.error });
  }
}

async function groupsOf(tx: DbReader, channelId: string): Promise<readonly ChannelGroupId[]> {
  const rows = await tx.select({ id: channelGroupMembers.channelGroupId }).from(channelGroupMembers).where(eq(channelGroupMembers.channelId, channelId));
  return rows.map((r) => r.id as ChannelGroupId);
}

async function mayOverwrite(tx: DbReader, channelId: string, run: Pick<ImportRun, 'placement' | 'context'>): Promise<boolean> {
  if (run.placement === 'restore') return true;
  const userId = run.context?.userId;
  const standing = userId ? await queryUserStanding(tx, userId) : null;
  if (standing?.enabled !== true) return false;
  return can(standing.grants, PERMISSIONS.CHANNELS_WRITE, { groupIds: await groupsOf(tx, channelId) });
}

/**
 * Judged after the channel row is locked FOR UPDATE, which a membership change
 * and a delete lock too: the channel cannot leave the importer's scope, or be
 * deleted or brought back, between this check and the write.
 */
async function replaceRefusal(tx: ImportTx, channelId: string, run: ImportRun, bringsBack: boolean): Promise<string | null> {
  const [row] = await tx.select({ enabled: channels.enabled, deletedAt: channels.deletedAt }).from(channels)
    .where(eq(channels.id, channelId)).for('update');
  if (!(await mayOverwrite(tx, channelId, run))) {
    return bringsBack ? 'a channel with its ID was deleted here, and you cannot change that channel. Import this one as a new channel' : 'it would replace a channel you cannot change';
  }
  if (row === undefined || (row.deletedAt !== null) !== bringsBack) return `it was ${row?.deletedAt === null ? 'brought back' : 'deleted'} while the import waited for it`;
  // The file's enabled flag is what it gets, and an import that must be held has turned that off.
  if (bringsBack) return null;
  const holds = run.placement === 'restore' ? undefined : run.placement.holds?.[channelId];
  if (!row.enabled || holds === undefined) return null;
  return `the channel it replaces is enabled, and it must not run until someone has decided about this: ${holds.join('; ')}. Disable the channel, import again, and enable it once you have decided`;
}

async function idsOfOtherChannels(tx: ImportTx, entry: ChannelExportEntry): Promise<ReadonlySet<string>> {
  const ids = entry.destinations.flatMap((d) => d.id ?? []);
  if (ids.length === 0) return new Set();
  const rows = await tx.select({ id: channelConnectors.id }).from(channelConnectors)
    .where(and(inArray(channelConnectors.id, ids), ne(channelConnectors.channelId, entry.id)));
  return new Set(rows.map((r) => r.id));
}

function importPlan(entry: ChannelExportEntry, target: ImportTarget): ImportPlan {
  const plan = planImport(entry, target);
  if (typeof plan === 'string') throw new Error(plan);
  return plan;
}

interface Overwritten {
  readonly name: string;
  readonly enabled: boolean;
  readonly source: StoredConnector;
  readonly destinations: readonly StoredDestination[];
  readonly next: number;
}

/** Needs the lock replaceRefusal takes, or a save under way would be undone. */
async function readOverwritten(tx: ImportTx, channelId: string): Promise<Overwritten> {
  const [channel] = await tx
    .select({ name: channels.name, enabled: channels.enabled, connectorType: channels.sourceConnectorType, properties: channels.sourceConnectorProperties, pending: channels.sourcePendingCredentials, next: channels.nextMetaDataId })
    .from(channels).where(eq(channels.id, channelId));
  if (!channel) throw new Error('the channel to overwrite could not be read');
  const destinations = await tx
    .select({
      id: channelConnectors.id, metaDataId: channelConnectors.metaDataId, name: channelConnectors.name,
      connectorType: channelConnectors.connectorType, properties: channelConnectors.properties, pending: channelConnectors.pendingCredentials,
    })
    .from(channelConnectors).where(eq(channelConnectors.channelId, channelId));
  const { name, enabled, next, ...source } = channel;
  return { name, enabled, source, destinations, next };
}

async function numbersWaitedFor(tx: ImportTx, channelId: string): Promise<ReadonlySet<number>> {
  const waiting = await MessageService.waitingByDestination(channelId, tx);
  if (!waiting.ok) {
    logger.error({ channelId, ...errorInfo(waiting.error) }, 'An import could not read whether messages wait for the channel\'s destinations');
    throw new Error('whether messages wait for its destinations could not be read');
  }
  return new Set(waiting.value.filter((w) => w.waiting > w.notKnown).map((w) => w.metaDataId));
}

interface BroughtBack {
  readonly deletedAt: Date;
  readonly oldName: string;
  readonly undelivered: number;
  readonly inGroup: boolean;
  /** Whether DICOM images of messages that were purged may still be in its storage folder. */
  readonly purgedImages: boolean;
}

interface KeptMessages {
  readonly any: boolean;
  readonly undelivered: number;
}

async function keptMessages(tx: ImportTx, channelId: string): Promise<KeptMessages> {
  const id = sql`${channelId}::uuid`;
  const { rows } = await tx.execute<Pick<MessageCountRow, 'undelivered'> & { readonly holds: boolean }>(
    sql`SELECT (${holdsMessageRows(id)}) AS holds, n.undelivered FROM (${messageCounts(id)}) n`);
  return { any: rows[0]?.holds === true, undelivered: Number(rows[0]?.undelivered ?? 0) };
}

/**
 * A restart deploys what the record says is deployed (D-328), and a channel that failed to deploy at a
 * start can be deleted while its record still says so.
 *
 * A channel in no group stays in none: a group's people would get its kept messages, which only
 * someone who holds what they do may give them, and placing a new channel does not check that.
 */
async function finishBringingBack(tx: ImportTx, channelId: string, kept: KeptMessages, run: ImportRun): Promise<Pick<BroughtBack, 'undelivered' | 'inGroup' | 'purgedImages'>> {
  await tx.update(channelDeployments).set({ undeployedAt: new Date() })
    .where(and(eq(channelDeployments.channelId, channelId), isNull(channelDeployments.undeployedAt)));
  const purgedImages = await endPurge(tx, channelId);
  // Postgres refuses a partition for rows that are in the default one, where a channel without partitions has them.
  if (!kept.any) await createPartitions(tx, channelId, run);
  return { undelivered: kept.undelivered, inGroup: (await groupsOf(tx, channelId)).length > 0, purgedImages };
}

function tellBroughtBack(entry: ChannelExportEntry, run: ImportRun, { deletedAt, oldName, undelivered, inGroup, purgedImages }: BroughtBack): void {
  const named = oldName === entry.name ? '' : `, then named "${oldName}",`;
  const groups = inGroup ? 'in the channel groups it was in' : 'in no channel group, as before';
  run.broughtBack.push(entry.id);
  run.notices.push(`Channel "${entry.name}"${named} was deleted here on ${deletedAt.toISOString().slice(0, 16).replace('T', ' ')} UTC and is back under its ID, with the messages that were kept, ${groups}`
    + (undelivered === 0 ? '' : `. Messages not delivered yet: ${String(undelivered)}. Once it is deployed and started, it goes on with those its destinations can still take, however old they are`)
    + (purgedImages ? '. The DICOM images of its messages that were purged were not all removed yet, and now stay in its storage folder until someone removes them' : ''));
  if (run.dryRun) return;
  emitEvent({
    level: 'INFO', name: EVENT_NAME.CHANNEL_UNDELETED, outcome: 'SUCCESS',
    userId: run.context?.userId ?? null, channelId: entry.id,
    serverId: null, ipAddress: run.context?.ipAddress ?? null,
    attributes: { channelName: entry.name, deletedAt: deletedAt.toISOString(), undelivered, ...(purgedImages ? { purgedImages } : {}) },
  });
}

async function detailOf(channelId: string, tx: DbReader): Promise<ChannelDetail> {
  const detail = await ChannelService.getById(channelId, tx);
  if (!detail.ok) throw detail.error;
  return detail.value;
}

interface Replaced {
  /** Whether the channel was enabled here. */
  readonly enabled: boolean;
  readonly connectors: FilledConnectors;
  readonly broughtBack: BroughtBack | null;
  readonly casesLeftOut: readonly string[];
}

/** `deletedAt`: when the channel was deleted, for one that this brings back, or null. */
async function replaceChannel(entry: ChannelExportEntry, run: ImportRun, deletedAt: Date | null): Promise<ImportOutcome> {
  const now = new Date();

  const result = await writeChannel(entry.id, run, async (tx): Promise<string | Replaced> => {
    const refusal = await replaceRefusal(tx, entry.id, run, deletedAt !== null);
    if (refusal !== null) return `Channel "${entry.name}": not imported; ${refusal}`;
    const overwritten = await readOverwritten(tx, entry.id);
    const before = deletedAt === null ? await detailOf(entry.id, tx) : null;
    // Before numbersWaitedFor: it names `messages` first (D-434).
    const kept = deletedAt === null ? null : await keptMessages(tx, entry.id);
    const plan = importPlan(entry, {
      stored: overwritten.destinations, next: overwritten.next,
      waiting: await numbersWaitedFor(tx, entry.id), takenIds: await idsOfOtherChannels(tx, entry),
    });
    const connectors = fillConnectors(entry, plan.rows, overwritten.source);
    // An import keeps the stored enabled flag, which is deploy control (#225). A restore sets it, and a
    // channel that was deleted gets the file's, as a new one does. The revision goes up so an editor
    // opened before gets a conflict.
    await tx.update(channels).set({
      ...importedColumns(entry, connectors.source),
      ...(run.placement === 'restore' || deletedAt !== null ? { enabled: entry.enabled } : {}),
      deletedAt: null,
      nextMetaDataId: plan.next,
      revision: sql`${channels.revision} + 1`,
      updatedAt: now,
    }).where(eq(channels.id, entry.id));

    await tx.delete(channelScripts).where(eq(channelScripts.channelId, entry.id));
    await tx.delete(channelConnectors).where(eq(channelConnectors.channelId, entry.id));
    await tx.delete(channelMetadataColumns).where(eq(channelMetadataColumns.channelId, entry.id));
    await tx.delete(channelFilters).where(eq(channelFilters.channelId, entry.id));
    await tx.delete(channelTransformers).where(eq(channelTransformers.channelId, entry.id));

    const casesLeftOut = await insertRelations(tx, entry, plan.rows, connectors.destinations);
    const after = await keepRevision(tx, entry.id, run);
    if (before !== null) await recordAccepted(tx, { before, after, revision: after.revision }, run.context);
    const broughtBack = deletedAt === null || kept === null ? null : { deletedAt, oldName: overwritten.name, ...await finishBringingBack(tx, entry.id, kept, run) };
    return { enabled: overwritten.enabled, connectors, broughtBack, casesLeftOut };
  });

  if (typeof result === 'string') return result;
  run.casesLeftOut.push(...result.casesLeftOut);
  if (result.broughtBack !== null) tellBroughtBack(entry, run, result.broughtBack);
  else if (run.placement !== 'restore' && result.enabled !== entry.enabled) {
    const [here, inFile] = entry.enabled ? ['disabled', 'enabled'] : ['enabled', 'disabled'];
    run.notices.push(`Channel "${entry.name}" stays ${here}, as it is here, and the file has it ${inFile}: an import does not change that`);
  }
  tellMissingCredentials(entry, run, result.connectors);
  return result.broughtBack === null ? 'updated' : 'created';
}

interface ConnectorRef {
  readonly connectorId: string | null;
  readonly metaDataId?: number | null | undefined;
}

/**
 * Null for the source. A reference by the exporting server's row id alone
 * cannot be resolved here, so it fails the channel's import rather than
 * attaching the script to the wrong connector.
 */
export function resolveConnectorId(ref: ConnectorRef, destIdByMetaDataId: ReadonlyMap<number, string>, what: string): string | null {
  if (ref.metaDataId !== undefined && ref.metaDataId !== null) {
    const id = destIdByMetaDataId.get(ref.metaDataId);
    if (!id) throw new Error(`${what} belongs to destination ${String(ref.metaDataId)}, which the channel does not have`);
    return id;
  }
  if (ref.connectorId === null) return null;
  throw new Error(`${what} names its destination only by a connector id from another server; export the channel again`);
}

/** `rows` and `settings`: the file's destinations, in its order. Returns what the importer has to know. */
async function insertRelations(tx: ImportTx, entry: ChannelExportEntry, rows: readonly ImportedRow[], settings: readonly FilledSettings[]): Promise<readonly string[]> {
  const channelId = entry.id;
  if (entry.scripts.length > 0) {
    await tx.insert(channelScripts).values(
      entry.scripts.map((s) => ({
        channelId,
        scriptType: s.scriptType,
        script: s.script,
        language: toScriptLanguage(s.language),
      })),
    );
  }

  if (entry.destinations.length > 0) {
    await tx.insert(channelConnectors).values(
      entry.destinations.map((d, i) => ({
        id: rows[i]!.id,
        channelId,
        metaDataId: rows[i]!.metaDataId,
        position: i + 1,
        name: d.name,
        enabled: d.enabled,
        connectorType: d.connectorType,
        properties: settings[i]!.properties,
        pendingCredentials: settings[i]!.pending,
        queueMode: d.queueMode,
        retryCount: d.retryCount,
        retryIntervalMs: d.retryIntervalMs,
        rotateQueue: d.rotateQueue,
        queueThreadCount: d.queueThreadCount,
        waitForPrevious: d.waitForPrevious,
        responseTransformer: d.responseTransformer ?? null,
        responseTransformerLanguage: toScriptLanguage(d.responseTransformerLanguage),
      })),
    );
  }
  // The file's filters and transformers go by its own numbers.
  const destIdByMetaDataId = new Map(entry.destinations.map((d, i) => [d.metaDataId, rows[i]!.id]));
  const connectorFor = (ref: ConnectorRef, what: string): string | null =>
    resolveConnectorId(ref, destIdByMetaDataId, `${what} of "${entry.name}"`);

  if (entry.metadataColumns.length > 0) {
    await tx.insert(channelMetadataColumns).values(
      entry.metadataColumns.map((m) => ({
        channelId,
        name: m.name,
        dataType: m.dataType,
        mappingExpression: m.mappingExpression,
      })),
    );
  }

  for (const filter of entry.filters) {
    const [inserted] = await tx
      .insert(channelFilters)
      .values({ channelId, connectorId: connectorFor(filter, 'a filter') })
      .returning({ id: channelFilters.id });

    if (inserted && filter.rules.length > 0) {
      await tx.insert(filterRules).values(
        filter.rules.map((r, idx) => ({
          filterId: inserted.id,
          key: r.key,
          sequenceNumber: idx,
          enabled: r.enabled,
          name: r.name,
          operator: r.operator,
          type: r.type,
          script: r.script,
          language: toScriptLanguage(r.language),
          field: r.field,
          condition: r.condition,
          values: r.values,
        })),
      );
    }
  }

  for (const transformer of entry.transformers) {
    const [inserted] = await tx
      .insert(channelTransformers)
      .values({
        channelId,
        connectorId: connectorFor(transformer, 'a transformer'),
        inboundDataType: transformer.inboundDataType,
        outboundDataType: transformer.outboundDataType,
        inboundProperties: transformer.inboundProperties,
        outboundProperties: transformer.outboundProperties,
        inboundTemplate: transformer.inboundTemplate,
        outboundTemplate: transformer.outboundTemplate,
      })
      .returning({ id: channelTransformers.id });

    if (inserted && transformer.steps.length > 0) {
      await tx.insert(transformerSteps).values(
        transformer.steps.map((s, idx) => ({
          transformerId: inserted.id,
          key: s.key,
          sequenceNumber: idx,
          enabled: s.enabled,
          name: s.name,
          type: s.type,
          script: s.script,
          language: toScriptLanguage(s.language),
          sourceField: s.sourceField,
          targetField: s.targetField,
          defaultValue: s.defaultValue,
          targetMap: s.targetMap ?? null,
          replacements: s.replacements ?? null,
        })),
      );
    }
  }

  return ChannelTestCaseService.importInTx(tx, entry, new Map(entry.destinations.map((d, i) => [d.metaDataId, rows[i]!.metaDataId])));
}
