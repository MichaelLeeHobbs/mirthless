import { tryCatch, type Result } from 'stderr-lib';
import { isDeepStrictEqual } from 'node:util';
import { and, eq, count, asc, inArray, isNotNull, notInArray, sql, type SQL } from 'drizzle-orm';
import type { AlertActionInput, AlertTriggerInput, CreateAlertInput, UpdateAlertInput } from '@galvanigraph/core-models';
import { ServiceError } from '../lib/service-error.js';
import { uniqueConstraint } from '../lib/pg-error.js';
import { emitEvent, type AuditContext } from '../lib/event-emitter.js';
import { webhookToStore } from '../lib/alert-webhook.js';
import { db, type DbReader, type DbTransaction } from '../lib/db.js';
import { alerts, alertChannels, alertActions, alertDeliveries, channelConnectors } from '../db/schema/index.js';

export interface AlertActionDetail {
  readonly id: string;
  readonly actionType: string;
  readonly recipients: ReadonlyArray<string>;
  readonly properties: Record<string, unknown> | null;
}

/** For the engine only: no answer of the API or backup may hold `sealed`. */
export interface EnabledAlert extends AlertDetail {
  readonly actions: ReadonlyArray<AlertActionDetail & { readonly sealed: string | null }>;
}

/** The last delivery of an action, which did not arrive. */
export interface AlertFailure {
  readonly actionId: string;
  readonly at: Date;
  readonly attempts: number;
  readonly error: string;
}

