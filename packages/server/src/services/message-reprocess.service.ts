import { tryCatch, type Result } from 'stderr-lib';
import { eq, and, inArray, sql } from 'drizzle-orm';
import { CONTENT_TYPE } from '@galvanigraph/core-models';
import { errorInfo } from '@galvanigraph/core-util';
import { parseStoredVariables } from '@galvanigraph/engine';
import { errorResponse } from '../lib/controller-helpers.js';
import logger from '../lib/logger.js';
import { ServiceError } from '../lib/service-error.js';
import { whyNotTaking } from '../lib/taking-messages.js';
import { db } from '../lib/db.js';
import { emitEvent, type AuditContext } from '../lib/event-emitter.js';
import { messages, messageContent, connectorMessages } from '../db/schema/index.js';
import { decryptIfEncrypted } from '../lib/content-crypto.js';
import { EventService } from './event.service.js';
import { deleteMessagesByIds, type DeletedMessages, type RecordDeletion } from './message-delete-helper.js';
import { MessageService } from './message.service.js';
import { getEngine, type DeployedChannel } from '../engine.js';

export interface ReprocessResult {
  readonly messageId: number;
  readonly newMessageId: number;
}

export interface BulkDeleteResult {
  readonly deletedCount: number;
  /** Not deleted: something may be working on them. */
  readonly refusedIds: readonly number[];
}

export interface BulkReprocessItemResult {
  readonly messageId: number;
  readonly newMessageId?: number;
  readonly error?: string;
  /** Beside `error`. INTERNAL: the new message may be stored (D-460). */
  readonly code?: string;
}

export interface BulkReprocessResult {
  readonly requested: number;
  readonly reprocessed: number;
  readonly results: readonly BulkReprocessItemResult[];
}

export interface ResendResult {
  readonly messageId: number;
  readonly metaDataId: number;
  /** Not sent yet: the queue consumer redispatches on its next poll. */
  readonly status: 'QUEUED';
}

/** A JavaScript destination's script reads the maps apart (D-544). A message routed before they were kept for it has the merged variables only. */
async function hasStoredVariables(channelId: string, messageId: number, { metaDataId, connectorType }: { readonly metaDataId: number; readonly connectorType: string }): Promise<boolean> {
  const needed = connectorType === 'JAVASCRIPT' ? [CONTENT_TYPE.CHANNEL_MAP, CONTENT_TYPE.DESTINATION_MAPS] : [CONTENT_TYPE.CHANNEL_MAP];
  const rows = await db
    .select({ contentType: messageContent.contentType })
    .from(messageContent)
    .where(and(
      eq(messageContent.channelId, channelId),
      eq(messageContent.messageId, messageId),
      eq(messageContent.metaDataId, metaDataId),
      inArray(messageContent.contentType, needed),
    ));
  return rows.length === needed.length;
}

/**
 * A message that is not finished can be deleted only while nothing here works on the channel's messages: what
 * is stored for it afterwards would outlive it. One that waits on a queue can, which takes it off the queue.
 */
async function deleteUnused(channelId: string, messageIds: readonly number[], record: RecordDeletion): Promise<DeletedMessages> {
  const result = await deleteMessagesByIds(channelId, messageIds, { unfinished: () => getEngine().isAtRest(channelId), queued: true }, record);
  if (result.deletedIds.length > 0) return result;
  if (result.refusedIds.length === 0) throw new ServiceError('NOT_FOUND', 'No matching messages found');
  const what = result.refusedIds.length === 1 ? `Message ${String(result.refusedIds[0])} was not deleted: it is` : `${String(result.refusedIds.length)} messages were not deleted: they are`;
  throw new ServiceError('CONFLICT', `${what} still being processed or sent. Try again once that has ended. If it does not end, stop the channel first.`);
}

/** As it was stored, so that filters and scripts do what they did the first time (D-566). Never the hops: a loop that is gone is over (D-433). */
function sourceMapAgain(messageId: number, stored: string | null): Readonly<Record<string, unknown>> {
  const decrypted = decryptIfEncrypted(stored);
  if (!decrypted.ok) throw decrypted.error;
  const sourceMap = parseStoredVariables(decrypted.value);
  if (sourceMap === 'INVALID') {
    throw new ServiceError('CONFLICT', `The source map stored for message ${String(messageId)} cannot be read. Without it a filter or a script could send the message somewhere else, so it was not reprocessed.`);
  }
  const { channelHops: _hops, ...rest } = sourceMap ?? {};
  return rest;
}

function refuseMissing(destination: string, missing: string | null): void {
  if (missing === null) return;
  throw new ServiceError('CONFLICT', `"${destination}" needs ${missing}, which is gone or out of reach. Put it back where the message says, while the channel that received it runs, and try again.`);
}

