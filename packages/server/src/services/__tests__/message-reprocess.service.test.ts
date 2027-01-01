import { describe, it, expect, vi, beforeEach } from 'vitest';
import { QueryError } from '../../lib/query-error.js';

vi.mock('../../lib/db.js', () => {
  const db: Record<string, unknown> = { select: vi.fn(), execute: vi.fn(), update: vi.fn(), delete: vi.fn() };
  db['transaction'] = vi.fn(async (run: (tx: unknown) => Promise<unknown>) => run({ ...db, its: 'transaction' }));
  return { db };
});

vi.mock('../../config/index.js', async (importOriginal) => {
  const { config } = await importOriginal<typeof import('../../config/index.js')>();
  return { config: { ...config, CONTENT_ENCRYPTION_KEY: 'a'.repeat(64) } };
});

vi.mock('../../lib/event-emitter.js', () => ({
  emitEvent: vi.fn(),
}));

const mockCreateInTx = vi.fn();
vi.mock('../event.service.js', () => ({
  EventService: { createInTx: (...args: unknown[]): unknown => mockCreateInTx(...args) },
}));

vi.mock('../../lib/logger.js', () => ({
  default: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

const mockClaim = vi.fn();
const mockMark = vi.fn();
vi.mock('../reprocess-claims.js', () => ({
  claimReprocess: (...args: unknown[]): unknown => mockClaim(...args),
  markReprocessed: (...args: unknown[]): unknown => mockMark(...args),
}));

const mockGetRuntime = vi.fn();
const mockIsAtRest = vi.fn();
vi.mock('../../engine.js', () => ({
  getEngine: () => ({ getRuntime: mockGetRuntime, isAtRest: mockIsAtRest }),
}));

const mockDeleteMessagesByIds = vi.fn();
vi.mock('../message-delete-helper.js', () => ({
  deleteMessagesByIds: (...args: unknown[]): unknown => mockDeleteMessagesByIds(...args),
}));

import { MessageReprocessService } from '../message-reprocess.service.js';
import { encryptContent } from '../../lib/content-crypto.js';
import type { RecordDeletion } from '../message-delete-helper.js';
import { db } from '../../lib/db.js';
import { ServiceError } from '../../lib/service-error.js';
import logger from '../../lib/logger.js';
import { messageContent } from '../../db/schema/index.js';

const mockSelect = vi.mocked(db.select);
const mockUpdate = vi.mocked(db.update);
const mockDelete = vi.mocked(db.delete);

function mockSelectSequence(...results: unknown[]): void {
  for (const r of results) {
    mockSelect.mockReturnValueOnce({ from: () => ({ where: () => Promise.resolve(r), rightJoin: () => ({ where: () => Promise.resolve(r) }), leftJoin: () => ({ where: () => Promise.resolve(r) }) }) } as never);
  }
}

const mockVariablesUsed = vi.fn();
const mockMissingInput = vi.fn();
const mockIsForItsNumber = vi.fn();
const mockOriginOf = vi.fn();
vi.mock('../message.service.js', () => ({
  MessageService: {
    isForItsNumber: (...args: unknown[]): unknown => mockIsForItsNumber(...args),
    originOf: (...args: unknown[]): unknown => mockOriginOf(...args),
  },
}));
function deployedWithDests(state: string, destinations: { metaDataId: number; queueMode: string; enabled?: boolean; connectorType?: string }[]) {
  const named = destinations.map((d) => ({ name: 'Lab', enabled: true, ...d }));
  return { runtime: { getState: () => state, runSignal: new AbortController().signal }, config: { destinations: named }, variablesUsed: mockVariablesUsed, missingInput: new Map([[1, { of: mockMissingInput, sendsAsReceived: true }]]) };
}

function mockUpdateCapture(matched: readonly unknown[] = [{ messageId: 5 }]): { set: ReturnType<typeof vi.fn> } {
  const set = vi.fn().mockReturnValue({ where: () => ({ returning: () => Promise.resolve(matched) }) });
  mockUpdate.mockReturnValue({ set } as never);
  return { set };
}

function deployedChannel(state: string, processMessage: ReturnType<typeof vi.fn>, runSignal = new AbortController().signal) {
  return { runtime: { getState: () => state, runSignal }, processMessage, config: { destinations: [] }, missingInput: new Map() };
}

function mockRawContent(content: string | null, sourceMap?: string): void {
  const rows = [{ contentType: 1, content }, { contentType: 9, content: sourceMap }].filter((row) => typeof row.content === 'string');
  const mockWhere = vi.fn().mockResolvedValue(rows);
  const mockFrom = vi.fn().mockReturnValue({ where: mockWhere });
  mockSelect.mockReturnValue({ from: mockFrom } as never);
}

beforeEach(() => {
  mockSelect.mockReset();
  mockUpdate.mockReset();
  mockDelete.mockReset().mockReturnValue({ where: () => Promise.resolve() } as never);
  mockGetRuntime.mockReset();
  mockIsAtRest.mockReset();
  mockDeleteMessagesByIds.mockReset();
  mockCreateInTx.mockReset();
  mockClaim.mockReset().mockResolvedValue(undefined);
  mockMark.mockReset().mockResolvedValue(undefined);
  vi.mocked(logger.error).mockReset();
  vi.mocked(logger.warn).mockReset();
  mockVariablesUsed.mockReset().mockReturnValue([]);
  mockMissingInput.mockReset().mockResolvedValue(null);
  mockIsForItsNumber.mockReset().mockResolvedValue({ ok: true, value: true, error: null });
  mockOriginOf.mockReset().mockResolvedValue({ ok: true, value: { correlationId: 'corr-1', originalMessageId: 1 }, error: null });
});

describe('MessageReprocessService.reprocessMessage', () => {
  it('re-injects raw content through the deployed channel, with the correlation id of the original, and returns the new message id', async () => {
    mockRawContent('MSH|^~\\&|...');
    const processMessage = vi.fn().mockResolvedValue({ ok: true, value: { messageId: 42, status: 'PROCESSED' }, error: null });
    mockGetRuntime.mockReturnValue(deployedChannel('STARTED', processMessage));

    const result = await MessageReprocessService.reprocessMessage('ch-001', 1);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.messageId).toBe(1);
      expect(result.value.newMessageId).toBe(42);
    }
    expect(processMessage).toHaveBeenCalledWith('MSH|^~\\&|...', { reprocessedFrom: 1, correlationId: 'corr-1' }, { originalMessageId: 1 });
  });

  it('gives the new message the source map of the original, with a new count of hops (#756)', async () => {
    mockRawContent('MSH|...', JSON.stringify({ connectorType: 'CHANNEL', sourceChannelId: 'ch-000', channelHops: 25, reprocessedFrom: 0, correlationId: 'corr-1' }));
    const processMessage = vi.fn().mockResolvedValue({ ok: true, value: { messageId: 42, status: 'PROCESSED' }, error: null });
    mockGetRuntime.mockReturnValue(deployedChannel('STARTED', processMessage));

    expect((await MessageReprocessService.reprocessMessage('ch-001', 1)).ok).toBe(true);

    expect(processMessage).toHaveBeenCalledExactlyOnceWith('MSH|...', { connectorType: 'CHANNEL', sourceChannelId: 'ch-000', reprocessedFrom: 1, correlationId: 'corr-1' }, { originalMessageId: 1 });
  });

  it.each(['DOE^JANE', '[]'])('reprocesses nothing when the stored source map cannot be read, and does not quote it (%s)', async (sourceMap) => {
    mockRawContent('MSH|...', sourceMap);
    const processMessage = vi.fn();
    mockGetRuntime.mockReturnValue(deployedChannel('STARTED', processMessage));

    const result = await MessageReprocessService.reprocessMessage('ch-001', 1);

    expect(result.error).toMatchObject({ code: 'CONFLICT', message: 'The source map stored for message 1 cannot be read. Without it a filter or a script could send the message somewhere else, so it was not reprocessed.' });
    expect(processMessage).not.toHaveBeenCalled();
  });

  it('MSG-ENC-03: re-injects a text that begins as an encrypted one does and was stored as it is', async () => {
    mockSelectSequence([{ contentType: 1, content: 'enc:v1:a partner wrote this', isEncrypted: false }]);
    const processMessage = vi.fn().mockResolvedValue({ ok: true, value: { messageId: 42, status: 'PROCESSED' }, error: null });
    mockGetRuntime.mockReturnValue(deployedChannel('STARTED', processMessage));

    expect((await MessageReprocessService.reprocessMessage('ch-001', 1)).ok).toBe(true);

    expect(processMessage).toHaveBeenCalledExactlyOnceWith('enc:v1:a partner wrote this', expect.anything(), expect.anything());
  });

  it.each([false, true])('reprocesses a message that is empty, which is not one without content (encrypted: %s)', async (isEncrypted) => {
    const sealed = encryptContent('');
    mockSelectSequence([{ contentType: 1, content: isEncrypted && sealed.ok ? sealed.value : '', isEncrypted }]);
    const processMessage = vi.fn().mockResolvedValue({ ok: true, value: { messageId: 42, status: 'PROCESSED' }, error: null });
    mockGetRuntime.mockReturnValue(deployedChannel('STARTED', processMessage));

    expect((await MessageReprocessService.reprocessMessage('ch-001', 1)).ok).toBe(true);
    expect(processMessage).toHaveBeenCalledExactlyOnceWith('', expect.anything(), expect.anything());
  });

  it.each([
    ['content', [{ contentType: 1, content: 'enc:v1:AAAA', isEncrypted: true }]],
    ['source map', [{ contentType: 1, content: 'MSH|...', isEncrypted: false }, { contentType: 9, content: '{"a":1}', isEncrypted: true }]],
  ])('MSG-ENC-04: reprocesses nothing when its encrypted %s cannot be decrypted', async (_what, stored) => {
    mockSelectSequence(stored);
    const processMessage = vi.fn();
    mockGetRuntime.mockReturnValue(deployedChannel('STARTED', processMessage));

    expect((await MessageReprocessService.reprocessMessage('ch-001', 1)).ok).toBe(false);
    expect(processMessage).not.toHaveBeenCalled();
  });

  it('returns NOT_FOUND when no raw content exists', async () => {
    mockRawContent(null);

    const result = await MessageReprocessService.reprocessMessage('ch-001', 999);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toHaveProperty('code', 'NOT_FOUND');
    }
  });

  it('reprocesses nothing when the original was deleted meanwhile', async () => {
    mockRawContent('MSH|...');
    mockOriginOf.mockResolvedValue({ ok: true, value: undefined, error: null });
    const processMessage = vi.fn();
    mockGetRuntime.mockReturnValue(deployedChannel('STARTED', processMessage));

    const result = await MessageReprocessService.reprocessMessage('ch-001', 1);

    expect(result.error).toHaveProperty('code', 'NOT_FOUND');
    expect(processMessage).not.toHaveBeenCalled();
  });

  it('returns NOT_FOUND when content is null', async () => {
    mockRawContent(null);

    const result = await MessageReprocessService.reprocessMessage('ch-001', 1);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toHaveProperty('code', 'NOT_FOUND');
    }
  });

  it('returns CONFLICT when the channel is not deployed', async () => {
    mockRawContent('MSH|...');
    mockGetRuntime.mockReturnValue(undefined);

    const result = await MessageReprocessService.reprocessMessage('ch-001', 1);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toHaveProperty('code', 'CONFLICT');
    }
  });

  it('returns CONFLICT when the channel is deployed but not STARTED', async () => {
    mockRawContent('MSH|...');
    mockGetRuntime.mockReturnValue(deployedChannel('STOPPED', vi.fn()));

    const result = await MessageReprocessService.reprocessMessage('ch-001', 1);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toHaveProperty('code', 'CONFLICT');
    }
  });

  it('reprocesses nothing once a stop has begun, although the channel still reads STARTED (#413)', async () => {
    const processMessage = vi.fn();
    mockRawContent('MSH|...');
    mockGetRuntime.mockReturnValue(deployedChannel('STARTED', processMessage, AbortSignal.abort()));

    const one = await MessageReprocessService.reprocessMessage('ch-001', 1);

    expect(one.error?.message).toBe('Channel is stopping, must be STARTED to reprocess a message.');
    expect(processMessage).not.toHaveBeenCalled();
  });

  it('says to look for the new message, and logs why instead of saying it, when the server failed while storing it (#685)', async () => {
    mockRawContent('MSH|...');
    const processMessage = vi.fn().mockResolvedValue({ ok: false, value: null, error: new QueryError('INSERT INTO messages', new Error('Connection terminated')) });
    mockGetRuntime.mockReturnValue(deployedChannel('STARTED', processMessage));

    const result = await MessageReprocessService.reprocessMessage('ch-001', 1);

    expect(result.error).toMatchObject({ code: 'INTERNAL', message: 'The server failed while storing the new message. Look for it in the channel before you reprocess this one again.' });
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ errMsg: 'Failed query (Connection terminated)', statement: 'INSERT INTO messages', channelId: 'ch-001', messageId: 1 }), expect.any(String));
  });

  it('is refused as the claim says why, although the server failed to store it for that (D-680)', async () => {
    mockRawContent('MSH|...');
    const refused = new Error('storing failed', { cause: new ServiceError('CONFLICT', 'The reprocess job still has this message to do.') });
    mockGetRuntime.mockReturnValue(deployedChannel('STARTED', vi.fn().mockResolvedValue({ ok: false, value: null, error: refused })));

    expect((await MessageReprocessService.reprocessMessage('ch-001', 1)).error).toMatchObject({ code: 'CONFLICT', message: 'The reprocess job still has this message to do.' });
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('returns error on DB failure', async () => {
    const mockFrom = vi.fn().mockReturnValue({
      where: vi.fn().mockRejectedValue(new Error('Timeout')),
    });
    mockSelect.mockReturnValue({ from: mockFrom } as never);

    const result = await MessageReprocessService.reprocessMessage('ch-001', 1);

    expect(result.ok).toBe(false);
  });
});

