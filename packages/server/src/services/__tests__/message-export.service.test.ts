import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { MessageExportData } from '../message-export.service.js';

const mockExecute = vi.fn();
const mockTransaction = vi.fn((run: (tx: unknown) => unknown, _options: unknown) => run({ execute: mockExecute }));
const mockDb = { transaction: mockTransaction };

vi.mock('../../lib/db.js', () => ({ db: mockDb, default: mockDb }));
vi.mock('../../config/index.js', async (importOriginal) => {
  const { config } = await importOriginal<typeof import('../../config/index.js')>();
  return { config: { ...config, CONTENT_ENCRYPTION_KEY: 'a'.repeat(64) } };
});

const { MessageExportService } = await import('../message-export.service.js');

function baseQuery(overrides?: Record<string, unknown>): never {
  return { format: 'csv', limit: 10_000, includeContent: false, ...overrides } as never;
}

const CHANNEL = '00000000-0000-0000-0000-000000000001';

beforeEach(() => {
  vi.clearAllMocks();
  mockExecute.mockReset();
  mockExecute.mockResolvedValue({ rows: [] });
});

describe('MessageExportService.collect', () => {
  it('flattens per-connector status and reports not-truncated', async () => {
    mockExecute
      .mockResolvedValueOnce({ rows: [{ count: '2' }] })
      .mockResolvedValueOnce({ rows: [
        { id: 1, correlation_id: 'corr-1', received_at: '2026-01-01T00:00:00.000Z', processed: true },
        { id: 2, correlation_id: 'corr-2', received_at: '2026-01-02T00:00:00.000Z', processed: false },
      ] })
      .mockResolvedValueOnce({ rows: [
        { message_id: 1, meta_data_id: 0, connector_name: 'Source', status: 'RECEIVED' },
        { message_id: 1, meta_data_id: 1, connector_name: 'Dest', status: 'SENT' },
        { message_id: 2, meta_data_id: 1, connector_name: 'Dest', status: 'ERROR' },
      ] });

    const result = await MessageExportService.collect(CHANNEL, baseQuery());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.total).toBe(2);
    expect(result.value.truncated).toBe(false);
    expect(result.value.rows).toHaveLength(2);
    expect(result.value.rows[0]!.statuses).toBe('Source(0)=RECEIVED; Dest(1)=SENT');
    expect(result.value.rows[1]!.statuses).toBe('Dest(1)=ERROR');
    expect(result.value.rows[0]!.content).toBeUndefined();
  });

  it('marks truncated when total exceeds returned rows', async () => {
    mockExecute
      .mockResolvedValueOnce({ rows: [{ count: '50' }] })
      .mockResolvedValueOnce({ rows: [{ id: 1, correlation_id: 'c', received_at: '2026-01-01T00:00:00.000Z', processed: true }] })
      .mockResolvedValueOnce({ rows: [] });

    const result = await MessageExportService.collect(CHANNEL, baseQuery({ limit: 1 }));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.truncated).toBe(true);
    expect(result.value.total).toBe(50);
  });

  it('counts and reads in one snapshot, so that a message arriving meanwhile cannot make a cut file look complete', async () => {
    await MessageExportService.collect(CHANNEL, baseQuery());

    expect(mockExecute).toHaveBeenCalledTimes(2);
    expect(mockTransaction).toHaveBeenCalledExactlyOnceWith(expect.any(Function), { isolationLevel: 'repeatable read', accessMode: 'read only' });
  });

  it('includes decrypted raw content when includeContent is set', async () => {
    mockExecute
      .mockResolvedValueOnce({ rows: [{ count: '1' }] })
      .mockResolvedValueOnce({ rows: [{ id: 7, correlation_id: 'c7', received_at: '2026-01-01T00:00:00.000Z', processed: true }] })
      .mockResolvedValueOnce({ rows: [{ message_id: 7, meta_data_id: 0, connector_name: 'Source', status: 'SENT' }] })
      .mockResolvedValueOnce({ rows: [{ bytes: String(100 * 1024 * 1024) }] })
      .mockResolvedValueOnce({ rows: [{ message_id: 7, content: 'MSH|^~\\&|RAW' }] });

    const result = await MessageExportService.collect(CHANNEL, baseQuery({ includeContent: true }));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.rows[0]!.content).toBe('MSH|^~\\&|RAW');
    expect(result.value.rows[0]!.attachments).toEqual([]);
  });

  const exported = (content: readonly unknown[], attachments: readonly unknown[] = []): ReturnType<typeof MessageExportService.collect> => {
    mockExecute
      .mockResolvedValueOnce({ rows: [{ count: '2' }] })
      .mockResolvedValueOnce({ rows: [7, 8].map((id) => ({ id, correlation_id: 'c', received_at: '2026-01-01T00:00:00.000Z', processed: true })) })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ bytes: '10' }] })
      .mockResolvedValueOnce({ rows: content })
      .mockResolvedValueOnce({ rows: attachments });
    return MessageExportService.collect(CHANNEL, baseQuery({ includeContent: true }));
  };

  it('MSG-ENC-03: holds a text that begins as an encrypted one does and was stored as it is', async () => {
    const result = await exported([{ message_id: 7, content: 'enc:v1:a partner wrote this', is_encrypted: false }, { message_id: 8, content: 'MSH|8', is_encrypted: false }]);

    expect(result.ok && result.value.rows.map((r) => r.content)).toEqual(['enc:v1:a partner wrote this', 'MSH|8']);
  });

  it.each([
    ['content', [{ message_id: 7, content: 'MSH|7', is_encrypted: false }, { message_id: 8, content: 'enc:v1:AAAA', is_encrypted: true }], []],
    ['an attachment', [], [{ message_id: 8, id: 'a', mime_type: null, attachment_size: 1, content: 'enc:v1:AAAA', is_encrypted: true }]],
  ])('MSG-ENC-04: names the message when %s of it cannot be decrypted, and gives no file', async (_what, content, attachments) => {
    const result = await exported(content, attachments);

    expect(result.error).toMatchObject({
      code: 'INTERNAL', cause: expect.objectContaining({ message: 'Encrypted envelope is truncated' }) as unknown,
      message: 'Nothing was exported: what is stored encrypted of message 8 cannot be decrypted. The server may have no CONTENT_ENCRYPTION_KEY, or another one than when it was stored. Narrow the filters to leave this message out, or export without content.',
    });
  });

  it.each([
    { ids: [7], message: 'The content of 1 message takes 101 MB, and an export holds at most 100 MB of it. Read this message in the message browser, or export without content.' },
    { ids: [7, 8], message: 'The content of 2 messages takes 101 MB, and an export holds at most 100 MB of it. Narrow the filters, lower the limit, or export without content.' },
  ])('MSG-EXP-04: refuses content over the limit before it reads any, with advice that fits (#902): $ids', async ({ ids, message }) => {
    mockExecute
      .mockResolvedValueOnce({ rows: [{ count: String(ids.length) }] })
      .mockResolvedValueOnce({ rows: ids.map((id) => ({ id, correlation_id: 'c', received_at: '2026-01-01T00:00:00.000Z', processed: true })) })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ bytes: String(100 * 1024 * 1024 + 1) }] });

    const result = await MessageExportService.collect(CHANNEL, baseQuery({ includeContent: true }));

    expect(result.error).toMatchObject({ code: 'INVALID_INPUT', message });
    expect(mockExecute).toHaveBeenCalledTimes(4);
  });

  it('returns an empty result set when no messages match', async () => {
    mockExecute
      .mockResolvedValueOnce({ rows: [{ count: '0' }] })
      .mockResolvedValueOnce({ rows: [] });

    const result = await MessageExportService.collect(CHANNEL, baseQuery());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.rows).toHaveLength(0);
    expect(result.value.truncated).toBe(false);
  });

  it('returns error on a DB failure', async () => {
    mockExecute.mockRejectedValueOnce(new Error('connection lost'));

    const result = await MessageExportService.collect(CHANNEL, baseQuery());

    expect(result.ok).toBe(false);
  });
});