/**
 * A new message would fail, or wait on a queue for ever and hold up those behind it (#750). The scripts run
 * anew, so a destination is asked only about a content that worked, or that no script changes: a path that a
 * script got wrong is why somebody corrects the script and reprocesses.
 */
async function refuseWithoutInput(deployed: DeployedChannel, messageId: number, rawContent: string): Promise<void> {
  const asked = deployed.config.destinations.flatMap(({ metaDataId, name, enabled }) => {
    const missingInput = deployed.missingInput.get(metaDataId);
    return enabled && missingInput ? [{ metaDataId, name, ...missingInput }] : [];
  });
  if (asked.length === 0) return;
  const before = await db
    .select({ metaDataId: connectorMessages.metaDataId, status: connectorMessages.status, content: messageContent.content })
    .from(connectorMessages)
    .leftJoin(messageContent, and(
      eq(messageContent.channelId, connectorMessages.channelId),
      eq(messageContent.messageId, connectorMessages.messageId),
      eq(messageContent.metaDataId, connectorMessages.metaDataId),
      eq(messageContent.contentType, CONTENT_TYPE.SENT),
    ))
    .where(and(
      eq(connectorMessages.channelId, deployed.channelId),
      eq(connectorMessages.messageId, messageId),
      inArray(connectorMessages.metaDataId, asked.map(({ metaDataId }) => metaDataId)),
    ));
  for (const { metaDataId, name, of, sendsAsReceived } of asked) {
    const row = before.find((r) => r.metaDataId === metaDataId);
    const sent = decryptIfEncrypted(row?.content ?? null);
    if (!sent.ok) throw sent.error;
    const content = sendsAsReceived || sent.value === rawContent ? rawContent : row?.status === 'SENT' ? sent.value : null;
    if (content !== null) refuseMissing(name, await of(content));
  }
}

export class MessageReprocessService {
  /** Re-injects the stored raw source as a new message. */
  static async reprocessMessage(
    channelId: string,
    messageId: number,
    context?: AuditContext,
  ): Promise<Result<ReprocessResult>> {
    return tryCatch(async () => {
      const stored = await db
        .select({ contentType: messageContent.contentType, content: messageContent.content })
        .from(messageContent)
        .where(
          and(
            eq(messageContent.channelId, channelId),
            eq(messageContent.messageId, messageId),
            eq(messageContent.metaDataId, 0),
            inArray(messageContent.contentType, [CONTENT_TYPE.RAW, CONTENT_TYPE.SOURCE_MAP]),
          ),
        );
      const contentOf = (type: number): string | null => stored.find(({ contentType }) => contentType === type)?.content ?? null;
      const raw = contentOf(CONTENT_TYPE.RAW);

      if (!raw) {
        throw new ServiceError('NOT_FOUND', `Raw content not found for message ${String(messageId)}. Reprocess requires stored raw content (DEVELOPMENT, PRODUCTION or RAW storage mode).`);
      }

      const decrypted = decryptIfEncrypted(raw);
      if (!decrypted.ok) throw decrypted.error;
      const rawContent = decrypted.value ?? '';
      const sourceMap = sourceMapAgain(messageId, contentOf(CONTENT_TYPE.SOURCE_MAP));

      const deployed = getEngine().getRuntime(channelId);
      if (!deployed) {
        throw new ServiceError('CONFLICT', `Channel ${channelId} is not deployed; deploy and start it to reprocess.`);
      }
      const why = whyNotTaking(deployed.runtime);
      if (why !== null) {
        throw new ServiceError('CONFLICT', `Channel is ${why}, must be STARTED to reprocess a message.`);
      }
      await refuseWithoutInput(deployed, messageId, rawContent);

      const original = await MessageService.originOf(channelId, messageId);
      if (!original.ok) throw original.error;
      if (original.value === undefined) throw new ServiceError('NOT_FOUND', `Message ${String(messageId)} was deleted meanwhile.`);

      // The id of the original, by which a source keeps an input that both of them name (#753).
      const { correlationId, originalMessageId } = original.value;
      const injected = await deployed.processMessage(rawContent, { ...sourceMap, reprocessedFrom: messageId, correlationId }, originalMessageId);
      if (!injected.ok) {
        logger.error({ ...errorInfo(injected.error), channelId, messageId }, 'Failed to store a reprocessed message');
        throw new ServiceError('INTERNAL', 'The server failed while storing the new message. Look for it in the channel before you reprocess this one again.');
      }

      emitEvent({
        level: 'INFO', name: 'MESSAGE_REPROCESSED', outcome: 'SUCCESS',
        userId: context?.userId ?? null, channelId,
        serverId: null, ipAddress: context?.ipAddress ?? null,
        attributes: { originalMessageId: messageId, newMessageId: injected.value.messageId },
      });

      return { messageId, newMessageId: injected.value.messageId };
    });
  }