describe('MessageReprocessService.reprocessMessage, when a destination needs a file', () => {
  const processMessage = vi.fn();
  const pacs = { metaDataId: 1, name: 'PACS', enabled: true };

  beforeEach(() => {
    processMessage.mockReset().mockResolvedValue({ ok: true, value: { messageId: 42, status: 'PROCESSED' }, error: null });
  });

  function deployed(destinations: readonly { metaDataId: number; name: string; enabled: boolean }[], sendsAsReceived = false): void {
    mockGetRuntime.mockReturnValue({ ...deployedChannel('STARTED', processMessage), config: { destinations }, missingInput: new Map([[1, { of: mockMissingInput, sendsAsReceived }]]) });
  }

  it('is refused, and makes no message, when the file of what was sent is gone', async () => {
    deployed([pacs]);
    mockSelectSequence([{ contentType: 1, content: '/in/a.dcm' }], [{ metaDataId: 1, status: 'ERROR', content: '/in/a.dcm' }]);
    mockMissingInput.mockResolvedValue('DICOM file 0123456789ab');

    const result = await MessageReprocessService.reprocessMessage('ch-001', 5);

    expect(result).toMatchObject({ ok: false, error: { code: 'CONFLICT', message: expect.stringMatching(/^"PACS" needs DICOM file 0123456789ab, which is gone or out of reach\. Put it back/) } });
    expect(processMessage).not.toHaveBeenCalled();
  });

  it('goes by what the destination took, which a transformer may have changed', async () => {
    deployed([pacs]);
    mockSelectSequence([{ contentType: 1, content: '/in/a.dcm' }], [{ metaDataId: 1, status: 'SENT', content: '/archive/a.dcm' }]);

    expect((await MessageReprocessService.reprocessMessage('ch-001', 5)).ok).toBe(true);
    expect(mockMissingInput).toHaveBeenCalledExactlyOnceWith('/archive/a.dcm');
  });

  it('goes by what an encrypted row says, not by what is stored', async () => {
    deployed([pacs]);
    const sent = encryptContent('/archive/a.dcm');
    mockSelectSequence([{ contentType: 1, content: '/in/a.dcm', isEncrypted: false }], [{ metaDataId: 1, status: 'SENT', content: sent.ok ? sent.value : '', isEncrypted: true }]);

    expect((await MessageReprocessService.reprocessMessage('ch-001', 5)).ok).toBe(true);
    expect(mockMissingInput).toHaveBeenCalledExactlyOnceWith('/archive/a.dcm');
  });

  it.each<[string, readonly unknown[]]>([
    ['what was sent is not stored', [{ metaDataId: 1, status: 'SENT', content: null }]],
    ['the destination filtered the message', [{ metaDataId: 1, status: 'FILTERED', content: null }]],
    ['the destination is newer than the message', []],
  ])('goes by the raw content when %s and nothing changes it on its way', async (_case, before) => {
    deployed([pacs], true);
    mockSelectSequence([{ contentType: 1, content: '/in/a.dcm' }], before);

    expect((await MessageReprocessService.reprocessMessage('ch-001', 5)).ok).toBe(true);
    expect(mockMissingInput).toHaveBeenCalledExactlyOnceWith('/in/a.dcm');
  });

  it.each<[string, readonly unknown[]]>([
    ['that failed with a path a script made, which the script may since make right', [{ metaDataId: 1, status: 'ERROR', content: '/typo/a.dcm' }]],
    ['whose path a script makes and nothing stored', [{ metaDataId: 1, status: 'SENT', content: null }]],
    ['that was never sent the path a script makes', [{ metaDataId: 1, status: 'FILTERED', content: null }]],
  ])('is not refused for a destination %s', async (_case, before) => {
    deployed([pacs]);
    mockSelectSequence([{ contentType: 1, content: '/in/a.dcm' }], before);
    mockMissingInput.mockResolvedValue('DICOM file 0123456789ab');

    expect((await MessageReprocessService.reprocessMessage('ch-001', 5)).ok).toBe(true);
  });

  it.each([
    ['is switched off', { ...pacs, enabled: false }],
    ['needs no file', { ...pacs, metaDataId: 2 }],
  ])('asks nothing about a destination that %s', async (_case, destination) => {
    deployed([destination]);
    mockSelectSequence([{ contentType: 1, content: '/in/a.dcm' }]);
    mockMissingInput.mockResolvedValue('DICOM file 0123456789ab');

    expect((await MessageReprocessService.reprocessMessage('ch-001', 5)).ok).toBe(true);
    expect(mockMissingInput).not.toHaveBeenCalled();
  });
});