function data(rows: MessageExportData['rows']): MessageExportData {
  return { rows, total: rows.length, truncated: false };
}

describe('MessageExportService.toCsv', () => {
  it('emits a header and one CRLF-terminated row per message', () => {
    const csv = MessageExportService.toCsv(data([
      { messageId: 1, correlationId: 'c1', receivedAt: '2026-01-01T00:00:00.000Z', processed: true, statuses: 'Dest(1)=SENT' },
    ]), false);
    const lines = csv.split('\r\n');
    expect(lines[0]).toBe('messageId,correlationId,receivedAt,processed,statuses');
    expect(lines[1]).toBe('1,c1,2026-01-01T00:00:00.000Z,true,Dest(1)=SENT');
  });

  it('guards against spreadsheet formula injection by prefixing a quote', () => {
    const csv = MessageExportService.toCsv(data([
      { messageId: 1, correlationId: 'c1', receivedAt: '2026-01-01T00:00:00.000Z', processed: true, statuses: '=cmd|1' },
    ]), false);
    expect(csv).toContain("'=cmd|1");
  });

  it('RFC4180-escapes a field containing a comma', () => {
    const csv = MessageExportService.toCsv(data([
      { messageId: 1, correlationId: 'c1', receivedAt: '2026-01-01T00:00:00.000Z', processed: true, statuses: 'A(1)=SENT, B(2)=ERROR' },
    ]), false);
    expect(csv).toContain('"A(1)=SENT, B(2)=ERROR"');
  });

  it('RFC4180-escapes a field containing a double quote', () => {
    const csv = MessageExportService.toCsv(data([
      { messageId: 1, correlationId: 'c1', receivedAt: '2026-01-01T00:00:00.000Z', processed: true, statuses: 'say "hi"' },
    ]), false);
    expect(csv).toContain('"say ""hi"""');
  });

  it('adds a content column when includeContent is true', () => {
    const csv = MessageExportService.toCsv(data([
      { messageId: 1, correlationId: 'c1', receivedAt: '2026-01-01T00:00:00.000Z', processed: true, statuses: 'x', content: 'MSH|raw' },
    ]), true);
    expect(csv.split('\r\n')).toEqual([
      'messageId,correlationId,receivedAt,processed,statuses,content,attachments',
      '1,c1,2026-01-01T00:00:00.000Z,true,x,MSH|raw,', '',
    ]);
  });

  it('holds the attachments of a message in one field, as JSON', () => {
    const attachments = [{ id: 'a-1', mimeType: 'application/pdf', size: 3, content: 'JVBE' }];
    const csv = MessageExportService.toCsv(data([{ messageId: 1, correlationId: 'c1', receivedAt: '2026-01-01T00:00:00.000Z', processed: true, statuses: 'x', content: 'MSH|raw', attachments }]), true);

    const field = csv.split('\r\n')[1]!.split('MSH|raw,')[1]!;
    expect(JSON.parse(field.slice(1, -1).replaceAll('""', '"'))).toEqual(attachments);
  });

  it('returns header-only CSV when there are no rows', () => {
    const csv = MessageExportService.toCsv(data([]), false);
    expect(csv).toBe('messageId,correlationId,receivedAt,processed,statuses\r\n');
  });
});