  /** A failing message is recorded in its result and does not abort the batch. */
  static async bulkReprocess(
    channelId: string,
    messageIds: readonly number[],
    context?: AuditContext,
  ): Promise<Result<BulkReprocessResult>> {
    return tryCatch(async () => {
      const deployed = getEngine().getRuntime(channelId);
      if (!deployed) {
        throw new ServiceError('CONFLICT', `Channel ${channelId} is not deployed; deploy and start it to reprocess.`);
      }
      const why = whyNotTaking(deployed.runtime);
      if (why !== null) {
        throw new ServiceError('CONFLICT', `Channel is ${why}, must be STARTED to reprocess messages.`);
      }

      const results: BulkReprocessItemResult[] = [];
      let reprocessed = 0;
      for (const messageId of messageIds) {
        const r = await MessageReprocessService.reprocessMessage(channelId, messageId, context);
        if (r.ok) {
          reprocessed += 1;
          results.push({ messageId, newMessageId: r.value.newMessageId });
        } else {
          logger.warn({ ...errorInfo(r.error), channelId, messageId }, 'Failed to reprocess message');
          const { code, message } = errorResponse(r.error);
          results.push({ messageId, error: message, code });
        }
      }

      emitEvent({
        level: 'INFO', name: 'MESSAGES_REPROCESSED', outcome: 'SUCCESS',
        userId: context?.userId ?? null, channelId,
        serverId: null, ipAddress: context?.ipAddress ?? null,
        attributes: { requested: messageIds.length, reprocessed },
      });

      return { requested: messageIds.length, reprocessed, results };
    });
  }

