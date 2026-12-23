// What becomes of each delivery of an alert, written down so that none fails unseen (D-527).

import { and, eq, isNotNull, isNull, or, sql, type SQL } from 'drizzle-orm';
import { tryCatch, type Result } from 'stderr-lib';
import { AUDIT_ACTION, EVENT_NAME } from '@galvanigraph/core-models';
import { thrownText, type AlertAction, type DeliveryRecord, type FailedDelivery } from '@galvanigraph/engine';
import { errorInfo, plural } from '@galvanigraph/core-util';
import { db, type DbTransaction } from '../lib/db.js';
import { emitAuditEvent } from '../lib/event-emitter.js';
import logger from '../lib/logger.js';
import { alertActions, alertCertificateNotices, alertDeliveries, alerts } from '../db/schema/index.js';
import { EventService } from './event.service.js';

function causeOf({ error, cleared }: FailedDelivery): string {
  const cause = thrownText(error, 'The cause is not known');
  return cleared === true ? `The message that the alert is over: ${cause}` : cause;
}

function toAction(row: typeof alertActions.$inferSelect): AlertAction {
  return { id: row.id, actionType: row.actionType as AlertAction['actionType'], recipients: row.recipients, properties: row.properties ?? null, sealed: row.sealed };
}

/** Who or what the alert was to go to. */
function targetOf({ actionType, properties, recipients }: AlertAction): Record<string, unknown> {
  if (actionType === 'CHANNEL') return { targetChannelId: properties?.['channelId'] };
  if (actionType === 'WEBHOOK') return { webhookHost: properties?.['host'] };
  return { recipients: [...recipients] };
}

/** An email or a webhook can carry message details out: where it went, never what it said (D-312). */
function auditSent({ action, channelId }: DeliveryRecord, outcome: 'SUCCESS' | 'FAILURE'): void {
  if (action.actionType === 'CHANNEL') return;
  emitAuditEvent({ action: AUDIT_ACTION.ALERT_SENT, outcome, channelId, attributes: targetOf(action) });
}

/** A delivery that ends takes the place of its own row and of the last failure of its action. */
function settledBy({ id, action }: Pick<DeliveryRecord, 'id' | 'action'>): SQL | undefined {
  return and(eq(alertDeliveries.actionId, action.id), or(eq(alertDeliveries.id, id), isNotNull(alertDeliveries.failedAt)));
}

async function markFailed(tx: DbTransaction, delivery: FailedDelivery): Promise<void> {
  const { id, alert, action, channelId, attempts } = delivery;
  // The alert and then the action, as a change of the alert locks them: the other way round the two could wait for each other.
  await tx.select({ id: alerts.id }).from(alerts).where(eq(alerts.id, alert.id)).for('key share');
  // Not shared: of two failures at once, the second takes the place of the first.
  const [there] = await tx.select({ id: alertActions.id }).from(alertActions).where(eq(alertActions.id, action.id)).for('no key update');
  if (!there) return;
  await tx.delete(alertDeliveries).where(settledBy({ id, action }));
  await tx.insert(alertDeliveries).values({ id, alertId: alert.id, actionId: action.id, channelId, attempts, lastError: causeOf(delivery), failedAt: new Date() });
}

export class AlertDeliveryService {
  /** The delivery holds the text of the alert, which can hold PHI: never log it whole. */
  static report({ alert, action, channelId, certificateId, cleared, attempts, error }: FailedDelivery, last: boolean): void {
    const line = { ...errorInfo(error), alertId: alert.id, alertName: alert.name, channelId, certificateId, actionType: action.actionType, ...targetOf(action), cleared, attempts };
    if (last) logger.error(line, 'An alert was not delivered');
    else logger.warn(line, 'An alert was not delivered yet: it is tried again');
  }

  static async opened({ id, alert, action, channelId }: DeliveryRecord): Promise<void> {
    await db.insert(alertDeliveries).values({ id, alertId: alert.id, actionId: action.id, channelId });
  }

