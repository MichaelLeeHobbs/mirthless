// An Email source deletes an email because what is stored of its message gives its bytes back (D-700).
import { describe, it, expect, vi, afterEach } from 'vitest';
import { CONTENT_TYPE, type MessageStorageMode } from '@galvanigraph/core-models';
import { EmailReceiver, type ImapClient, type RawMessage } from '@galvanigraph/connectors';
import { receivedContent } from '@galvanigraph/engine';

vi.mock('../../config/index.js', () => ({ config: { CONTENT_ENCRYPTION_KEY: 'a'.repeat(64) } }));
const initializeMessage = vi.fn();
vi.mock('../message.service.js', () => ({ MessageService: { initializeMessage } }));
vi.mock('../../lib/db.js', () => ({ db: {}, default: {} }));
vi.mock('../../lib/logger.js', () => ({ default: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn(), level: 'info' } }));

const { createMessageStoreAdapter } = await import('../../engine.js');
const { decryptContent } = await import('../../lib/content-crypto.js');

afterEach(() => { vi.useRealTimers(); initializeMessage.mockReset(); });

const email = (headers: string, body: string): Buffer => Buffer.from(`Subject: ORU\r\n${headers}\r\n${body}\r\n`, 'latin1');

/** What the Email source hands the pipeline for an email with these bytes. */
async function taken(source: Buffer): Promise<RawMessage> {
  vi.useFakeTimers();
  const client: ImapClient = {
    connect: async () => undefined,
    listUnread: async () => ({ uidValidity: '1', emails: [{ uid: 1, dispatched: false, held: false }] }),
    readHead: async () => null,
    read: async () => ({ uid: 1, subject: 'ORU', from: '', to: '', date: '', source, dispatched: false, held: false }),
    markRead: async () => undefined,
    mark: async () => true,
    moveMessage: async () => undefined,
    deleteMessage: async () => undefined,
    disconnect: async () => undefined,
    destroy: () => undefined,
  };
  const receiver = new EmailReceiver({
    host: 'mail.example.com', port: 993, secure: true, requireTLS: false, username: 'u', password: 'p',
    protocol: 'IMAP', folder: 'INBOX', pollingIntervalMs: 1_000, postAction: 'DELETE', moveToFolder: '', subjectFilter: '',
  }, () => client);
  const received: RawMessage[] = [];
  receiver.setDispatcher(async (raw) => { received.push(raw); return { ok: true, value: { messageId: 1 }, error: null }; });
  await receiver.onStart();
  await vi.advanceTimersByTimeAsync(1_000);
  await receiver.onStop();
  expect(received).toHaveLength(1);
  return received[0]!;
}

/** The content rows the server writes for that message, decrypted, by content type. */
async function stored(raw: RawMessage, messageStorageMode: MessageStorageMode, encryptData: boolean): Promise<Map<number, string>> {
  initializeMessage.mockReset().mockResolvedValue({ ok: true, value: { messageId: 1 }, error: null });
  const store = createMessageStoreAdapter({ messageStorageMode, encryptData, removeContentOnCompletion: false, removeAttachmentsOnCompletion: false });
  await store.initializeMessage!('channel', 'server', 'Source', receivedContent(raw.content, raw.sourceMap, 'RAW'), 'correlation');
  const rows = initializeMessage.mock.calls[0]![3] as ReadonlyArray<{ readonly contentType: number; readonly content: string }>;
  return new Map(rows.map(({ contentType, content }) => {
    if (!encryptData) return [contentType, content];
    const plain = decryptContent(content);
    if (!plain.ok) throw plain.error;
    return [contentType, plain.value];
  }));
}

describe('an email that is not UTF-8, as it is stored', () => {
  it.each([
    ['ISO-8859-1', email('Content-Type: text/plain; charset=iso-8859-1\r\n', 'M\xfcller'), 'latin1'],
    ['bytes that its charset does not have', email('Content-Type: text/plain; charset=utf-8\r\n', 'M\xc3 \xff\xfe \xed\xa0\x80'), 'latin1'],
    ['no charset named', email('', 'M\xfcller'), 'latin1'],
    ['a charset nobody knows', email('Content-Type: text/plain; charset=x-unheard-of\r\n', 'M\xfcller \x81\x9f'), 'latin1'],
    ['every byte but NUL', Buffer.from(Array.from({ length: 255 }, (_, i) => i + 1)), 'latin1'],
    ['valid UTF-8 with a byte order mark', Buffer.from('\ufeffSubject: ORU\r\n\r\nM\u00fcller\r\n'), 'utf-8'],
  ])('gives its exact bytes back in every mode that keeps the message: %s', async (_what, source, charset) => {
    const raw = await taken(source);
    for (const mode of ['DEVELOPMENT', 'PRODUCTION', 'RAW'] as const) {
      for (const encrypted of [false, true]) {
        const rows = await stored(raw, mode, encrypted);
        const map = JSON.parse(rows.get(CONTENT_TYPE.SOURCE_MAP)!) as { readonly charset: BufferEncoding };
        expect(map.charset).toBe(charset);
        expect(Buffer.from(rows.get(CONTENT_TYPE.RAW)!, map.charset).equals(source), `${mode}, encrypted ${String(encrypted)}`).toBe(true);
      }
    }
  });

  it.each(['METADATA', 'DISABLED'] as const)('is kept no less than any other email by %s storage, which keeps no content', async (mode) => {
    for (const source of [Buffer.from('Subject: ORU\r\n'), email('', 'M\xfcller')]) {
      expect(await stored(await taken(source), mode, false)).toEqual(new Map());
    }
  });
});
