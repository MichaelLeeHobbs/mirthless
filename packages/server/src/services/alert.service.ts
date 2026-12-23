import { tryCatch, type Result } from 'stderr-lib';
import { and, eq, count, asc, inArray, sql, type SQL } from 'drizzle-orm';
import type { AlertTriggerInput, CreateAlertInput, UpdateAlertInput } from '@galvanigraph/core-models';
import { ServiceError } from '../lib/service-error.js';
import { uniqueConstraint } from '../lib/pg-error.js';
import { emitEvent, type AuditContext } from '../lib/event-emitter.js';
import { db, type DbReader } from '../lib/db.js';
import { alerts, alertChannels, alertActions, channelConnectors } from '../db/schema/index.js';

export interface AlertActionDetail {
  readonly id: string;
  readonly actionType: string;
  readonly recipients: ReadonlyArray<string>;
  readonly properties: Record<string, unknown> | null;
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

export interface AlertListResult {
  readonly data: readonly AlertSummary[];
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

async function fetchAlertDetail(alertId: string): Promise<AlertDetail> {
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
    .where(eq(alertActions.alertId, alertId));

  const trigger = parseTrigger(row.triggerType, row.triggerScript);

  return {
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
    actions: actionRows.map((a) => ({
      id: a.id,
      actionType: a.actionType,
      recipients: a.recipients as ReadonlyArray<string>,
      properties: a.properties,
    })),
    subjectTemplate: row.subjectTemplate,
    bodyTemplate: row.bodyTemplate,
    reAlertIntervalMs: row.reAlertIntervalMs,
    maxAlerts: row.maxAlerts,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** Ordered, so that an alert that did not change reads the same each time. */
async function fetchAlertDetailsBatch(reader: DbReader, where: SQL): Promise<AlertDetail[]> {
  const rows = await reader
    .select()
    .from(alerts)
    .where(where)
    .orderBy(asc(alerts.name));

  if (rows.length === 0) return [];

  const ids = reader.select({ id: alerts.id }).from(alerts).where(where);
  const channelRows = await reader.select().from(alertChannels).where(inArray(alertChannels.alertId, ids)).orderBy(asc(alertChannels.channelId));
  const actionRows = await reader.select().from(alertActions).where(inArray(alertActions.alertId, ids)).orderBy(asc(alertActions.id));

  const channelsByAlert = new Map<string, string[]>();
  for (const c of channelRows) {
    const existing = channelsByAlert.get(c.alertId);
    if (existing) {
      existing.push(c.channelId);
    } else {
      channelsByAlert.set(c.alertId, [c.channelId]);
    }
  }

  const actionsByAlert = new Map<string, AlertActionDetail[]>();
  for (const a of actionRows) {
    const detail: AlertActionDetail = {
      id: a.id,
      actionType: a.actionType,
      recipients: a.recipients as ReadonlyArray<string>,
      properties: a.properties,
    };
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
function readAlerts(where: SQL): Promise<AlertDetail[]> {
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

  static async listEnabled(): Promise<Result<AlertDetail[]>> {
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

      const summaries: AlertSummary[] = [];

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

  static async getById(id: string): Promise<Result<AlertDetail>> {
    return tryCatch(async () => {
      return fetchAlertDetail(id);
    });
  }

  static async getByIds(ids: readonly string[]): Promise<Result<AlertDetail[]>> {
    return tryCatch(async () => {
      if (ids.length === 0) return [];
      return readAlerts(inArray(alerts.id, [...ids]));
    });
  }

  static async create(input: CreateAlertInput, context?: AuditContext): Promise<Result<AlertDetail>> {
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
          await tx.insert(alertActions).values(
            input.actions.map((action) => ({
              alertId,
              actionType: action.type,
              recipients: action.type === 'EMAIL'
                ? action.recipients
                : (action as { recipients?: readonly string[] }).recipients ?? [],
              properties: action.type === 'CHANNEL'
                ? { channelId: (action as { channelId: string }).channelId }
                : null,
            })),
          );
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
  ): Promise<Result<AlertDetail>> {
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

        if (input.actions !== undefined) {
          await tx.delete(alertActions).where(eq(alertActions.alertId, id));
          if (input.actions.length > 0) {
            await tx.insert(alertActions).values(
              input.actions.map((action) => ({
                alertId: id,
                actionType: action.type,
                recipients: action.type === 'EMAIL'
                  ? action.recipients
                  : (action as { recipients?: readonly string[] }).recipients ?? [],
                properties: action.type === 'CHANNEL'
                  ? { channelId: (action as { channelId: string }).channelId }
                  : null,
              })),
            );
          }
        }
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
  ): Promise<Result<AlertDetail>> {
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
