// The message store of a test run: one message, in memory.

import type { MessageStore } from '@galvanigraph/engine';
import type { MessageStorageMode } from '@galvanigraph/core-models';
import type { Result } from 'stderr-lib';
import { isReadOnlyContent, shouldStoreContent, shownNul } from '../lib/storage-mode.js';

/** Of a case. A script and a template can read it. */
export const TEST_MESSAGE_ID = 1;

export interface CaseStoreConfig {
  readonly messageStorageMode: MessageStorageMode;
  readonly encryptData: boolean;
  readonly messageId: number;
  readonly correlationId: string;
}

const DONE = { ok: true as const, value: undefined, error: null } as Result<void>;

export function ok<T>(value: T): Result<T> {
  return { ok: true, value, error: null } as Result<T>;
}

function refused(error: string): Promise<Result<void>> {
  return Promise.resolve({ ok: false, value: null, error: new Error(error) } as Result<void>);
}

export class CaseStore implements MessageStore {
  private readonly statuses = new Map<number, string>();
  private readonly contents = new Map<string, string>();
  metadata: Readonly<Record<string, unknown>> = {};

  constructor(private readonly config: CaseStoreConfig) {}

  statusOf(metaDataId: number): string | undefined {
    return this.statuses.get(metaDataId);
  }

  /** The first of them there is, also when the channel's storage mode does not keep it. */
  contentOf(metaDataId: number, ...contentTypes: readonly number[]): string | null {
    for (const contentType of contentTypes) {
      const content = this.contents.get(`${String(metaDataId)}/${String(contentType)}`);
      if (content !== undefined) return content;
    }
    return null;
  }

  createMessage(): ReturnType<MessageStore['createMessage']> {
    return Promise.resolve(ok({ messageId: this.config.messageId, correlationId: this.config.correlationId }));
  }

  createConnectorMessage(_channelId: string, _messageId: number, metaDataId: number, _name: string, status: string): Promise<Result<void>> {
    return this.setStatus(metaDataId, status);
  }

  updateConnectorMessageStatus(_channelId: string, _messageId: number, metaDataId: number, status: string): Promise<Result<void>> {
    return this.setStatus(metaDataId, status);
  }

  /** Refuses what PostgreSQL would, or a message that fails when deployed would pass here. */
  storeContent(_channelId: string, _messageId: number, metaDataId: number, contentType: number, content: string): Promise<Result<void>> {
    const { encryptData, messageStorageMode } = this.config;
    const holdsNul = content.includes('\u0000') && !encryptData && shouldStoreContent(messageStorageMode, contentType);
    if (holdsNul && !isReadOnlyContent(contentType)) return refused('invalid byte sequence for encoding "UTF8": 0x00');
    this.contents.set(`${String(metaDataId)}/${String(contentType)}`, holdsNul ? shownNul(content) : content);
    return Promise.resolve(DONE);
  }

  loadContent(_channelId: string, _messageId: number, metaDataId: number, contentType: number): Promise<Result<string | null>> {
    return Promise.resolve(ok(shouldStoreContent(this.config.messageStorageMode, contentType) ? this.contentOf(metaDataId, contentType) : null));
  }

  removeContent(_channelId: string, _messageId: number, metaDataId: number, ...contentTypes: readonly number[]): Promise<Result<void>> {
    for (const contentType of contentTypes) this.contents.delete(`${String(metaDataId)}/${String(contentType)}`);
    return Promise.resolve(DONE);
  }

  storeCustomMetadata(_channelId: string, _messageId: number, _metaDataId: number, metadata: Readonly<Record<string, unknown>>): Promise<Result<void>> {
    if (Object.values(metadata).some((value) => typeof value === 'string' && value.includes('\u0000'))) return refused('unsupported Unicode escape sequence');
    this.metadata = metadata;
    return Promise.resolve(DONE);
  }

  enqueue(_channelId: string, _messageId: number, metaDataId: number): Promise<Result<void>> {
    return this.setStatus(metaDataId, 'QUEUED');
  }

  /** No earlier message waits. */
  enqueueBehind(): Promise<Result<boolean>> {
    return Promise.resolve(ok(false));
  }

  dequeue(channelId: string, metaDataId: number): Promise<Result<readonly unknown[]>> {
    if (this.statuses.get(metaDataId) !== 'QUEUED') return Promise.resolve(ok([]));
    this.statuses.set(metaDataId, 'PENDING');
    return Promise.resolve(ok([{ channelId, messageId: this.config.messageId, metaDataId, sendAttempts: 0 }]));
  }

  release(_channelId: string, _messageId: number, metaDataId: number, newStatus: string): Promise<Result<void>> {
    return this.setStatus(metaDataId, newStatus);
  }

  markProcessed(): Promise<Result<void>> {
    return Promise.resolve(DONE);
  }

  incrementStats(): Promise<Result<void>> {
    return Promise.resolve(DONE);
  }

  private setStatus(metaDataId: number, status: string): Promise<Result<void>> {
    this.statuses.set(metaDataId, status);
    return Promise.resolve(DONE);
  }
}