  static async tried(delivery: FailedDelivery): Promise<void> {
    await db.update(alertDeliveries).set({ attempts: delivery.attempts, lastError: causeOf(delivery) }).where(eq(alertDeliveries.id, delivery.id));
  }

  static async delivered(delivery: DeliveryRecord): Promise<void> {
    auditSent(delivery, 'SUCCESS');
    const { action, certificateId } = delivery;
    if (certificateId !== undefined) {
      await db.update(alertCertificateNotices).set({ deliveredAt: new Date() })
        .where(and(eq(alertCertificateNotices.actionId, action.id), eq(alertCertificateNotices.certificateId, certificateId)));
    }
    await db.delete(alertDeliveries).where(settledBy(delivery));
  }

  static async failed(delivery: FailedDelivery): Promise<void> {
    const { alert, action, channelId, certificateId, cleared, attempts } = delivery;
    auditSent(delivery, 'FAILURE');
    await db.transaction(async (tx) => {
      await markFailed(tx, delivery);
      await EventService.createInTx(tx, {
        level: 'ERROR', name: EVENT_NAME.ALERT_DELIVERY_FAILED, outcome: 'FAILURE', userId: null, channelId, serverId: null, ipAddress: null,
        attributes: {
          alertId: alert.id, alertName: alert.name, actionType: action.actionType, cleared, attempts, error: causeOf(delivery), ...targetOf(action),
          ...(certificateId === undefined ? {} : { certificateId }),
        },
      });
    });
  }

  static async dropped({ id, alert, channelId }: DeliveryRecord): Promise<void> {
    logger.info({ alertId: alert.id, channelId }, 'An alert is not sent, or not again: its action or the alert was removed or switched off, or it said that an alert is over which is not');
    await db.delete(alertDeliveries).where(eq(alertDeliveries.id, id));
  }

  static async currentAction({ action }: DeliveryRecord): Promise<AlertAction | null> {
    const [row] = await db.select({ action: alertActions, enabled: alerts.enabled }).from(alertActions)
      .innerJoin(alerts, eq(alerts.id, alertActions.alertId)).where(eq(alertActions.id, action.id));
    return row?.enabled === true ? toAction(row.action) : null;
  }

  /** At a start: those that the process before was still at when it ended. They cannot be sent again, because their text is not kept. */
  static async recordCutShort(): Promise<Result<void>> {
    return tryCatch(async () => {
      const rows = await db.select({ delivery: alertDeliveries, alertName: alerts.name, action: alertActions }).from(alertDeliveries)
        .innerJoin(alerts, eq(alerts.id, alertDeliveries.alertId)).innerJoin(alertActions, eq(alertActions.id, alertDeliveries.actionId))
        // A channel that someone deployed just now may have begun one.
        .where(and(isNull(alertDeliveries.failedAt), sql`${alertDeliveries.startedAt} < now() - make_interval(secs => ${process.uptime()})`));
      const unrecorded: Error[] = [];
      for (const { delivery: { id, alertId, channelId, attempts, lastError }, alertName, action } of rows) {
        const last = lastError === null ? '' : `. The last try: ${lastError}`;
        const cutShort: FailedDelivery = {
          id, alert: { id: alertId, name: alertName }, action: toAction(action), channelId,
          cleared: null,
          // The row is written just before the first try.
          attempts: Math.max(attempts, 1),
          error: new Error(`The server ended before the alert, or the message that it is over, was known to be delivered${last}`),
        };
        AlertDeliveryService.report(cutShort, true);
        const recorded = await tryCatch(AlertDeliveryService.failed(cutShort));
        if (!recorded.ok) unrecorded.push(recorded.error);
      }
      if (unrecorded.length > 0) throw new AggregateError(unrecorded, `${plural(unrecorded.length, 'alert')} cut short by the last stop could not be recorded: ${unrecorded[0]!.message}`);
    });
  }
}