export interface AlertSummary {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  readonly enabled: boolean;
  readonly triggerType: string;
  readonly revision: number;
  readonly channelCount: number;
  readonly actionCount: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface AlertDetail extends AlertSummary {
  readonly trigger: AlertTriggerInput;
  readonly channelIds: ReadonlyArray<string>;
  readonly actions: ReadonlyArray<AlertActionDetail>;
  readonly subjectTemplate: string | null;
  readonly bodyTemplate: string | null;
  readonly reAlertIntervalMs: number | null;
  readonly maxAlerts: number | null;
}

export interface WithFailures {
  readonly failures: readonly AlertFailure[];
}

export type AlertView = AlertDetail & WithFailures;

export interface AlertListResult {
  readonly data: readonly (AlertSummary & WithFailures)[];
  readonly pagination: {
    readonly page: number;
    readonly pageSize: number;
    readonly total: number;
    readonly totalPages: number;
  };
}

/** Not checked again: one saved before a rule was added is still read, and says itself that it never fires. */
function parseTrigger(triggerType: string, triggerScript: string | null): AlertTriggerInput {
  const settings = JSON.parse(triggerScript ?? '{}') as Record<string, unknown>;
  const unset = triggerType === 'CHANNEL_ERROR' ? { errorTypes: [], regex: null } : triggerType === 'NO_MESSAGES' ? { activeHours: null } : {};
  return { type: triggerType, ...unset, ...settings } as AlertTriggerInput;
}

function serializeTrigger({ type: _type, ...settings }: AlertTriggerInput): string {
  return JSON.stringify(settings);
}

/** A destination's number means another destination in another channel, and with a number that none has the alert never fires. */
async function requireDestination(reader: DbReader, trigger: AlertTriggerInput, channelIds: readonly string[]): Promise<void> {
  if (trigger.type !== 'QUEUE_DEPTH' || trigger.destination === null) return;
  const [channelId, another] = channelIds;
  if (channelId === undefined || another !== undefined) throw new ServiceError('INVALID_INPUT', 'An alert on the queue of one destination is for exactly one channel');
  const [found] = await reader.select({ id: channelConnectors.id }).from(channelConnectors)
    .where(and(eq(channelConnectors.channelId, channelId), eq(channelConnectors.metaDataId, trigger.destination)));
  if (!found) throw new ServiceError('INVALID_INPUT', `The channel has no destination with the number ${String(trigger.destination)}: choose the destination again`);
}

async function failuresOf(alertIds: readonly string[]): Promise<ReadonlyMap<string, readonly AlertFailure[]>> {
  if (alertIds.length === 0) return new Map();
  const rows = await db.select().from(alertDeliveries)
    .where(and(inArray(alertDeliveries.alertId, [...alertIds]), isNotNull(alertDeliveries.failedAt)))
    .orderBy(asc(alertDeliveries.failedAt));
  const byAlert = new Map<string, AlertFailure[]>();
  for (const { alertId, actionId, failedAt, attempts, lastError } of rows) {
    if (failedAt === null) continue;
    byAlert.set(alertId, [...(byAlert.get(alertId) ?? []), { actionId, at: failedAt, attempts, error: lastError ?? '' }]);
  }
  return byAlert;
}

type ActionRow = Pick<typeof alertActions.$inferSelect, 'actionType' | 'recipients' | 'properties' | 'sealed'>;

function actionRow(action: AlertActionInput, before?: Pick<ActionRow, 'properties' | 'sealed'>): ActionRow {
  if (action.type === 'WEBHOOK') return { actionType: action.type, recipients: [], ...webhookToStore(action, before) };
  return { actionType: action.type, recipients: action.recipients, properties: action.type === 'CHANNEL' ? { channelId: action.channelId } : null, sealed: null };
}

function toActionDetail({ id, actionType, recipients, properties }: typeof alertActions.$inferSelect): AlertActionDetail {
  return { id, actionType, recipients, properties };
}

const ACTION_ORDER = [asc(alertActions.position), asc(alertActions.id)];

/** An action keeps its id, so that what is being sent by it goes on, by the action as it is now. */
async function saveActions(tx: DbTransaction, alertId: string, actions: readonly AlertActionInput[]): Promise<void> {
  const stored = new Map((await tx.select().from(alertActions).where(eq(alertActions.alertId, alertId))).map((row) => [row.id, row]));
  const kept = actions.flatMap((action) => action.id ?? []);
  if (new Set(kept).size !== kept.length || kept.some((id) => !stored.has(id))) throw new ServiceError('INVALID_INPUT', 'An action has an id that is not one of the alert\'s, or that another has too');
  await tx.delete(alertActions).where(and(eq(alertActions.alertId, alertId), notInArray(alertActions.id, kept)));
  for (const [position, action] of actions.entries()) {
    const before = action.id === undefined ? undefined : stored.get(action.id);
    const row = actionRow(action, before);
    if (before === undefined) {
      await tx.insert(alertActions).values({ alertId, position, ...row });
      continue;
    }
    await tx.update(alertActions).set({ position, ...row }).where(eq(alertActions.id, before.id));
    if (!isDeepStrictEqual({ ...before, ...row }, before)) {
      // It says nothing of the action as it is now.
      await tx.delete(alertDeliveries).where(and(eq(alertDeliveries.actionId, before.id), isNotNull(alertDeliveries.failedAt)));
    }
  }
}

async function fetchAlertDetail(alertId: string): Promise<AlertView> {
  const [row] = await db
    .select()
    .from(alerts)
    .where(eq(alerts.id, alertId));

  if (!row) {
    throw new ServiceError('NOT_FOUND', `Alert ${alertId} not found`);
  }

  const channelRows = await db
    .select()
    .from(alertChannels)
    .where(eq(alertChannels.alertId, alertId));

  const actionRows = await db
    .select()
    .from(alertActions)
    .where(eq(alertActions.alertId, alertId))
    .orderBy(...ACTION_ORDER);

  const trigger = parseTrigger(row.triggerType, row.triggerScript);

  return {
    failures: (await failuresOf([alertId])).get(alertId) ?? [],
    id: row.id,
    name: row.name,
    description: row.description,
    enabled: row.enabled,
    triggerType: row.triggerType,
    revision: row.revision,
    channelCount: channelRows.length,
    actionCount: actionRows.length,
    trigger,
    channelIds: channelRows.map((c) => c.channelId),
    actions: actionRows.map(toActionDetail),
    subjectTemplate: row.subjectTemplate,
    bodyTemplate: row.bodyTemplate,
    reAlertIntervalMs: row.reAlertIntervalMs,
    maxAlerts: row.maxAlerts,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** Ordered, so that an alert that did not change reads the same each time. */
async function fetchAlertDetailsBatch(reader: DbReader, where: SQL): Promise<EnabledAlert[]> {
  const rows = await reader
    .select()
    .from(alerts)
    .where(where)
    .orderBy(asc(alerts.name));

  if (rows.length === 0) return [];

  const ids = reader.select({ id: alerts.id }).from(alerts).where(where);
  const channelRows = await reader.select().from(alertChannels).where(inArray(alertChannels.alertId, ids)).orderBy(asc(alertChannels.channelId));
  const actionRows = await reader.select().from(alertActions).where(inArray(alertActions.alertId, ids)).orderBy(...ACTION_ORDER);

  const channelsByAlert = new Map<string, string[]>();
  for (const c of channelRows) {
    const existing = channelsByAlert.get(c.alertId);
    if (existing) {
      existing.push(c.channelId);
    } else {
      channelsByAlert.set(c.alertId, [c.channelId]);
    }
  }

  const actionsByAlert = new Map<string, EnabledAlert['actions'][number][]>();
  for (const a of actionRows) {
    const detail = { ...toActionDetail(a), sealed: a.sealed };
    const existing = actionsByAlert.get(a.alertId);
    if (existing) {
      existing.push(detail);
    } else {
      actionsByAlert.set(a.alertId, [detail]);
    }
  }

  return rows.map((row) => {
    const chIds = channelsByAlert.get(row.id) ?? [];
    const acts = actionsByAlert.get(row.id) ?? [];
    const trigger = parseTrigger(row.triggerType, row.triggerScript);
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      enabled: row.enabled,
      triggerType: row.triggerType,
      revision: row.revision,
      channelCount: chIds.length,
      actionCount: acts.length,
      trigger,
      channelIds: chIds,
      actions: acts,
      subjectTemplate: row.subjectTemplate,
      bodyTemplate: row.bodyTemplate,
      reAlertIntervalMs: row.reAlertIntervalMs,
      maxAlerts: row.maxAlerts,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  });
}

/** The engine gives a read up after as long, and the read must not then keep its connection. */
const READ_TIMEOUT_MS = 30_000;

let changeListener: (() => void) | null = null;

function modifiedByAnother(): ServiceError {
  return new ServiceError('CONFLICT', 'Alert has been modified by another user');
}

function nameTaken(name: string): ServiceError {
  return new ServiceError('ALREADY_EXISTS', `Alert "${name}" already exists`);
}

/** Also when the write fails: one whose connection was lost may have been committed. */
async function notifying<T>(write: Promise<T>): Promise<T> {
  try {
    return await write;
  } finally {
    changeListener?.();
  }
}

/** In one snapshot: an alert read without its channels would be about every channel. */
function readAlerts(where: SQL): Promise<EnabledAlert[]> {
  return db.transaction(async (tx) => {
    await tx.execute(sql.raw(`SET LOCAL statement_timeout = ${String(READ_TIMEOUT_MS)}`));
    return fetchAlertDetailsBatch(tx, where);
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
}

export class AlertService {
  /** Called after each write to an alert, saved or not. */
  static onChange(listener: () => void): void {
    changeListener = listener;
  }

  static async listEnabled(): Promise<Result<EnabledAlert[]>> {
    return tryCatch(() => readAlerts(eq(alerts.enabled, true)));
  }

  static async list(query: {
    readonly page: number;
    readonly pageSize: number;
  }): Promise<Result<AlertListResult>> {
    return tryCatch(async () => {
      const offset = (query.page - 1) * query.pageSize;

      const [totalRow] = await db
        .select({ value: count() })
        .from(alerts);

      const total = totalRow?.value ?? 0;
      const totalPages = Math.ceil(total / query.pageSize);

      const rows = await db
        .select()
        .from(alerts)
        .orderBy(asc(alerts.name))
        .limit(query.pageSize)
        .offset(offset);

      const failures = await failuresOf(rows.map((row) => row.id));
      const summaries: (AlertSummary & WithFailures)[] = [];

      for (const row of rows) {
        const [channelCountRow] = await db
          .select({ value: count() })
          .from(alertChannels)
          .where(eq(alertChannels.alertId, row.id));

        const [actionCountRow] = await db
          .select({ value: count() })
          .from(alertActions)
          .where(eq(alertActions.alertId, row.id));

        summaries.push({
          failures: failures.get(row.id) ?? [],
          id: row.id,
          name: row.name,
          description: row.description,
          enabled: row.enabled,
          triggerType: row.triggerType,
          revision: row.revision,
          channelCount: channelCountRow?.value ?? 0,
          actionCount: actionCountRow?.value ?? 0,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
        });
      }

      return {
        data: summaries,
        pagination: { page: query.page, pageSize: query.pageSize, total, totalPages },
      };
    });
  }

  static async getById(id: string): Promise<Result<AlertView>> {
    return tryCatch(async () => {
      return fetchAlertDetail(id);
    });
  }

  static async getByIds(ids: readonly string[]): Promise<Result<AlertDetail[]>> {
    return tryCatch(async () => {
      if (ids.length === 0) return [];
      const found = await readAlerts(inArray(alerts.id, [...ids]));
      return found.map((alert) => ({ ...alert, actions: alert.actions.map(({ sealed: _sealed, ...action }) => action) }));
    });
  }

  static async create(input: CreateAlertInput, context?: AuditContext): Promise<Result<AlertView>> {
    return tryCatch(async () => {
      await requireDestination(db, input.trigger, input.channelIds);
      const [existing] = await db
        .select({ id: alerts.id })
        .from(alerts)
        .where(eq(alerts.name, input.name));

      if (existing) {
        throw nameTaken(input.name);
      }

      const triggerScript = serializeTrigger(input.trigger);

      const [row] = await notifying(db.transaction(async (tx) => {
        const inserted = await tx
          .insert(alerts)
          .values({
            name: input.name,
            description: input.description,
            enabled: input.enabled,
            triggerType: input.trigger.type,
            triggerScript,
            subjectTemplate: input.subjectTemplate,
            bodyTemplate: input.bodyTemplate,
            reAlertIntervalMs: input.reAlertIntervalMs,
            maxAlerts: input.maxAlerts,
          })
          .returning()
          // Two requests at once can both pass the check above; the one that loses gets its answer.
          .catch((err: unknown) => { throw uniqueConstraint(err) === alerts.name.uniqueName ? nameTaken(input.name) : err; });

        const alertId = inserted[0]!.id;

        if (input.channelIds.length > 0) {
          await tx.insert(alertChannels).values(
            input.channelIds.map((channelId) => ({ alertId, channelId })),
          );
        }

        if (input.actions.length > 0) {
          await tx.insert(alertActions).values(input.actions.map((action, position) => ({ alertId, position, ...actionRow(action) })));
        }

        return inserted;
      }));

      const detail = await fetchAlertDetail(row!.id);

      emitEvent({
        level: 'INFO', name: 'ALERT_UPDATED', outcome: 'SUCCESS',
        userId: context?.userId ?? null, channelId: null,
        serverId: null, ipAddress: context?.ipAddress ?? null,
        attributes: { action: 'create', alertId: row!.id, alertName: input.name },
      });

      return detail;
    });
  }

  static async update(
    id: string,
    input: UpdateAlertInput,
    context?: AuditContext,
  ): Promise<Result<AlertView>> {
    return tryCatch(async () => {
      const [existing] = await db
        .select()
        .from(alerts)
        .where(eq(alerts.id, id));

      if (!existing) {
        throw new ServiceError('NOT_FOUND', `Alert ${id} not found`);
      }

      if (existing.revision !== input.revision) throw modifiedByAnother();

      if (input.name !== undefined && input.name !== existing.name) {
        const [dup] = await db
          .select({ id: alerts.id })
          .from(alerts)
          .where(eq(alerts.name, input.name));

        if (dup) {
          throw nameTaken(input.name);
        }
      }

      const updates: Record<string, unknown> = {
        revision: existing.revision + 1,
        updatedAt: new Date(),
      };
      if (input.name !== undefined) updates['name'] = input.name;
      if (input.description !== undefined) updates['description'] = input.description;
      if (input.enabled !== undefined) updates['enabled'] = input.enabled;
      if (input.subjectTemplate !== undefined) updates['subjectTemplate'] = input.subjectTemplate;
      if (input.bodyTemplate !== undefined) updates['bodyTemplate'] = input.bodyTemplate;
      if (input.reAlertIntervalMs !== undefined) updates['reAlertIntervalMs'] = input.reAlertIntervalMs;
      if (input.maxAlerts !== undefined) updates['maxAlerts'] = input.maxAlerts;

      if (input.trigger !== undefined) {
        updates['triggerType'] = input.trigger.type;
        updates['triggerScript'] = serializeTrigger(input.trigger);
      }

      await notifying(db.transaction(async (tx) => {
        const updated = await tx
          .update(alerts)
          .set(updates)
          .where(and(eq(alerts.id, id), eq(alerts.revision, input.revision)))
          .returning({ id: alerts.id })
          .catch((err: unknown) => { throw input.name !== undefined && uniqueConstraint(err) === alerts.name.uniqueName ? nameTaken(input.name) : err; });
        if (updated.length === 0) throw modifiedByAnother();

        if (input.channelIds !== undefined) {
          await tx.delete(alertChannels).where(eq(alertChannels.alertId, id));
          if (input.channelIds.length > 0) {
            await tx.insert(alertChannels).values(
              input.channelIds.map((channelId) => ({ alertId: id, channelId })),
            );
          }
        }
        if (input.trigger !== undefined || input.channelIds !== undefined) {
          const of = await tx.select({ id: alertChannels.channelId }).from(alertChannels).where(eq(alertChannels.alertId, id));
          await requireDestination(tx, input.trigger ?? parseTrigger(existing.triggerType, existing.triggerScript), of.map((c) => c.id));
        }

        if (input.actions !== undefined) await saveActions(tx, id, input.actions);
      }));

      const detail = await fetchAlertDetail(id);

      emitEvent({
        level: 'INFO', name: 'ALERT_UPDATED', outcome: 'SUCCESS',
        userId: context?.userId ?? null, channelId: null,
        serverId: null, ipAddress: context?.ipAddress ?? null,
        attributes: { action: 'update', alertId: id },
      });

      return detail;
    });
  }

  static async delete(id: string, context?: AuditContext): Promise<Result<void>> {
    return tryCatch(async () => {
      const [existing] = await db
        .select({ id: alerts.id })
        .from(alerts)
        .where(eq(alerts.id, id));

      if (!existing) {
        throw new ServiceError('NOT_FOUND', `Alert ${id} not found`);
      }

      await notifying(db.delete(alerts).where(eq(alerts.id, id)));

      emitEvent({
        level: 'INFO', name: 'ALERT_UPDATED', outcome: 'SUCCESS',
        userId: context?.userId ?? null, channelId: null,
        serverId: null, ipAddress: context?.ipAddress ?? null,
        attributes: { action: 'delete', alertId: id },
      });
    });
  }

  /** Checks no revision, but raises it, so an editor opened before cannot undo the switch (#653). */
  static async setEnabled(
    id: string,
    enabled: boolean,
  ): Promise<Result<AlertView>> {
    return tryCatch(async () => {
      const [existing] = await db
        .select({ id: alerts.id })
        .from(alerts)
        .where(eq(alerts.id, id));

      if (!existing) {
        throw new ServiceError('NOT_FOUND', `Alert ${id} not found`);
      }

      await notifying(db
        .update(alerts)
        .set({ enabled, revision: sql`${alerts.revision} + 1`, updatedAt: new Date() })
        .where(eq(alerts.id, id)));

      return fetchAlertDetail(id);
    });
  }
}