describe('MessageExportService.toJson', () => {
  it('serializes rows as a JSON array with metadata fields', () => {
    const json = MessageExportService.toJson(data([
      { messageId: 3, correlationId: 'c3', receivedAt: '2026-01-01T00:00:00.000Z', processed: false, statuses: 'Dest(1)=QUEUED' },
    ]), false);
    const parsed = JSON.parse(json) as Record<string, unknown>[];
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!['messageId']).toBe(3);
    expect(parsed[0]!['statuses']).toBe('Dest(1)=QUEUED');
    expect(parsed[0]!['content']).toBeUndefined();
    expect(parsed[0]).not.toHaveProperty('attachments');
  });

  it('includes content only when requested', () => {
    const json = MessageExportService.toJson(data([
      { messageId: 3, correlationId: 'c3', receivedAt: '2026-01-01T00:00:00.000Z', processed: false, statuses: 'x', content: 'raw' },
    ]), true);
    const parsed = JSON.parse(json) as Record<string, unknown>[];
    expect(parsed[0]!['content']).toBe('raw');
    expect(parsed[0]!['attachments']).toEqual([]);
  });

  it('includes the attachments with the content', () => {
    const attachments = [{ id: 'a-1', mimeType: null, size: 3, content: 'abc' }];
    const json = MessageExportService.toJson(data([
      { messageId: 3, correlationId: 'c3', receivedAt: '2026-01-01T00:00:00.000Z', processed: false, statuses: 'x', content: 'raw', attachments },
    ]), true);
    expect(JSON.parse(json)).toMatchObject([{ attachments }]);
  });
});