describe('MessageReprocessService, deleting', () => {
  const tx = { its: 'transaction' };
  const outcome = (deletedIds: number[], refusedIds: number[], unfinishedIds: number[] = []): void => {
    mockDeleteMessagesByIds.mockImplementation(async (_channel, _ids, _rules, record: RecordDeletion) => {
      if (deletedIds.length > 0) await record(tx as never, { deletedIds, unfinishedIds });
      return { deletedIds, refusedIds, unfinishedIds };
    });
  };
  const context = { userId: 'user-1', ipAddress: '10.0.0.7' };

  it('in bulk deletes what nothing works on and names the rest, and the event names only what was deleted', async () => {
    outcome([1, 2], [3]);

    expect(await MessageReprocessService.bulkDelete('ch-001', [1, 2, 3], context)).toMatchObject({ ok: true, value: { deletedCount: 2, refusedIds: [3] } });
    expect(mockCreateInTx).toHaveBeenCalledExactlyOnceWith(tx, expect.objectContaining({
      name: 'MESSAGES_DELETED', level: 'INFO', userId: 'user-1', ipAddress: '10.0.0.7', attributes: { deletedCount: 2, messageIds: [1, 2] },
    }));
  });

  it('takes unfinished messages only while nothing works on the channel, and any that only wait on a queue', async () => {
    outcome([1], []);
    await MessageReprocessService.bulkDelete('ch-001', [1]);

    const rules = mockDeleteMessagesByIds.mock.calls[0]![2] as { unfinished: () => boolean; queued: boolean };
    mockIsAtRest.mockReturnValueOnce(true).mockReturnValueOnce(false);
    expect([rules.unfinished(), rules.unfinished(), rules.queued]).toEqual([true, false, true]);
    expect(mockIsAtRest).toHaveBeenCalledWith('ch-001');
  });

  it.each([
    ['one', [5], /^Message 5 was not deleted: it is still being processed or sent.*stop the channel first/],
    ['several', [5, 6], /^2 messages were not deleted: they are still being processed or sent/],
  ])('refuses %s that something may be working on, and records no deletion', async (_what, ids, message) => {
    outcome([], ids);

    expect(await MessageReprocessService.bulkDelete('ch-001', ids)).toMatchObject({ ok: false, error: { code: 'CONFLICT', message: expect.stringMatching(message) } });
    if (ids.length === 1) expect(await MessageReprocessService.deleteMessage('ch-001', ids[0]!)).toMatchObject({ ok: false, error: { code: 'CONFLICT' } });
    expect(mockCreateInTx).not.toHaveBeenCalled();
  });

  it('records which deleted messages were not finished, as a warning', async () => {
    outcome([1, 2], [], [2]);
    await MessageReprocessService.bulkDelete('ch-001', [1, 2], context);
    outcome([2], [], [2]);
    await MessageReprocessService.deleteMessage('ch-001', 2, context);

    expect(mockCreateInTx.mock.calls.map(([, event]: { name: string; level: string; attributes: unknown }[]) => [event!.name, event!.level, event!.attributes])).toEqual([
      ['MESSAGES_DELETED', 'WARN', { deletedCount: 2, messageIds: [1, 2], unfinishedIds: [2] }],
      ['MESSAGE_DELETED', 'WARN', { messageId: 2, unfinished: true }],
    ]);
  });

  it('records the deletion of one message', async () => {
    outcome([7], []);

    expect((await MessageReprocessService.deleteMessage('ch-001', 7, context)).ok).toBe(true);
    expect(mockCreateInTx).toHaveBeenCalledExactlyOnceWith(tx, expect.objectContaining({ name: 'MESSAGE_DELETED', channelId: 'ch-001', userId: 'user-1', attributes: { messageId: 7 } }));
  });

  it('finds nothing to delete', async () => {
    outcome([], []);

    expect(await MessageReprocessService.bulkDelete('ch-001', [999])).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(await MessageReprocessService.deleteMessage('ch-001', 999)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(await MessageReprocessService.bulkDelete('ch-001', [])).toMatchObject({ ok: true, value: { deletedCount: 0, refusedIds: [] } });
  });

  it('fails when the database does', async () => {
    mockDeleteMessagesByIds.mockRejectedValue(new Error('Connection lost'));

    expect(await MessageReprocessService.bulkDelete('ch-001', [1])).toMatchObject({ ok: false, error: { message: 'Connection lost' } });
  });
});

describe('MessageReprocessService.resendDestination', () => {
  it('re-enqueues a queue-enabled destination and returns QUEUED', async () => {
    mockGetRuntime.mockReturnValue(deployedWithDests('STARTED', [{ metaDataId: 1, queueMode: 'ALWAYS' }]));
    mockSelectSequence([{ status: 'ERROR' }], [{ content: 'MSH|sent' }]);
    const { set } = mockUpdateCapture();

    const result = await MessageReprocessService.resendDestination('ch-001', 5, 1, { userId: 'user-1' });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(mockCreateInTx).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ its: 'transaction' }), expect.objectContaining({ name: 'MESSAGE_RESEND_QUEUED', channelId: 'ch-001', userId: 'user-1', attributes: { messageId: 5, metaDataId: 1 } }));
    expect(result.value).toEqual({ messageId: 5, metaDataId: 1, status: 'QUEUED' });
    // Re-enqueued with a fresh retry budget.
    expect(set).toHaveBeenCalledWith({ status: 'QUEUED', sendAttempts: 0, interruptedRuns: 0 });
    // Without what a target channel recorded for an earlier send, the queue sends it (D-403).
    expect(mockDelete).toHaveBeenCalledExactlyOnceWith(messageContent);
  });

  it('claims the message first, and marks the item of the job that asks for it (D-680)', async () => {
    mockGetRuntime.mockReturnValue(deployedWithDests('STARTED', [{ metaDataId: 1, queueMode: 'ALWAYS' }]));
    mockSelectSequence([{ status: 'ERROR' }], [{ content: 'MSH|sent' }]);
    mockUpdateCapture();
    const jobItem = { jobId: 'job-1', position: 3 };

    expect((await MessageReprocessService.resendDestination('ch-001', 5, 1, { userId: 'user-1', jobItem })).ok).toBe(true);

    expect(mockClaim).toHaveBeenCalledExactlyOnceWith(expect.anything(), { channelId: 'ch-001', originalMessageId: 1, metaDataId: 1, jobItem });
    expect(mockMark).toHaveBeenCalledExactlyOnceWith(expect.anything(), jobItem, null);
    expect(mockCreateInTx.mock.calls[0]![1]).toMatchObject({ attributes: { messageId: 5, metaDataId: 1, jobId: 'job-1' } });
  });

  it('queues nothing when the claim is refused', async () => {
    mockGetRuntime.mockReturnValue(deployedWithDests('STARTED', [{ metaDataId: 1, queueMode: 'ALWAYS' }]));
    mockSelectSequence([{ status: 'ERROR' }], [{ content: 'MSH|sent' }]);
    const { set } = mockUpdateCapture();
    mockClaim.mockRejectedValue(new ServiceError('CONFLICT', 'in a job'));

    expect(await MessageReprocessService.resendDestination('ch-001', 5, 1)).toMatchObject({ ok: false, error: { message: 'in a job' } });
    expect(set).not.toHaveBeenCalled();
  });

  it('removes nothing when it did not queue the destination again', async () => {
    mockGetRuntime.mockReturnValue(deployedWithDests('STARTED', [{ metaDataId: 1, queueMode: 'ALWAYS' }]));
    mockSelectSequence([{ status: 'ERROR' }], [{ content: 'MSH|sent' }]);
    mockUpdateCapture([]);

    expect((await MessageReprocessService.resendDestination('ch-001', 5, 1)).ok).toBe(false);
    expect(mockDelete).not.toHaveBeenCalled();
  });

  it('re-enqueues a destination that uses variables when they were stored with the message', async () => {
    mockGetRuntime.mockReturnValue(deployedWithDests('STARTED', [{ metaDataId: 1, queueMode: 'ALWAYS' }]));
    mockVariablesUsed.mockReturnValue(['mrn']);
    mockSelectSequence([{ status: 'ERROR' }], [{ content: 'MSH|sent' }], [{ contentType: 10 }]);
    const { set } = mockUpdateCapture();

    const result = await MessageReprocessService.resendDestination('ch-001', 5, 1);

    expect(result.ok).toBe(true);
    expect(mockVariablesUsed).toHaveBeenCalledExactlyOnceWith(1, 5, 'MSH|sent');
    expect(set).toHaveBeenCalledWith({ status: 'QUEUED', sendAttempts: 0, interruptedRuns: 0 });
  });

  it('refuses to resend without the variables a destination uses, as when it did not queue at the time', async () => {
    mockGetRuntime.mockReturnValue(deployedWithDests('STARTED', [{ metaDataId: 1, queueMode: 'ALWAYS' }]));
    mockVariablesUsed.mockReturnValue(['mrn', 'dob']);
    mockSelectSequence([{ status: 'ERROR' }], [{ content: 'MSH|sent' }], []);
    const { set } = mockUpdateCapture();

    const result = await MessageReprocessService.resendDestination('ch-001', 5, 1);

    expect(result).toMatchObject({ ok: false, error: { code: 'CONFLICT', message: expect.stringContaining('(mrn, dob)') } });
    expect(set).not.toHaveBeenCalled();
  });

  it.each([
    ['is refused to a JavaScript destination that has only the merged variables, as before an upgrade', [10], false],
    ['is sent to a JavaScript destination whose maps were stored', [10, 16], true],
  ])('%s', async (_what, stored, sent) => {
    mockGetRuntime.mockReturnValue(deployedWithDests('STARTED', [{ metaDataId: 1, queueMode: 'ALWAYS', connectorType: 'JAVASCRIPT' }]));
    mockVariablesUsed.mockReturnValue(['$c']);
    mockSelectSequence([{ status: 'ERROR' }], [{ content: 'MSH|sent' }], stored.map((contentType) => ({ contentType })));
    const { set } = mockUpdateCapture();

    expect((await MessageReprocessService.resendDestination('ch-001', 5, 1)).ok).toBe(sent);
    expect(set).toHaveBeenCalledTimes(sent ? 1 : 0);
  });

  it('refuses to resend what names a file that is gone, which its queue would try for ever', async () => {
    mockGetRuntime.mockReturnValue(deployedWithDests('STARTED', [{ metaDataId: 1, queueMode: 'ALWAYS' }]));
    mockSelectSequence([{ status: 'ERROR' }], [{ content: '/in/a.dcm' }]);
    mockMissingInput.mockResolvedValue('DICOM file 0123456789ab');
    const { set } = mockUpdateCapture();

    const result = await MessageReprocessService.resendDestination('ch-001', 5, 1);

    expect(result).toMatchObject({ ok: false, error: { code: 'CONFLICT', message: expect.stringMatching(/^"Lab" needs DICOM file 0123456789ab/) } });
    expect(mockMissingInput).toHaveBeenCalledExactlyOnceWith('/in/a.dcm');
    expect(set).not.toHaveBeenCalled();
  });

  it('refuses to resend to a destination that is switched off, whose queue is held', async () => {
    mockGetRuntime.mockReturnValue(deployedWithDests('STARTED', [{ metaDataId: 1, queueMode: 'ALWAYS', enabled: false }]));
    const { set } = mockUpdateCapture();

    expect(await MessageReprocessService.resendDestination('ch-001', 5, 1)).toMatchObject({ ok: false, error: { code: 'CONFLICT', message: expect.stringContaining('"Lab" is switched off') } });
    expect(set).not.toHaveBeenCalled();
  });

  it.each([
    ['is not known to be for the destination that has its number now', { ok: true, value: false, error: null }, { code: 'CONFLICT', message: expect.stringMatching(/^Message 5 cannot be resent: .* not known to be for "Lab"/) }],
    ['cannot be told whether it is', { ok: false, value: null, error: new Error('db down') }, { message: 'db down' }],
  ])('refuses to resend a message that %s', async (_what, its, error) => {
    mockGetRuntime.mockReturnValue(deployedWithDests('STARTED', [{ metaDataId: 1, queueMode: 'ALWAYS' }]));
    mockIsForItsNumber.mockResolvedValue(its);
    mockSelectSequence([{ status: 'ERROR' }]);
    const { set } = mockUpdateCapture();

    expect(await MessageReprocessService.resendDestination('ch-001', 5, 1)).toMatchObject({ ok: false, error });

    expect(mockIsForItsNumber).toHaveBeenCalledExactlyOnceWith('ch-001', 5, 1);
    expect(set).not.toHaveBeenCalled();
  });

  describe('a destination that has not been sent to yet', () => {
    it('is refused while the message is open: the pipeline or crash recovery may be sending it', async () => {
      mockGetRuntime.mockReturnValue(deployedWithDests('STARTED', [{ metaDataId: 1, queueMode: 'ON_FAILURE' }]));
      mockSelectSequence([{ status: 'RECEIVED', open: true }]);
      const { set } = mockUpdateCapture();

      expect(await MessageReprocessService.resendDestination('ch-001', 5, 1)).toMatchObject({ ok: false, error: { code: 'CONFLICT', message: expect.stringContaining('still being sent to "Lab"') } });
      expect(set).not.toHaveBeenCalled();
    });

    it('is taken once the message is finished: nothing else will send it', async () => {
      mockGetRuntime.mockReturnValue(deployedWithDests('STARTED', [{ metaDataId: 1, queueMode: 'ON_FAILURE' }]));
      mockSelectSequence([{ status: 'RECEIVED', open: false }], [{ content: 'MSH|sent' }]);
      const { set } = mockUpdateCapture();

      expect((await MessageReprocessService.resendDestination('ch-001', 5, 1)).ok).toBe(true);
      expect(set).toHaveBeenCalledWith({ status: 'QUEUED', sendAttempts: 0, interruptedRuns: 0 });
    });
  });

  it.each([
    ['has claimed, which may be sending it', 'PENDING', 'being sent to "Lab" from its queue'],
    ['will send anyway', 'QUEUED', 'waits on the queue of "Lab"'],
  ])('refuses one that its queue %s', async (_what, status, why) => {
    mockGetRuntime.mockReturnValue(deployedWithDests('STARTED', [{ metaDataId: 1, queueMode: 'ALWAYS' }]));
    mockSelectSequence([{ status, open: false }]);
    const { set } = mockUpdateCapture();

    expect(await MessageReprocessService.resendDestination('ch-001', 5, 1)).toMatchObject({ ok: false, error: { code: 'CONFLICT', message: expect.stringContaining(why) } });
    expect(set).not.toHaveBeenCalled();
  });

  it('says that it did not resend one that was deleted or whose status changed meanwhile', async () => {
    mockGetRuntime.mockReturnValue(deployedWithDests('STARTED', [{ metaDataId: 1, queueMode: 'ALWAYS' }]));
    mockSelectSequence([{ status: 'ERROR' }], [{ content: 'MSH|sent' }]);
    mockUpdateCapture([]);

    expect(await MessageReprocessService.resendDestination('ch-001', 5, 1)).toMatchObject({ ok: false, error: { code: 'CONFLICT', message: expect.stringContaining('was not resent') } });
    expect(mockCreateInTx).not.toHaveBeenCalled();
  });

  it('MSG-ENC-03: re-queues a text that begins as an encrypted one does and was stored as it is', async () => {
    mockGetRuntime.mockReturnValue(deployedWithDests('STARTED', [{ metaDataId: 1, queueMode: 'ALWAYS' }]));
    mockSelectSequence([{ status: 'ERROR' }], [{ content: 'enc:v1:a partner wrote this', isEncrypted: false }]);
    mockUpdateCapture();

    expect(await MessageReprocessService.resendDestination('ch-001', 5, 1)).toMatchObject({ ok: true, value: { status: 'QUEUED' } });
    expect(mockVariablesUsed).toHaveBeenCalledWith(1, 5, 'enc:v1:a partner wrote this');
  });

  it.each([false, true])('re-queues a message that is empty, which is not one without content (encrypted: %s)', async (isEncrypted) => {
    mockGetRuntime.mockReturnValue(deployedWithDests('STARTED', [{ metaDataId: 1, queueMode: 'ALWAYS' }]));
    const sealed = encryptContent('');
    mockSelectSequence([{ status: 'ERROR' }], [{ content: isEncrypted && sealed.ok ? sealed.value : '', isEncrypted }]);
    mockUpdateCapture();

    expect(await MessageReprocessService.resendDestination('ch-001', 5, 1)).toMatchObject({ ok: true, value: { status: 'QUEUED' } });
    expect(mockVariablesUsed).toHaveBeenCalledWith(1, 5, '');
  });

  it.each<[string, readonly unknown[]]>([
    ['no row of it', []],
    ['a row without content', [{ content: null, isEncrypted: false }]],
  ])('refuses to resend when what was sent is not stored: %s', async (_case, stored) => {
    mockGetRuntime.mockReturnValue(deployedWithDests('STARTED', [{ metaDataId: 1, queueMode: 'ALWAYS' }]));
    mockSelectSequence([{ status: 'ERROR' }], stored);
    const { set } = mockUpdateCapture();

    expect(await MessageReprocessService.resendDestination('ch-001', 5, 1)).toMatchObject({ ok: false, error: { code: 'CONFLICT', message: expect.stringContaining('No stored sent content') } });
    expect(set).not.toHaveBeenCalled();
  });

  it('refuses to resend content it cannot decrypt', async () => {
    mockGetRuntime.mockReturnValue(deployedWithDests('STARTED', [{ metaDataId: 1, queueMode: 'ALWAYS' }]));
    mockSelectSequence([{ status: 'ERROR' }], [{ content: 'enc:v1:not-really', isEncrypted: true }]);
    const { set } = mockUpdateCapture();

    expect((await MessageReprocessService.resendDestination('ch-001', 5, 1)).ok).toBe(false);
    expect(set).not.toHaveBeenCalled();
  });

  it('returns CONFLICT when the channel is not deployed', async () => {
    mockGetRuntime.mockReturnValue(undefined);

    const result = await MessageReprocessService.resendDestination('ch-001', 5, 1);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toHaveProperty('code', 'CONFLICT');
  });

  it('returns CONFLICT when the channel is not STARTED', async () => {
    mockGetRuntime.mockReturnValue(deployedWithDests('STOPPED', [{ metaDataId: 1, queueMode: 'ALWAYS' }]));

    const result = await MessageReprocessService.resendDestination('ch-001', 5, 1);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toHaveProperty('code', 'CONFLICT');
  });

  it('returns NOT_FOUND when the destination is not on the channel', async () => {
    mockGetRuntime.mockReturnValue(deployedWithDests('STARTED', [{ metaDataId: 1, queueMode: 'ALWAYS' }]));

    const result = await MessageReprocessService.resendDestination('ch-001', 5, 99);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toHaveProperty('code', 'NOT_FOUND');
  });

  it('returns CONFLICT when the destination is not queue-enabled', async () => {
    mockGetRuntime.mockReturnValue(deployedWithDests('STARTED', [{ metaDataId: 1, queueMode: 'NEVER' }]));

    const result = await MessageReprocessService.resendDestination('ch-001', 5, 1);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toHaveProperty('code', 'CONFLICT');
  });

  it('returns NOT_FOUND when the connector message does not exist', async () => {
    mockGetRuntime.mockReturnValue(deployedWithDests('STARTED', [{ metaDataId: 1, queueMode: 'ALWAYS' }]));
    mockSelectSequence([]);

    const result = await MessageReprocessService.resendDestination('ch-001', 5, 1);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toHaveProperty('code', 'NOT_FOUND');
  });

  it('returns CONFLICT when there is no stored sent content', async () => {
    mockGetRuntime.mockReturnValue(deployedWithDests('STARTED', [{ metaDataId: 1, queueMode: 'ALWAYS' }]));
    mockSelectSequence([{ status: 'SENT' }], [{ content: null }]);

    const result = await MessageReprocessService.resendDestination('ch-001', 5, 1);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toHaveProperty('code', 'CONFLICT');
  });
});