  /**
   * Re-queues one destination; no other is touched. A NEVER-queue destination has no
   * consumer, so re-queuing would strand the message: refused. So is one that uses variables
   * of a message routed when it did not queue, because they were not kept (#390), one whose
   * first send may be under way, which the queue would send beside it (#416), and one that its queue
   * has claimed, whose row would read QUEUED while it is being sent (#403).
   */
  static async resendDestination(
    channelId: string,
    messageId: number,
    metaDataId: number,
    context?: AuditContext,
  ): Promise<Result<ResendResult>> {
    return tryCatch(async () => {
      const deployed = getEngine().getRuntime(channelId);
      if (!deployed) {
        throw new ServiceError('CONFLICT', `Channel ${channelId} is not deployed; deploy and start it to resend.`);
      }
      const state = deployed.runtime.getState();
      if (state !== 'STARTED') {
        throw new ServiceError('CONFLICT', `Channel is ${state}, must be STARTED to resend a destination.`);
      }

      const dest = deployed.config.destinations.find((d) => d.metaDataId === metaDataId);
      if (!dest) {
        throw new ServiceError('NOT_FOUND', `Destination ${String(metaDataId)} not found on channel ${channelId}.`);
      }
      if (dest.queueMode === 'NEVER') {
        throw new ServiceError('CONFLICT', `Destination ${String(metaDataId)} is not queue-enabled; isolated resend requires queuing. Reprocess the whole message instead.`);
      }

      if (!dest.enabled) {
        throw new ServiceError('CONFLICT', `Destination "${dest.name}" is switched off.`);
      }

      const [cm] = await db
        .select({
          status: connectorMessages.status,
          // With the status, in one statement: read after it, a send that ended in between would look like none.
          open: sql<boolean>`${messages.processed} IS FALSE`,
        })
        .from(messages)
        .rightJoin(connectorMessages, and(eq(messages.channelId, connectorMessages.channelId), eq(messages.id, connectorMessages.messageId)))
        .where(and(
          eq(connectorMessages.channelId, channelId),
          eq(connectorMessages.messageId, messageId),
          eq(connectorMessages.metaDataId, metaDataId),
        ));
      if (!cm) {
        throw new ServiceError('NOT_FOUND', `No connector message for message ${String(messageId)} destination ${String(metaDataId)}.`);
      }
      if (cm.status === 'RECEIVED' && cm.open) {
        throw new ServiceError('CONFLICT', `Message ${String(messageId)} is still being sent to "${dest.name}", or crash recovery is about to. Wait until that has ended; if it does not, redeploy the channel.`);
      }
      if (cm.status === 'PENDING') {
        throw new ServiceError('CONFLICT', `Message ${String(messageId)} is being sent to "${dest.name}" from its queue. Wait until that has ended; if it does not, redeploy the channel.`);
      }
      const its = await MessageService.isForItsNumber(channelId, messageId, metaDataId);
      if (!its.ok) throw its.error;
      if (!its.value) {
        throw new ServiceError('CONFLICT', `Message ${String(messageId)} cannot be resent: it is from before destinations kept their numbers, and it is not known to be for "${dest.name}". Reprocess the whole message instead.`);
      }

      const [content] = await db
        .select({ content: messageContent.content })
        .from(messageContent)
        .where(and(
          eq(messageContent.channelId, channelId),
          eq(messageContent.messageId, messageId),
          eq(messageContent.metaDataId, metaDataId),
          eq(messageContent.contentType, CONTENT_TYPE.SENT),
        ));
      if (!content?.content) {
        throw new ServiceError('CONFLICT', `No stored sent content for message ${String(messageId)} destination ${String(metaDataId)}; cannot resend.`);
      }
      const decrypted = decryptIfEncrypted(content.content);
      if (!decrypted.ok) throw decrypted.error;
      const used = deployed.variablesUsed(metaDataId, messageId, decrypted.value ?? '');
      if (used.length > 0 && !(await hasStoredVariables(channelId, messageId, dest))) {
        throw new ServiceError('CONFLICT', `Destination ${String(metaDataId)} uses the message's variables (${used.join(', ')}), and none are stored for message ${String(messageId)}; a resend would go without them. Reprocess the whole message instead.`);
      }
      refuseMissing(dest.name, await deployed.missingInput.get(metaDataId)?.of(decrypted.value ?? '') ?? null);

      // Re-enqueue with a fresh retry budget; the running consumer picks it up. What a target channel
      // recorded for an earlier send goes with it: a resend is sent, whatever an interrupted send delivered (D-403).
      await db.transaction(async (tx) => {
        const requeued = await tx
          .update(connectorMessages)
          .set({ status: 'QUEUED', sendAttempts: 0, interruptedRuns: 0 })
          .where(and(
            eq(connectorMessages.channelId, channelId),
            eq(connectorMessages.messageId, messageId),
            eq(connectorMessages.metaDataId, metaDataId),
            eq(connectorMessages.status, cm.status),
          ))
          .returning({ messageId: connectorMessages.messageId });
        if (requeued.length === 0) {
          throw new ServiceError('CONFLICT', `Message ${String(messageId)} was not resent: it was deleted, or its status for "${dest.name}" changed, meanwhile. Look at it again.`);
        }
        await tx.delete(messageContent).where(and(
          eq(messageContent.channelId, channelId),
          eq(messageContent.messageId, messageId),
          eq(messageContent.metaDataId, metaDataId),
          eq(messageContent.contentType, CONTENT_TYPE.HAND_OFF),
        ));
        await EventService.createInTx(tx, {
          level: 'INFO', name: 'MESSAGE_RESEND_QUEUED', outcome: 'SUCCESS',
          userId: context?.userId ?? null, channelId,
          serverId: null, ipAddress: context?.ipAddress ?? null,
          attributes: { messageId, metaDataId },
        });
      });

      return { messageId, metaDataId, status: 'QUEUED' as const };
    });
  }

  static async deleteMessage(
    channelId: string,
    messageId: number,
    context?: AuditContext,
  ): Promise<Result<void>> {
    return tryCatch(async () => {
      await deleteUnused(channelId, [messageId], (tx, { unfinishedIds }) => EventService.createInTx(tx, {
        level: 'WARN', name: 'MESSAGE_DELETED', outcome: 'SUCCESS',
        userId: context?.userId ?? null, channelId,
        serverId: null, ipAddress: context?.ipAddress ?? null,
        attributes: { messageId, ...(unfinishedIds.length > 0 ? { unfinished: true } : {}) },
      }));
    });
  }

  /** Those that something may be working on are left and named. */
  static async bulkDelete(
    channelId: string,
    messageIds: readonly number[],
    context?: AuditContext,
  ): Promise<Result<BulkDeleteResult>> {
    return tryCatch(async () => {
      if (messageIds.length === 0) {
        return { deletedCount: 0, refusedIds: [] };
      }

      const { deletedIds, refusedIds } = await deleteUnused(channelId, messageIds, (tx, deleted) => EventService.createInTx(tx, {
        level: deleted.unfinishedIds.length > 0 ? 'WARN' : 'INFO', name: 'MESSAGES_DELETED', outcome: 'SUCCESS',
        userId: context?.userId ?? null, channelId,
        serverId: null, ipAddress: context?.ipAddress ?? null,
        attributes: {
          deletedCount: deleted.deletedIds.length,
          messageIds: deleted.deletedIds,
          ...(deleted.unfinishedIds.length > 0 ? { unfinishedIds: deleted.unfinishedIds } : {}),
        },
      }));

      return { deletedCount: deletedIds.length, refusedIds };
    });
  }
}
